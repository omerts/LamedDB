# LamedDB

LamedDB is a cloud-native database that adapts how it stores, serves, and streams data as usage changes. Applications use one API to write and query records, publish events, and subscribe to changes. A collection can change physical layout without changing application code.

[Product plan](docs/proposal.md) · [Multi-engine plan](docs/multi-engine-plan.md)

The pilot is a TypeScript SDK and HTTP API for single-region workflows such as orders, tickets, and activity.

Data is stored behind a `Store` interface. `LAMEDDB_API_KEYS=... npm run dev` starts a local PostgreSQL and keeps collections, records, and the idempotency retry window on disk. Set `LAMEDDB_DATABASE_URL` to use a PostgreSQL you already run. Set `LAMEDDB_ENGINE=memory` to keep data in memory for that process. Every request needs an API key. The server binds to `127.0.0.1` unless `HOST` is set, and it refuses to start when `LAMEDDB_API_KEYS` is missing.

## Requirements

- Node.js 20 or newer

## Install

```bash
npm install
```

## Test

```bash
npm test
```

`LAMEDDB_TEST_ENGINE` selects the engine. Unset or blank is `memory`, even when `LAMEDDB_TEST_DATABASE_URL` is set. Set `LAMEDDB_TEST_ENGINE=postgres` together with that URL to run the store contract and the HTTP, SDK, and MCP tests through the router with PostgreSQL registered. Without the URL, that postgres run is skipped with a message and does not pass on memory. An unknown engine value fails the run. An explicit `memory` keeps the HTTP tests and the routed PostgreSQL contract off PostgreSQL, and those PostgreSQL checks skip with a message.

`npm test` also repeats the HTTP, SDK, and MCP suite with two engine instances that own disjoint collections (`LAMEDDB_TEST_LAYOUT=split`). `orders` is not the catalog default in that layout.

## Run

```bash
LAMEDDB_API_KEYS=dev-key npm run dev
```

The server listens on `http://127.0.0.1:8080`. Override the bind address with `HOST` and `PORT`.

Set `LAMEDDB_API_KEYS` to one or more comma-separated API keys before starting the server. Surrounding spaces are ignored. `LAMEDDB_API_KEYS=key-one,key-two` accepts either key. The server refuses to start without the variable, including when it binds to localhost. Send `Authorization: Bearer <key>` on every request. A missing or wrong key is `401` `unauthenticated` with `WWW-Authenticate: Bearer`. The message is the same in both cases and does not include the key.

`GET /health` is the one route that needs no key. It returns `200` with `{"status":"ok"}` and nothing else, so load balancers and uptime checks can call it. `/health` rejects `If-Match`, `If-None-Match`, `Idempotency-Key`, a query parameter and a request body with `400`. Any other method on `/health` needs a key and returns `405`.

`npm run build` writes `dist/`. `npm start` rebuilds `dist/` when a source file, `tsconfig.json`, or a missing compiled module is newer than its output, then runs the compiled server. It requires the same `LAMEDDB_API_KEYS`. When TypeScript is not installed it runs the existing `dist/` and fails only when that build is missing. Stopping `npm start` stops the server.

## PostgreSQL

Leave `LAMEDDB_DATABASE_URL` unset. The server starts a local PostgreSQL and stores it under `LAMEDDB_DATA_DIR`, or `~/.lameddb` when that is unset. Set `LAMEDDB_DATABASE_URL` to a PostgreSQL connection URL when you want to use a database you already run. The server runs an idempotent migration on startup. The URL is never logged and is never included in an error. `LAMEDDB_ENGINE=memory` skips PostgreSQL and keeps the in-memory store.

Repeated equality filters on a declared field create an index on that PostgreSQL table. Repeated scans and range aggregates build a Parquet projection and can be answered by DuckDB, including writes committed after the projection, while point reads and writes stay on PostgreSQL. The HTTP and SDK calls do not change. Set `LAMEDDB_PLANNER_WINDOW_MS`, `LAMEDDB_PLANNER_MIN_COUNT`, and `LAMEDDB_PLANNER_COOLDOWN_MS` to change how quickly that happens. The defaults are 60 seconds, 3 matching requests in each of two windows, and one hour between changes for a collection.

```bash
docker run --rm --name lameddb-postgres -e POSTGRES_PASSWORD=lamed -e POSTGRES_USER=lamed -e POSTGRES_DB=lamed -p 5432:5432 postgres:16
LAMEDDB_API_KEYS=dev-key LAMEDDB_DATABASE_URL=postgres://lamed:lamed@127.0.0.1:5432/lamed npm run dev
```

`IDEMPOTENCY_TTL_MS`, `IDEMPOTENCY_MAX_KEYS`, and `LAMEDDB_CHANGE_LOG_MAX` apply to this store as well. The change log is stored with the collection and survives a restart. A wrong or unreachable URL stops the process before it listens, with a message that does not contain the URL.

## API

Declared field types are `string`, `integer` (a JSON safe integer), and `timestamp` (a UTC instant with millisecond precision, such as `2026-11-19T08:15:00.000Z`). Null is a stored value. Fields that are not declared are stored as JSON. `put` replaces the whole document. The first write of an id is version `1`, and each successful replace adds 1. `delete` removes the record and keeps its last version. A later put of that id continues at last + 1, so an `ETag` from before the delete does not match the recreated record.

`createOnly` is sent as `If-None-Match: *`. If the record already exists, the response is `412` and the stored record is unchanged.

`ifVersion` is sent as `If-Match: "<version>"` on put and on delete. `GET` and `PUT` return that version in `ETag`. A matching `If-Match` on put replaces the record and the new version is one higher. A matching `If-Match` on delete removes the record and returns `204`. A stale `If-Match`, or `If-Match` when the id is missing, is `412` and changes nothing. `*`, a list, and any other `If-Match` value are `400`. `If-Match` together with `If-None-Match` is `400` on put. `If-None-Match` on delete is `400`.

`idempotencyKey` is sent as `Idempotency-Key` (1–255 printable ASCII characters, with no leading or trailing whitespace). The same put — same collection, id, document, and options, including `ifVersion` — returns the original status and body and does not write again. A different put that reuses the key returns `409` `idempotency_conflict` and does not write. A failed put (`4xx`) is not remembered, so a corrected retry can use the same key. Keys are scoped to one collection. A later record delete does not clear the key: the retry still returns the original put and does not recreate the record. `If-Match` and `Idempotency-Key` can be sent on the same put. Collection create, collection read, collection delete, record get, and record delete reject the idempotency header.

A stored key expires after 24 hours. Set `IDEMPOTENCY_TTL_MS` to a positive number of milliseconds to change that. Each collection keeps at most 10000 keys. Set `IDEMPOTENCY_MAX_KEYS` to change the cap. When a successful put would go past the cap, the oldest stored key is dropped. Replaying a key does not make it newer, and it does not extend the TTL. An expired or dropped key is a new request: it is processed again, including when the body differs. A replay before expiry still returns the original response. On PostgreSQL, that window survives a process restart: the replay still returns the original response and does not write again. Deleting the collection drops its keys, its records, its version counters, and its change log. Recreating the collection starts versions at 1, and a key from the deleted collection is new. A change position from the deleted collection is rejected.

```ts
import { LamedDB } from "lameddb";

const baseUrl = "http://127.0.0.1:8080";
const apiKey = "dev-key";
const db = new LamedDB({ baseUrl, apiKey });

await db.admin.createCollection("orders", {
  fields: { status: "string", createdAt: "timestamp", totalCents: "integer" },
});

const orders = db.collection("orders");

await orders.put(
  "ord_123",
  {
    status: "paid",
    totalCents: 12900,
    createdAt: "2026-11-19T08:15:00.000Z",
  },
  { createOnly: true, idempotencyKey: "ord_123-paid" },
);

const order = await orders.get("ord_123");
const refunded = await orders.put(
  "ord_123",
  { status: "refunded", totalCents: 0, createdAt: "2026-11-19T08:15:00.000Z" },
  { ifVersion: order.version },
);
await orders.delete("ord_123", { ifVersion: refunded.version });
await db.admin.getCollection("orders");
await db.admin.deleteCollection("orders");
```

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/collections \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"name":"orders","fields":{"status":"string","createdAt":"timestamp","totalCents":"integer"}}'

curl -sS -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'if-none-match: *' \
  -H 'idempotency-key: ord_123-paid' \
  -d '{"status":"paid","totalCents":12900,"createdAt":"2026-11-19T08:15:00.000Z"}'

curl -sS -D - http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key'

curl -sS -D - -X PUT http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'if-match: "1"' \
  -d '{"status":"refunded","totalCents":0,"createdAt":"2026-11-19T08:15:00.000Z"}'

curl -sS -D - -o /dev/null -X DELETE http://127.0.0.1:8080/v1/collections/orders/records/ord_123 \
  -H 'authorization: Bearer dev-key' \
  -H 'if-match: "2"'

curl -sS http://127.0.0.1:8080/v1/collections/orders \
  -H 'authorization: Bearer dev-key'

curl -sS -D - -o /dev/null -X DELETE http://127.0.0.1:8080/v1/collections/orders \
  -H 'authorization: Bearer dev-key'
```

| SDK | HTTP | Result |
| --- | --- | --- |
| `admin.createCollection(name, spec?)` | `POST /v1/collections` | `201` and `{ name, fields, aliases? }`. `spec` is `{ fields?, aliases? }` |
| `admin.getCollection(name)` | `GET /v1/collections/{name}` | `200` and `{ name, fields, aliases? }`, or `404` |
| `admin.deleteCollection(name)` | `DELETE /v1/collections/{name}` | `204` with no body, or `404`. Drops the collection's records, idempotency keys, and change log |
| `collection.put(id, data, options?)` | `PUT /v1/collections/{name}/records/{id}` | `201` on create, `200` on replace, body `{ id, version, data }`, `ETag: "<version>"`. `ifVersion` is `If-Match`. A miss is `412`. A committed put appends one change |
| `collection.get(id)` | `GET /v1/collections/{name}/records/{id}` | `200` and the record with `ETag`, or `404` |
| `collection.delete(id, { ifVersion? })` | `DELETE /v1/collections/{name}/records/{id}` | `204` with no body when the record is removed. `ifVersion` is `If-Match`. A miss or a stale version is `412`. An unconditional delete of a missing record is `404`. A committed delete appends one change |
| `collection.list({ limit?, cursor?, sort?, filter? })` | `GET /v1/collections/{name}/records` | `200` and `{ records, nextCursor }`, or `404`. See [List records](#list-records) |
| `collection.aggregate({ where?, aggregates })` | `POST /v1/collections/{name}/query` | `200` and `{ groups }` with one group, or `404`. See [Aggregates](#aggregates) |
| `collection.changes({ after?, limit? })` | `GET /v1/collections/{name}/changes` | `200` and `{ changes, nextPosition }`, or `404`. `410` when `after` is no longer available. See [Change log](#change-log) |

Errors are JSON: `{ "error": { "code", "message", "details?" } }`. Codes include `invalid_argument` (400), `unauthenticated` (401), `not_found` (404), `already_exists` (409), `idempotency_conflict` (409), `precondition_failed` (412), and `position_expired` (410).

## List records

```bash
curl -sS -G http://127.0.0.1:8080/v1/collections/orders/records \
  -H 'authorization: Bearer dev-key' \
  --data-urlencode 'limit=20' \
  --data-urlencode 'sort=-amount' \
  --data-urlencode 'filter[status]=paid' \
  --data-urlencode 'filter[amount][gte]=1000' \
  --data-urlencode 'filter[createdAt][lt]=2026-12-01T00:00:00.000Z'
```

```ts
const options = {
  limit: 20,
  sort: "-amount",
  filter: { status: "paid", amount: { gte: 1000 }, createdAt: { lt: "2026-12-01T00:00:00.000Z" } },
};
const page = await db.collection("orders").list(options);

if (page.nextCursor !== null) {
  // The next page needs the same filter and sort, plus the cursor.
  const next = await db.collection("orders").list({ ...options, cursor: page.nextCursor });
}
```

The response is `{ "records": [{ "id", "version", "data" }], "nextCursor": string | null }`. `nextCursor` is `null` on the last page. An empty result is `{ "records": [], "nextCursor": null }`.

**Paging.** `limit` is a whole number from 1 to 100 and defaults to 50. A value above 100 is `400`, not clamped. The order is ascending `id` (plain string order), or the `sort` order. `cursor` is opaque: pass back the `nextCursor` of the previous page, with the same filters and sort. A cursor from another collection (or from a collection that was deleted and created again), or used with different filters or sort, is `400`. Each page re-reads the collection, so nothing is held between pages. A record that matches for the whole walk is returned exactly once, however other records are added, replaced, or deleted. A record added mid-walk is returned only if it sorts after the current position. When sorting by a field other than `id`, a record whose sort value changes mid-walk may be returned twice or skipped.

**Filters.** `filter[field]=value` is equality. `filter[field][op]=value` uses an operator. Several clauses are ANDed, up to 10 per request, and the same field and operator cannot repeat.

| Operator | Meaning | Notes |
| --- | --- | --- |
| `eq` | equal | the default |
| `ne` | not equal | also matches null or missing values, unless the value is `null` |
| `gt`, `gte`, `lt`, `lte` | range | integers by number, timestamps by time, strings by code unit. Never match null or missing, and cannot compare with `null` |
| `in` | one of | comma-separated, 1 to 20 values, so a value cannot hold a comma. `in=` is one empty string. The SDK takes an array |
| `prefix` | starts with | string fields only, not empty |

Filterable fields are the declared fields, their aliases, and `id`. Values are read by the declared type: strings as is, integers as whole numbers, timestamps as UTC with milliseconds. The bare value `null` means "null or missing" (so the string `"null"` cannot be matched). An unknown field, an unknown operator, an operator that does not fit the type, a bad value, and a malformed key are `400`, and the message names the field or operator and lists the valid ones.

**Aliases.** A collection can declare `aliases` when it is created, such as `{ fields: { totalCents: "integer" }, aliases: { amount: "totalCents" } }`. Callers can use `amount` in `filter`, `sort`, and aggregate fields. An alias cannot equal a declared field or `id`, and must point at a declared field. A bad alias is `400` and the collection is not created.

**Sort.** `sort=field` ascending, `sort=-field` descending, one field. Sortable: `id`, and integer or timestamp fields (or their aliases). Missing and null values come first ascending and last descending. Ties are broken by ascending `id`.

**Errors.** `401` without a key (checked first), `404` for a missing collection, `405` with `Allow: GET` for other methods (after the key check, whatever else the request carries), `400` for a bad `limit`, `cursor`, `sort`, or filter, or for a body, `If-Match`, `If-None-Match`, or `Idempotency-Key`. This route accepts only `limit`, `cursor`, `sort`, and `filter[...]`. The change log accepts only `after` and `limit`.

## Aggregates

`POST /v1/collections/{name}/query` returns exact totals for the records that match a filter. The call is plain HTTP, so any language can use it. Listing stays on `GET /v1/collections/{name}/records`. The body is `{ "where"?, "aggregates" }`. The response is `{ "groups": [ { "key": {}, "<name>": <value> } ] }` with exactly one group. `key` is empty because this version does not group.

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/collections/orders/query \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"where":{"status":"paid","amount":{"gte":1000}},"aggregates":{"orders":{"op":"count"},"revenueCents":{"op":"sum","field":"amount"},"earliest":{"op":"min","field":"createdAt"},"latest":{"op":"max","field":"createdAt"}}}'
```

```ts
const totals = await db.collection("orders").aggregate({
  where: { status: "paid", amount: { gte: 1000 } },
  aggregates: {
    orders: { op: "count" },
    revenueCents: { op: "sum", field: "amount" },
    earliest: { op: "min", field: "createdAt" },
    latest: { op: "max", field: "createdAt" },
  },
});
// totals.groups[0] is { key: {}, orders: "1", revenueCents: "12900", earliest: "...", latest: "..." }
```

`where` is optional. Omit it to match every record. It uses the same operators, aliases, and limits as [list filters](#list-records): shorthand equality or `{ gte: 1000 }`, up to 10 clauses, aliases included. `in` is an array in JSON. JSON `null` means null or missing. The string `"null"` is that string. A list query parameter cannot tell those apart, so there the text `null` is only the sentinel.

| Operator | Field | Empty input | Result |
| --- | --- | --- | --- |
| `count` | none. It counts matching records, not values | `"0"` | decimal string |
| `sum` | a declared integer, or an alias of one | `null` | decimal string. Missing and null values are skipped |
| `min`, `max` | a declared string, integer, or timestamp, an alias, or `id` | `null` | the value itself, a JSON number or string. Missing and null values are skipped |

An aggregate name is a letter or underscore, then letters, digits, or underscores, up to 64 characters. It cannot be `key`. At most 10 aggregates. A sum that would leave the safe integer range is `400` `invalid_argument`, not a rounded number. The call reads one snapshot and scans the collection the same way a list does. `groupBy`, `select`, and `orderBy` are rejected.

**Errors.** `401` without a key, before the body is read. `404` for a missing collection. `405` with `Allow: POST` for other methods. `400` for an unknown body field, an empty `aggregates`, more than 10 aggregates, an unknown operator or field, `sum` on a string or timestamp, a bad `where`, a query parameter, a non-JSON body, or `If-Match`, `If-None-Match`, or `Idempotency-Key`.

## Synthetic check

`scripts/synthetic-check.mjs` checks a running server with a real round trip: `GET /health`, then create a temporary collection, put two records, find the expected one with a filtered list (a filter for any other status returns nothing), read it back, reject a stale `If-Match` delete with `412`, reject `If-None-Match` and `Idempotency-Key` on that delete with `400`, delete the record with a matching `If-Match` (`204`, and that record is gone), and delete the collection. Deletion runs only after this check created the collection, including when a later assertion fails, and any cleanup response other than `204` fails the check. Run it with `LAMEDDB_URL=http://127.0.0.1:8080 LAMEDDB_API_KEY=dev-key node scripts/synthetic-check.mjs`. It exits `0` on a pass, `1` on a failed assertion or request, and `2` when a variable is missing. Set `LAMEDDB_CHECK_EXPECT_STATUS` to a value the check does not write to force a failure.

The `Synthetic check` workflow runs it every six hours against an ephemeral nonproduction staging instance (the built server on the runner, with PostgreSQL). Run it by hand from the Actions tab with `expect_status` set to a value such as `refunded` to test the failure alert.

## Benchmark

`npm run bench` measures the live HTTP API and compares the in-memory store through the router with PostgreSQL through the router. It is a local tool. It is not part of `npm test`, and it does not start a scheduled job.

The benchmarker starts the server itself, once per layout, with the same workload, offered load, record shape, warmup, duration, concurrency, and seed. The record shape is `{ status: string, totalCents: integer, createdAt: timestamp }`. Layouts run one after the other. The memory server is started with `LAMEDDB_ENGINE=memory` and without `LAMEDDB_DATABASE_URL`. The PostgreSQL server is started only when that URL is set. Without it, PostgreSQL is skipped with a message and the memory numbers are not reported as a PostgreSQL result.

```bash
docker run --rm --name lameddb-postgres -e POSTGRES_PASSWORD=lamed -e POSTGRES_USER=lamed -e POSTGRES_DB=lamed -p 5432:5432 postgres:16
LAMEDDB_DATABASE_URL=postgres://lamed:lamed@127.0.0.1:5432/lamed npm run bench
```

Leave `LAMEDDB_DATABASE_URL` unset to measure memory only. A loopback or `localhost` URL is reported as local/docker, not a managed instance. Any other host is reported as remote or managed. The URL is never printed and is never written into the report or an error.

Workloads, each in its own throwaway collection (deleted even when the workload fails):

| Workload | What it does |
| --- | --- |
| `point-put-get` | puts and gets |
| `replace-if-match` | each client replaces its own record with `If-Match` |
| `list` | filtered list pages and full paged walks |
| `aggregate` | `count`, `sum`, `min`, and `max` over `status=paid` |
| `change-log` | one writer and one reader. The reader polls `after=nextPosition` while puts continue, including after the retained log is full. The writer pauses when more than half the retention window is still unread, so a cursor that stays caught up does not expire |
| `mixed-1`, `mixed-4`, `mixed-8` | reads and writes at those concurrencies |

During the mixed workloads the run checks the existing guarantees: a committed put or delete is visible, a stale `If-Match` changes nothing, an idempotent replay does not write again, a change-log walk does not repeat or skip a committed entry, and a list walk does not return a stable matching record twice. A broken guarantee fails the process and is named in the report. A faster layout that breaks one is a failure, not a win.

The human summary and `lameddb-bench.json` both include, per layout and workload, successful ops/s, latency p50/p95/p99, and error counts by HTTP status and error code. When the benchmarker starts the server it also records that process's CPU time and RSS. The summary says, for each workload, whether PostgreSQL was better, worse, or within noise of memory on successful ops/s. The noise band is `LAMEDDB_BENCH_NOISE` (default `0.1`, inclusive). The call uses only that run's numbers.

Servers started by the benchmarker use `LAMEDDB_BENCH_CHANGE_LOG_MAX` (default `1024`) as `LAMEDDB_CHANGE_LOG_MAX`, so the change-log workload can fill the log. Re-run with the same seed, duration, warmup, concurrency, mix, list size, and change-log cap to compare reports. Defaults: duration `1000` ms, warmup `200` ms, concurrency `4`, mix `1,4,8`, seed `1`, list records `80`.

To target a server that is already running, set both `LAMEDDB_URL` and `LAMEDDB_API_KEY`, and set `LAMEDDB_BENCH_LAYOUT` to `memory` or `postgres`. That is the same pair the synthetic check uses. If one of `LAMEDDB_URL` or `LAMEDDB_API_KEY` is set without the other, the process exits with a message and does not print the value. Point the layout at the store that server actually uses. For a full log, start that server with `LAMEDDB_CHANGE_LOG_MAX` equal to `LAMEDDB_BENCH_CHANGE_LOG_MAX`. Exit `0` means the layouts that ran passed the correctness checks. Exit `1` means a check failed or a layout did not run cleanly. Exit `2` means the configuration was rejected.

## MCP tool

`lameddb-mcp` is a stdio [MCP](https://modelcontextprotocol.io) server with one read-only tool, `query_records`. It wraps `GET /v1/collections/{name}/records`, so an agent can page through records with filters and sort.

```bash
npm run build
LAMEDDB_URL=http://127.0.0.1:8080 LAMEDDB_API_KEY=dev-key npm run start:mcp   # or: npm run mcp, or the lameddb-mcp bin
```

| Variable | Meaning |
| --- | --- |
| `LAMEDDB_API_KEY` | Required. Sent as the bearer key. Never printed or put in an error. |
| `LAMEDDB_URL` | Server URL. Default `http://127.0.0.1:8080`. |
| `LAMEDDB_TIMEOUT_MS` | Per-request timeout. Default `10000`. |

MCP client config:

```json
{ "mcpServers": { "lameddb": { "command": "node", "args": ["dist/mcp/main.js"], "env": { "LAMEDDB_URL": "http://127.0.0.1:8080", "LAMEDDB_API_KEY": "dev-key" } } } }
```

`query_records` takes `collection` (required), `limit` (1 to 100), `cursor`, `sort` (`field` or `-field`) and `filter` (a field or alias mapped to a string, number or `null`, or to operators `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `prefix`). Example: `{"collection":"orders","filter":{"amount":{"gte":1000}},"sort":"-amount","limit":20}`. It returns `{ "records": [...], "nextCursor": string | null }` as JSON text. Unknown arguments, unknown operators, a bad collection name, `limit` outside 1 to 100, and non-scalar filter values are rejected before any request. Failures come back as tool errors (`isError`), not crashes: invalid input, a server that is down, `401` (bad key), `404` (unknown collection), a server-side `400`, and timeouts.

## Change log

Every committed record put and delete appends one entry, in that same store call, to the collection's change log. An entry is `{ position, type, id, version, time }`. `type` is `put` or `delete`. `version` is the version that was written, or the version that was deleted. `time` is the store clock in milliseconds at commit. The entry does not include the document; read the record to see its data. `position` and `nextPosition` are opaque. Pass `nextPosition` back as `after` to read strictly newer entries.

```bash
curl -sS -G http://127.0.0.1:8080/v1/collections/orders/changes \
  -H 'authorization: Bearer dev-key' \
  --data-urlencode 'limit=50'
```

```ts
let after: string | undefined;
const page = await orders.changes(after === undefined ? { limit: 50 } : { after, limit: 50 });

after = page.nextPosition;
```

**Paging.** `limit` is a whole number from 1 to 100 and defaults to 50. A value above 100 is `400`, not clamped. Omit `after` to start at the oldest retained entry. When the page includes changes, `nextPosition` is the last entry's position. An empty page keeps the `after` you sent, or the position before any change when the log is still empty. Reading with `after` set to the previous `nextPosition` does not repeat or skip a committed entry, including when other puts and deletes commit between pages.

**Retention.** Each collection keeps the last 10000 entries. Set `LAMEDDB_CHANGE_LOG_MAX` to a positive integer to change that. When a committed write would pass the cap, the oldest positions are dropped. An `after` from before that window, from another collection, or from a collection that was deleted and created again, is `410` `position_expired`. That response is not the current log. Take a snapshot of the records and call `changes` again without `after`. A raw number is not a position. An idempotent replay does not append an entry. A failed put or delete does not append an entry. Creating a collection does not append an entry. Deleting a collection drops its log, and a position from that collection is rejected after it is created again.

**Errors.** `401` without a key, before the query or a body is read. `404` for a missing collection. `405` with `Allow: GET` for other methods. `400` for an unknown query parameter, a bad `limit`, a malformed or not-yet-committed `after`, a body, `If-Match`, `If-None-Match`, or `Idempotency-Key`. `410` `position_expired` when `after` is no longer available.

## Adaptation

`GET /v1/adaptation` (bearer key required, no parameters, headers or body) reports what the planner has learned. It changes nothing and never waits for a build.

```bash
curl -sS http://127.0.0.1:8080/v1/adaptation \
  -H 'authorization: Bearer dev-key'
```

```json
{
  "active": true,
  "shapes": [{ "collection": "orders", "kind": "list", "plan": "index", "fields": ["status"], "ops": ["eq"],
    "windows": { "open": 2, "closed": [5, 4] }, "catalogEngine": "postgres", "lastServedBy": "postgres" }],
  "indexes": [{ "collection": "orders", "field": "status" }],
  "representations": [{ "collection": "orders", "fields": ["status", "totalCents"], "engine": "duckdb" }]
}
```

`windows` counts observations in the open window and in each closed window (oldest first). `lastServedBy` is the engine that answered the latest request of that shape; `catalogEngine` is only a hint from the current catalog. With `LAMEDDB_ENGINE=memory`, or a server started with `listen({ store })` or `listen({ service })`, the answer is `{ "active": false, "shapes": [], "indexes": [], "representations": [] }`.

## Factory

Opening an issue starts a coding agent. The agent implements the issue, runs the tests, and runs the Qodo review, then opens a pull request. A scheduled run picks up an open issue that was not started. The author must be the repository owner or a collaborator. Merging stays a later step, after the pull request is green and the Qodo review of that commit is clean.

## Not in this slice

Idempotency for collection creation, event emit, consumer acknowledgements, push and long-poll delivery, the seven-day replay window, per-key permissions, key rotation, tenancy, indexes, and richer queries (`OR`/`NOT`, sorting by strings or several fields) are follow-ups. Grouped aggregates, `select`, and `orderBy` on the query route are follow-ups. Listing and aggregates scan the collection. `If-Match` on create, collection read, and record get is rejected. `Idempotency-Key` on create, collection read, record get, and delete is rejected. `If-None-Match` on collection read, record get, and delete is rejected. A query parameter is rejected on every method, except `limit`, `cursor`, `sort`, and `filter[...]` on `GET /v1/collections/{name}/records`, and `after` and `limit` on `GET /v1/collections/{name}/changes`. A request body on get or delete is rejected. Those inputs are not silently ignored. The change log is not exposed through the MCP tool.

## Software factory

The software factory turns a ticket into a merged pull request. It sits on top of the issue trigger in [Factory](#factory) and does not change the database or its API. Each ticket has a spend cap of $15. A human decides what goes in the ticket, approves the spec and the plan, and merges.

**Stages.** A ticket labelled `draft-spec` or `ai-ready` moves in this order:

1. **Spec council.** Agents check feasibility and write acceptance criteria. `ai-ready` skips this stage and goes to planning.
2. **Human approves the spec.**
3. **Planning council.** Agents write a technical plan and check it for clashes.
4. **Human approves the plan.** `/approve` approves a plan. `/abort` cancels the run.
5. **Sandboxed coding agent.** An isolated checkout implements the plan, follows `AGENTS.md`, and runs typecheck, lint, and tests.
6. **Pull request.** The agent opens a pull request.
7. **Review swarm and Qodo review.** Reviewers check security, performance, logic, and whether the change matches the spec. Qodo reviews the pull request as well. Findings go through a verification pass, and a confirmed blocker goes back to the coding agent.
8. **QA agent.** Integration and end-to-end tests. A failure goes back to the coding agent.
9. **Human merge gate.** A human merges only after CI is green and Qodo's review of the final commit is done. A change Qodo skipped as trivial is not a finished review.
10. **Post-merge feedback triage.** Learns from review comments and edits, and can update the agent rules.

```mermaid
flowchart TD
  T["Ticket on GitHub<br/>draft-spec or ai-ready label"] --> S["Spec council<br/>feasibility, acceptance criteria"]
  T -- "ai-ready skips ahead" --> P
  S --> H1{{"Human approves spec"}}
  H1 --> P["Planning council<br/>technical plan, clash check"]
  P --> H2{{"Human approves plan"}}
  H2 --> C["Sandboxed coding agent<br/>isolated checkout, typecheck, lint, tests"]
  C --> PR["Pull request opened"]
  PR --> R["Review swarm<br/>security, performance, logic, spec match<br/>plus Qodo review"]
  R -- "confirmed blocker" --> C
  R --> Q["QA agent<br/>integration and end-to-end tests"]
  Q -- "failure" --> C
  Q --> H3{{"Human merges, only after CI is green<br/>and Qodo's review of the final commit is done"}}
  H3 --> F["Feedback triage<br/>learns from review comments and edits"]
  F -. "updates agent rules" .-> C
```

**Labels.** `draft-spec` starts at the spec council. `ai-ready` skips ahead to planning. `in-progress` marks a ticket the factory is implementing. The platform applies `spec-council-approved`, `planning-council-approved`, `review-swarm-approved`, `qa-approved`, `needs-clarification`, and `in-review`. Do not add those by hand.

**Qodo.** Qodo reviews the pull request. It may skip a change it judges trivial and withhold approval. That skip is not a finished review, and it is not a clean result. Before a merge, the human merge gate waits until the review of the final commit has finished, and the findings check passes:

```bash
npm run check:qodo-findings -- --pr-url <pull request url>
```

`scripts/check-qodo-findings.ts` exits `1` while a High or Medium finding is open, `0` when none are, and `2` when the findings cannot be read. It does not dismiss findings or lower severities, and it does not replace green CI or the human merge approval.

**Known limits.**

- The factory runs as a private cloud deployment. It is not reproducible from this repository alone: it needs cloud and model access.
- Qodo reviews need an active Qodo plan, and Qodo may skip trivial changes.
- Node 24 has a flaky auth test timeout.

License: MIT. See [LICENSE](LICENSE).
