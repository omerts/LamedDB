# LamedDB

LamedDB is a cloud-native database that adapts to how your application uses data.

Use one API to store records, run analytics, stream events, and give AI agents access through MCP. Your checkout can update an order while your dashboard calculates revenue across months of sales and your fulfillment service listens for new payments.

Behind that API, LamedDB learns from real traffic. It can run several database engines side by side, route each request to the best fit, and change how data is stored and indexed as usage shifts. Your team builds against one database while LamedDB adapts the infrastructure underneath it.

## How it works

You use one API, over HTTP, from the TypeScript SDK, or through MCP. A checkout write, a revenue total, and an agent reading orders are the same kind of call.

Each request goes through an engine registry, a versioned catalog, and a request router. The registry records what each engine can do. The catalog maps a collection to its writer and to the read paths that are ready. The router sends the request to the engine that fits it.

PostgreSQL is the record authority. A committed write stores the record, its version, the retry receipt, and a change-log entry together. An adaptive planner can add an index, or a derived DuckDB route over versioned Parquet, when the same query shape shows up again. Point reads and writes stay on PostgreSQL. Application code stays on the same operations.

The [product plan](docs/proposal.md) and the [multi-engine plan](docs/multi-engine-plan.md) go further into layout and routing.

## Quickstart

You need Node.js 20 or newer. Run the commands from the repository root. The server process stays in its terminal. Everything after it goes in a second terminal.

```bash
npm install
```

```bash
LAMEDDB_API_KEYS=dev-key npm run dev
```

The process prints `LamedDB listening on http://127.0.0.1:8080`. `HOST` and `PORT` change that address. `LAMEDDB_API_KEYS` is one key, or several separated by commas. Spaces around a key are ignored. The process refuses to start when the variable is missing.

With `LAMEDDB_DATABASE_URL` unset, this starts a local PostgreSQL. Collections, records, idempotency keys, and the change log are stored under `LAMEDDB_DATA_DIR`, or `~/.lameddb` when that variable is unset. Docker is not required. Stop the process and start it again, and the same data is still there.

`LAMEDDB_ENGINE=memory` keeps that process's data in memory. `LAMEDDB_DATABASE_URL` uses a PostgreSQL you already run. See [PostgreSQL](#postgresql).

`npm run dev` runs the server from source. `npm start` rebuilds `dist/` when a source file, `tsconfig.json`, or a missing compiled file is newer than its output, then runs the compiled server. When TypeScript is not installed it runs the existing `dist/` and fails only when that build is missing. Stopping `npm start` stops the server. Both commands need `LAMEDDB_API_KEYS`.

Send `Authorization: Bearer <key>` on every request. `GET /health` is the one route that does not need a key.

```bash
curl -sS http://127.0.0.1:8080/health
```

```json
{"status":"ok"}
```

A missing or wrong key is `401` with `WWW-Authenticate: Bearer`. The message is always `A valid API key is required.` and does not include the key.

```bash
curl -sS -D - http://127.0.0.1:8080/v1/collections/orders
```

### A collection and two orders

Declared field types are `string`, `integer` (a JSON safe integer), and `timestamp` (UTC, with milliseconds, such as `2026-11-19T08:15:00.000Z`). An alias is another name for a declared field. The examples below call `totalCents` by the alias `amount`.

Creating `orders` again in the same data directory is `409` `already_exists`.

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/collections \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"name":"orders","fields":{"status":"string","createdAt":"timestamp","totalCents":"integer"},"aliases":{"amount":"totalCents"}}'
```

```json
{"name":"orders","fields":{"status":"string","createdAt":"timestamp","totalCents":"integer"},"aliases":{"amount":"totalCents"}}
```

The first put uses `If-None-Match: *`, so it fails if `ord_123` already exists, and an `Idempotency-Key`, so a retry of this same put returns the original response.

```bash
curl -sS -D - -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'if-none-match: *' \
  -H 'idempotency-key: ord_123-paid' \
  -d '{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}'

curl -sS -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_456 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"status":"open","totalCents":500,"createdAt":"2026-11-20T09:00:00.000Z"}'
```

The first response is `201`, `ETag: "1"`, and:

```json
{"id":"ord_123","version":1,"data":{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}}
```

```bash
curl -sS -D - http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key'
```

### List, totals, and the change log

Paid orders of at least 1000 cents, highest amount first. `ord_456` does not match.

```bash
curl -sS -G http://127.0.0.1:8080/v1/collections/orders/records \
  -H 'authorization: Bearer dev-key' \
  --data-urlencode 'limit=20' \
  --data-urlencode 'sort=-amount' \
  --data-urlencode 'filter[status]=paid' \
  --data-urlencode 'filter[amount][gte]=1000' \
  --data-urlencode 'filter[createdAt][lt]=2026-12-01T00:00:00.000Z'
```

```json
{"records":[{"id":"ord_123","version":1,"data":{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}}],"nextCursor":null}
```

The same filter as totals. `count` and `sum` come back as decimal strings.

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/collections/orders/query \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"where":{"status":"paid","amount":{"gte":1000}},"aggregates":{"orders":{"op":"count"},"revenueCents":{"op":"sum","field":"amount"},"earliest":{"op":"min","field":"createdAt"},"latest":{"op":"max","field":"createdAt"}}}'
```

```json
{"groups":[{"key":{},"orders":"1","revenueCents":"12900","earliest":"2026-11-19T08:15:00.000Z","latest":"2026-11-19T08:15:00.000Z"}]}
```

Every committed put or delete appends one change. The entry carries the id and the version, and it does not copy the document.

```bash
curl -sS -G http://127.0.0.1:8080/v1/collections/orders/changes \
  -H 'authorization: Bearer dev-key' \
  --data-urlencode 'limit=50'
```

The response is `{ "changes": [...], "nextPosition": "..." }`. Pass `nextPosition` back as `after` to read strictly newer entries.

### TypeScript

Build once so `import { LamedDB } from "lameddb"` resolves in this repository. The server from the step above can keep running.

```bash
npm run build
node --input-type=module <<'EOF'
import { LamedDB } from "lameddb";

const db = new LamedDB({
  baseUrl: "http://127.0.0.1:8080",
  apiKey: "dev-key",
});

const orders = db.collection("orders");

const page = await orders.list({
  limit: 20,
  sort: "-amount",
  filter: { status: "paid", amount: { gte: 1000 } },
});

console.log(JSON.stringify(page.records));

const totals = await orders.aggregate({
  where: { status: "paid", amount: { gte: 1000 } },
  aggregates: {
    orders: { op: "count" },
    revenueCents: { op: "sum", field: "amount" },
    earliest: { op: "min", field: "createdAt" },
    latest: { op: "max", field: "createdAt" },
  },
});

console.log(JSON.stringify(totals.groups[0]));
EOF
```

```text
[{"id":"ord_123","version":1,"data":{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}}]
{"key":{},"orders":"1","revenueCents":"12900","earliest":"2026-11-19T08:15:00.000Z","latest":"2026-11-19T08:15:00.000Z"}
```

## API

A request body is JSON with `Content-Type: application/json`, up to 1 MiB. `put` replaces the whole document. Null is a stored value. Fields you did not declare are stored as JSON. The first write of an id is version `1`. Each successful replace adds 1. `delete` removes the record and keeps its last version, so a later put of that id continues at last + 1.

| SDK | HTTP | Result |
| --- | --- | --- |
| `admin.createCollection(name, spec?)` | `POST /v1/collections` | `201` and `{ name, fields, aliases? }`. `spec` is `{ fields?, aliases? }` |
| `admin.getCollection(name)` | `GET /v1/collections/{name}` | `200` and `{ name, fields, aliases? }`, or `404` |
| `admin.deleteCollection(name)` | `DELETE /v1/collections/{name}` | `204`. Drops that collection's records, idempotency keys, and change log. `404` when the name is missing |
| `collection.put(id, data, options?)` | `PUT /v1/collections/{name}/records/{id}` | `201` on create, `200` on replace, body `{ id, version, data }`, `ETag: "<version>"`. A committed put appends one change |
| `collection.get(id)` | `GET /v1/collections/{name}/records/{id}` | `200` and the record with `ETag`, or `404` |
| `collection.delete(id, { ifVersion? })` | `DELETE /v1/collections/{name}/records/{id}` | `204` when the record is removed. An unconditional delete of a missing record is `404`. A committed delete appends one change |
| `collection.list({ limit?, cursor?, sort?, filter? })` | `GET /v1/collections/{name}/records` | `200` and `{ records, nextCursor }`, or `404`. See [List records](#list-records) |
| `collection.aggregate({ where?, aggregates })` | `POST /v1/collections/{name}/query` | `200` and `{ groups }` with one group, or `404`. See [Aggregates](#aggregates) |
| `collection.changes({ after?, limit? })` | `GET /v1/collections/{name}/changes` | `200` and `{ changes, nextPosition }`, or `404`. `410` when `after` is no longer available. See [Change log](#change-log) |

`LamedDBOptions` accepts `baseUrl`, `apiKey`, and an optional `fetch`. `apiKey` is required and must be printable ASCII with no spaces. Unknown put, delete, and change options are rejected, including non-enumerable and symbol keys.

Errors are JSON: `{ "error": { "code", "message", "details?" } }`. `details` is omitted when absent.

| Code | Status |
| --- | --- |
| `invalid_argument` | 400 |
| `unauthenticated` | 401 |
| `not_found` | 404 |
| `already_exists` | 409 |
| `idempotency_conflict` | 409 |
| `precondition_failed` | 412 |
| `position_expired` | 410 |
| `method_not_allowed` | 405 |
| `internal` | 500 |

`GET /health` returns `{"status":"ok"}` and nothing else. A query parameter, a body, `If-Match`, `If-None-Match`, or `Idempotency-Key` on that GET is `400`. Any other method on `/health` requires a key and then returns `405`.

### Versions

`createOnly` is `If-None-Match: *`. If the record already exists, the response is `412` and the stored record is unchanged. Any other `If-None-Match` value is `400`.

`ifVersion` is `If-Match: "<version>"` on put and on delete. A matching `If-Match` on put replaces the record and the new version is one higher. A matching `If-Match` on delete removes the record and returns `204`. A stale `If-Match`, or `If-Match` when the id is missing, is `412` and changes nothing. `*`, a list, and any other `If-Match` value are `400`. `If-Match` together with `If-None-Match` is `400` on put. `If-None-Match` on delete is `400`.

These calls continue from the quickstart, where `ord_123` is still version 1. Replaying the original put returns the original `201` and does not write again:

```bash
curl -sS -D - -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'if-none-match: *' \
  -H 'idempotency-key: ord_123-paid' \
  -d '{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}'
```

A different body that reuses the key is `409` `idempotency_conflict` and does not write:

```bash
curl -sS -D - -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'idempotency-key: ord_123-paid' \
  -d '{"status":"paid","totalCents":1,"createdAt":"2026-11-19T08:15:00.000Z"}'
```

Replace `ord_123` only while it is still version 1, then delete that new version:

```bash
curl -sS -D - -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'if-match: "1"' \
  -d '{"status":"refunded","totalCents":0,"createdAt":"2026-11-19T08:15:00.000Z"}'
```

```json
{"id":"ord_123","version":2,"data":{"status":"refunded","totalCents":0,"createdAt":"2026-11-19T08:15:00.000Z"}}
```

```bash
curl -sS -D - -X DELETE http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'if-match: "1"'
```

That delete is `412` `precondition_failed` because the record is version 2. The record is still there.

```bash
curl -sS -D - -o /dev/null -X DELETE http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'if-match: "2"'
```

That delete is `204`.

A versioned replace from the SDK, against `ord_456`, which the quickstart left at version 1:

```bash
node --input-type=module <<'EOF'
import { LamedDB } from "lameddb";

const orders = new LamedDB({
  baseUrl: "http://127.0.0.1:8080",
  apiKey: "dev-key",
}).collection("orders");

const open = await orders.get("ord_456");

const paid = await orders.put(
  "ord_456",
  { status: "paid", totalCents: 500, createdAt: "2026-11-20T09:00:00.000Z" },
  { ifVersion: open.version },
);

console.log(paid.version);
EOF
```

This prints `2`.

### Idempotency

`Idempotency-Key` is accepted on record put. It is 1–255 printable ASCII characters, with no leading or trailing whitespace. The key is stored on the collection. The fingerprint covers the id, the document, `createOnly`, and `ifVersion`. The same put returns the original status and body and does not write again. A different put that reuses the key returns `409` `idempotency_conflict` and does not write. A failed put (`4xx`) is not remembered, so a corrected retry can use the same key.

Keys are scoped to one collection. A later record delete does not clear the key: the retry still returns the original put and does not recreate the record. `If-Match` and `Idempotency-Key` can be sent on the same put. Collection create, collection read, collection delete, record get, record delete, list, aggregate, and the change log reject the header.

A stored key expires after 24 hours (`IDEMPOTENCY_TTL_MS`, a positive number of milliseconds). Each collection keeps at most 10000 keys (`IDEMPOTENCY_MAX_KEYS`). When a successful put would pass the cap, the oldest stored key is dropped. Replaying a key does not make it newer and does not extend its TTL. An expired or dropped key is processed again. Deleting the collection drops its keys. On PostgreSQL, a key that is still inside the window survives a process restart.

### List records

`GET /v1/collections/{name}/records` accepts `limit`, `cursor`, `sort`, and `filter[field]` or `filter[field][op]`. Any other parameter, including `filters` or `filterBy`, is `400` `Unknown query parameter`. The quickstart list call is this route. From the SDK, `db` is that quickstart client. Pass `nextCursor` back as `cursor` with the same filter and sort:

```ts
const options = {
  limit: 20,
  sort: "-amount",
  filter: { status: "paid", amount: { gte: 1000 }, createdAt: { lt: "2026-12-01T00:00:00.000Z" } },
};

const page = await db.collection("orders").list(options);

if (page.nextCursor !== null) {
  const next = await db.collection("orders").list({ ...options, cursor: page.nextCursor });
}
```

The response is `{ "records": [{ "id", "version", "data" }], "nextCursor": string | null }`. `nextCursor` is `null` on the last page. An empty result is `{ "records": [], "nextCursor": null }`.

**Paging.** `limit` is a whole number from 1 to 100 and defaults to 50. A value above 100 is `400`. The order is ascending `id`, or the `sort` order. `cursor` is opaque: pass back `nextCursor` with the same filters and sort. A cursor from another collection, from a collection that was deleted and created again, or used with different filters or sort, is `400`. Each page re-reads the collection. A record that matches for the whole walk is returned once. A record added during the walk is returned only when it sorts after the current position. When the sort field is not `id`, a record whose sort value changes during the walk may be returned twice or skipped.

**Filters.** `filter[field]=value` is equality. `filter[field][op]=value` uses an operator. Several clauses are ANDed, up to 10 per request, and the same field and operator cannot repeat.

| Operator | Meaning | Notes |
| --- | --- | --- |
| `eq` | equal | the default |
| `ne` | not equal | also matches null or missing values, unless the value is `null` |
| `gt`, `gte`, `lt`, `lte` | range | integers by number, timestamps by time, strings by code unit. Never match null or missing, and cannot compare with `null` |
| `in` | one of | comma-separated, 1 to 20 values, so a value cannot hold a comma. `in=` is one empty string. The SDK takes an array |
| `prefix` | starts with | string fields only, and not empty |

Filterable fields are the declared fields, their aliases, and `id`. Strings are matched as written, integers as whole numbers, timestamps as UTC with milliseconds. The bare value `null` means null or missing, so the string `"null"` cannot be matched on this route. An unknown field, an unknown operator, an operator that does not fit the type, a bad value, an empty operator object, and a malformed key are `400`. The message names the field or operator.

**Aliases.** Pass `aliases` when you create the collection, such as `{ "amount": "totalCents" }`. Callers can use the alias in `filter`, `sort`, and aggregate fields. An alias cannot equal a declared field or `id`, and it must point at a declared field. A bad alias is `400` and the collection is not created.

**Sort.** `sort=field` is ascending, `sort=-field` is descending, one field. Sortable fields are `id` and integer or timestamp fields, including aliases. Missing and null values come first ascending and last descending. Ties break by ascending `id`.

**Errors.** `401` without a key, checked first. `404` for a missing collection. `405` with `Allow: GET` for other methods. `400` for a bad `limit`, `cursor`, `sort`, or filter, or for a body, `If-Match`, `If-None-Match`, or `Idempotency-Key`.

### Aggregates

`POST /v1/collections/{name}/query` returns exact totals for one committed snapshot. The body is `{ "where"?, "aggregates" }`. The response is `{ "groups": [ { "key": {}, "<name>": <value> } ] }` with one group. `key` is empty. `where` uses the same operators, aliases, and limits as [list filters](#list-records). Omit `where` to match every record. In JSON, `in` is an array and `null` means null or missing. The text `null` on the list route is only that sentinel, because a query string cannot tell it apart from the four letters.

| Operator | Field | Empty input | Result |
| --- | --- | --- | --- |
| `count` | none. It counts matching records | `"0"` | decimal string |
| `sum` | a declared integer, or an alias of one | `null` | decimal string. Missing and null values are skipped |
| `min`, `max` | a declared string, integer, or timestamp, an alias, or `id` | `null` | the value itself. Missing and null values are skipped |

An aggregate name starts with a letter or underscore, then letters, digits, or underscores, up to 64 characters. It cannot be `key`. At most 10 aggregates. A sum that would leave the safe integer range is `400`. Any body field other than `where` and `aggregates` is `400`, including `groupBy`, `select`, and `orderBy`.

**Errors.** `401` without a key, before the body is read. `404` for a missing collection. `405` with `Allow: POST` for other methods. `400` for an empty `aggregates`, more than 10 aggregates, an unknown operator or field, `sum` on a string or timestamp, a bad `where`, a query parameter, a non-JSON body, or `If-Match`, `If-None-Match`, or `Idempotency-Key`.

### Change log

An entry is `{ position, type, id, version, time }`. `type` is `put` or `delete`. `version` is the version that was written or deleted. `time` is the store clock in milliseconds at commit. `position` and `nextPosition` are opaque.

```bash
curl -sS -G http://127.0.0.1:8080/v1/collections/orders/changes \
  -H 'authorization: Bearer dev-key' \
  --data-urlencode 'limit=50'
```

```ts
const page = await orders.changes({ limit: 50 });
const newer = await orders.changes({ after: page.nextPosition, limit: 50 });
```

**Paging.** `limit` is a whole number from 1 to 100 and defaults to 50. A value above 100 is `400`. Omit `after` to start at the oldest retained entry. When the page includes changes, `nextPosition` is the last entry's position. An empty page keeps the `after` you sent, or the position before any change when the log is still empty. Reading with `after` set to the previous `nextPosition` does not repeat or skip a committed entry.

**Retention.** Each collection keeps the last 10000 entries (`LAMEDDB_CHANGE_LOG_MAX`, a positive integer). When a committed write would pass the cap, the oldest positions are dropped. An `after` from before that window, from another collection, or from a collection that was deleted and created again, is `410` `position_expired`. That response is not the current log. Take a snapshot of the records and call `changes` again without `after`. A raw number is not a position. An idempotent replay appends nothing. A failed put or delete appends nothing. Creating a collection appends nothing. Deleting a collection drops its log.

**Errors.** `401` without a key, before the query or a body is read. `404` for a missing collection. `405` with `Allow: GET` for other methods. `400` for an unknown query parameter, a bad `limit`, a malformed or not-yet-committed `after`, a body, `If-Match`, `If-None-Match`, or `Idempotency-Key`.

This route accepts only `after` and `limit`. The list route accepts only `limit`, `cursor`, `sort`, and `filter[...]`. A query parameter on any other route is `400`. `If-Match` is accepted as one quoted version on record put and record delete, and rejected on every other route. `If-None-Match` is accepted as `*` on record put and rejected elsewhere. A body on `GET` or `DELETE` is `400`. Those inputs are rejected before storage changes.

### Remove the collection

```bash
curl -sS http://127.0.0.1:8080/v1/collections/orders \
  -H 'authorization: Bearer dev-key'

curl -sS -D - -o /dev/null -X DELETE http://127.0.0.1:8080/v1/collections/orders \
  -H 'authorization: Bearer dev-key'
```

The read is `200`. The delete is `204`. `If-Match`, `If-None-Match`, `Idempotency-Key`, a query parameter, and a body on either call are `400`, and a rejected delete leaves the collection in place. Any other method on that path is `405` with `Allow: GET, DELETE`.

### MCP

`lameddb-mcp` is a stdio [MCP](https://modelcontextprotocol.io) server with one read-only tool, `query_records`. It lists records through `GET /v1/collections/{name}/records`, with the same filters, sort, and paging.

`npm run mcp` runs it from source. After `npm run build`, `npm run start:mcp` and the `lameddb-mcp` command run `dist/mcp/main.js`.

```bash
LAMEDDB_URL=http://127.0.0.1:8080 LAMEDDB_API_KEY=dev-key npm run mcp
```

| Variable | Meaning |
| --- | --- |
| `LAMEDDB_API_KEY` | Required. Sent as the bearer key. Never printed or put in an error. |
| `LAMEDDB_URL` | Server URL. Default `http://127.0.0.1:8080`. |
| `LAMEDDB_TIMEOUT_MS` | Per-request timeout in milliseconds. Default `10000`. |

```json
{
  "mcpServers": {
    "lameddb": {
      "command": "node",
      "args": ["dist/mcp/main.js"],
      "env": { "LAMEDDB_URL": "http://127.0.0.1:8080", "LAMEDDB_API_KEY": "dev-key" }
    }
  }
}
```

`query_records` takes `collection` (required), `limit` (1 to 100), `cursor`, `sort` (`field` or `-field`), and `filter` (a field or alias mapped to a string, number, or `null`, or to `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `prefix`). Example: `{"collection":"orders","filter":{"amount":{"gte":1000}},"sort":"-amount","limit":20}`. It returns `{ "records": [...], "nextCursor": string | null }` as JSON text. Unknown arguments are rejected before any request. A down server, a bad key, an unknown collection, a `400` from the API, and a timeout come back as tool errors.

## PostgreSQL

The quickstart starts a local PostgreSQL and keeps it under `LAMEDDB_DATA_DIR`, or `~/.lameddb` when that is unset. `LAMEDDB_ENGINE=memory` skips PostgreSQL and keeps the in-memory store. `LAMEDDB_ENGINE=memory` together with `LAMEDDB_DATABASE_URL` refuses to start.

Set `LAMEDDB_DATABASE_URL` to a PostgreSQL connection URL when you want a database you already run. The server creates its tables on startup. The URL is never logged and is never included in an error. A wrong or unreachable URL stops the process before it listens.

```bash
docker run -d --rm --name lameddb-postgres \
  -e POSTGRES_PASSWORD=lamed \
  -e POSTGRES_USER=lamed \
  -e POSTGRES_DB=lamed \
  -p 5432:5432 \
  postgres:16

until docker exec lameddb-postgres pg_isready -U lamed -d lamed; do sleep 1; done

LAMEDDB_API_KEYS=dev-key \
  LAMEDDB_DATABASE_URL=postgres://lamed:lamed@127.0.0.1:5432/lamed \
  npm run dev
```

`-d` starts Postgres in the background, so the readiness check and the server command can follow in the same terminal. If the name is already taken, `docker rm -f lameddb-postgres` removes the old container. `--rm` deletes the container when it stops. Data in that database remains available across LamedDB restarts for as long as that Postgres is still running.

`IDEMPOTENCY_TTL_MS`, `IDEMPOTENCY_MAX_KEYS`, and `LAMEDDB_CHANGE_LOG_MAX` apply to this store as well. The change log is stored with the collection and survives a restart.

Repeated equality filters on a declared field create an index on that PostgreSQL table. Repeated scans and range aggregates build a Parquet projection that DuckDB can answer, including writes committed after the projection. Point reads and writes stay on PostgreSQL. The HTTP and SDK calls stay the same.

The planner changes a collection after the same shape appears in two windows. Each window is 60 seconds and needs at least 3 matching requests. The collection then waits one hour before another change. A short session keeps the current layout. Set `LAMEDDB_PLANNER_WINDOW_MS`, `LAMEDDB_PLANNER_MIN_COUNT`, and `LAMEDDB_PLANNER_COOLDOWN_MS` to change those.

## Tests

```bash
npm test
```

The suite runs on the in-memory engine, then again with two engine instances that own different collections. `orders` is not the catalog default in that second layout. Set `LAMEDDB_TEST_ENGINE=postgres` and `LAMEDDB_TEST_DATABASE_URL` to run the suite on PostgreSQL. Without the URL, that postgres run is skipped. Any other engine name fails the run. An explicit `memory` stays on the in-memory engine.

```bash
npm run typecheck
```

`npm run typecheck` checks `src` and `test`. The benchmark is `npm run bench`.

## Benchmark

`npm run bench` measures the live HTTP API. It starts the server itself, once per layout, with the same workload, load, record shape, warmup, duration, concurrency, and seed. The memory server is started with `LAMEDDB_ENGINE=memory` and without `LAMEDDB_DATABASE_URL`. The PostgreSQL server is started only when that URL is set. Without the URL, PostgreSQL is skipped, and the memory numbers stay labeled memory. With the URL set as in [PostgreSQL](#postgresql), it compares both. A loopback or `localhost` URL is reported as local/docker. Any other host is reported as remote or managed. The report is classifying the URL from that run.

```bash
LAMEDDB_DATABASE_URL=postgres://lamed:lamed@127.0.0.1:5432/lamed npm run bench
```

Workloads, each in its own collection: `point-put-get`, `replace-if-match`, `list`, `aggregate`, `change-log`, and `mixed-1`, `mixed-4`, `mixed-8`. During the mixed workloads the run checks that a committed write is visible, a stale `If-Match` changes nothing, an idempotent replay does not write again, a change-log walk does not repeat or skip a committed entry, and a list walk does not return a stable matching record twice. A broken check fails the process and is named in the report.

The summary and `lameddb-bench.json` include, per layout and workload, successful ops/s, latency p50/p95/p99, and error counts. When the benchmarker starts the server it also records that process's CPU time and RSS. The noise band is `LAMEDDB_BENCH_NOISE` (default `0.1`). Servers it starts use `LAMEDDB_BENCH_CHANGE_LOG_MAX` (default `1024`) as the change-log cap. Other defaults: duration `1000` ms, warmup `200` ms, concurrency `4`, mix `1,4,8`, seed `1`, list records `80`.

To measure a server that is already running, set both `LAMEDDB_URL` and `LAMEDDB_API_KEY`, and set `LAMEDDB_BENCH_LAYOUT` to `memory` or `postgres`. One of the URL or the key without the other exits with a message that omits both values. Exit `0` means the layouts that ran passed. Exit `1` means a check failed or a layout did not run cleanly. Exit `2` means the configuration was rejected.

## Synthetic check

`scripts/synthetic-check.mjs` calls a running server: `GET /health`, create a temporary collection, put two records, find one with a filtered list, reject a stale `If-Match` delete, reject `If-None-Match` and `Idempotency-Key` on that delete, delete the record with a matching `If-Match`, and delete the collection. Cleanup runs only after this check created the collection, and any cleanup response other than `204` fails the check.

```bash
LAMEDDB_URL=http://127.0.0.1:8080 LAMEDDB_API_KEY=dev-key node scripts/synthetic-check.mjs
```

Exit `0` is a pass. Exit `1` is a failed assertion or request. Exit `2` means `LAMEDDB_URL` or `LAMEDDB_API_KEY` is missing. Set `LAMEDDB_CHECK_EXPECT_STATUS` to a value the check does not write, such as `refunded`, to force a failure.

The Synthetic check workflow runs that script every six hours against an ephemeral server with PostgreSQL. Run it by hand from the Actions tab and set `expect_status` to a value such as `refunded` to exercise the failure path.

## Factory

Opening an issue can start a coding agent when the author is the repository owner or a collaborator. The agent implements the issue, runs the tests, runs the Qodo review, and opens a pull request. A scheduled run picks up an open issue that was not started.

An issue labeled `needs-help`, `wontfix`, `invalid`, `duplicate`, or `question` does not start a run. A pull request does not start a run. An issue that already has a linked pull request does not start a run. The issue does not need an assignee.

Merging is a later step, after CI is green on the pull request head and the Qodo review of that commit is clean.
