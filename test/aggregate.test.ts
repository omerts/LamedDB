import { request as httpRequest } from "node:http";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CollectionService,
  LamedDB,
  LamedError,
  MemoryStore,
  type AggregateOptions,
  type FieldType,
  type JsonObject,
  type RunningServer,
} from "../src/index.js";
import { LIMITS } from "../src/validate.js";
import { startTestServer, TEST_API_KEY, type TestServer } from "./helpers.js";

const QUERY = "/v1/collections/orders/query";
const day = (n: number): string => new Date(Date.UTC(2026, 10, n)).toISOString();

interface Row {
  id: string;
  data: JsonObject;
}

describe("aggregate query", () => {
  let started: TestServer;
  let running: RunningServer;
  let db: LamedDB;
  let fetch: typeof globalThis.fetch;
  let url: string;

  beforeEach(async () => {
    started = await startTestServer();
    running = started.server;
    db = started.db;
    fetch = started.fetch;
    url = running.url;
    await db.admin.createCollection("orders", {
      fields: { status: "string", totalCents: "integer", createdAt: "timestamp", label: "string" },
      aliases: { amount: "totalCents", state: "status" },
    });
  });

  afterEach(async () => {
    await running.close();
  });

  async function seed(rows: readonly Row[]): Promise<void> {
    const orders = db.collection("orders");

    for (const row of rows) {
      await orders.put(row.id, row.data);
    }
  }

  async function post(
    body: unknown,
    path = QUERY,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: any; allow: string | null }> {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();

    return {
      status: response.status,
      body: text.length === 0 ? undefined : JSON.parse(text),
      allow: response.headers.get("allow"),
    };
  }

  const sample: Row[] = [
    { id: "a", data: { status: "paid", totalCents: 10, label: "b", createdAt: day(1) } },
    { id: "b", data: { status: "paid", totalCents: null, label: null, createdAt: day(3) } },
    { id: "c", data: { status: "paid", label: "a", createdAt: null } },
    { id: "d", data: { status: "open", totalCents: 100, label: "c", createdAt: day(2) } },
    { id: "e", data: { status: "paid", totalCents: 0, label: "a" } },
    { id: "f", data: { status: "paid", totalCents: -4, label: "d", createdAt: day(2) } },
  ];

  const aggregates = {
    n: { op: "count" },
    total: { op: "sum", field: "amount" },
    low: { op: "min", field: "totalCents" },
    high: { op: "max", field: "totalCents" },
    firstLabel: { op: "min", field: "label" },
    lastLabel: { op: "max", field: "label" },
    earliest: { op: "min", field: "createdAt" },
    latest: { op: "max", field: "createdAt" },
  } as const;

  describe("results", () => {
    it("matches a brute-force count and sum, skipping missing and null values", async () => {
      await seed(sample);
      const response = await post({ where: { status: "paid" }, aggregates });
      const expected = brute(sample, (row) => row.data.status === "paid");

      expect(response.status).toBe(200);
      expect(response.body.groups).toHaveLength(1);
      expect(response.body.groups[0]).toEqual({ key: {}, ...expected });
      expect(Object.keys(response.body.groups[0])).toEqual(["key", ...Object.keys(aggregates)]);
      expect(response.body.groups[0].n).toBe(expected.n);
      expect(response.body.groups[0].total).toBe(expected.total);
      expect(typeof response.body.groups[0].low).toBe("number");

      const throughSdk = await db.collection("orders").aggregate({
        where: { status: "paid" },
        aggregates,
      });

      expect(throughSdk).toEqual(response.body);
    });

    it("returns count 0 and null for sum, min, and max on an empty match", async () => {
      await seed(sample);
      const response = await post({
        where: { state: "held" },
        aggregates: {
          n: { op: "count" },
          total: { op: "sum", field: "totalCents" },
          low: { op: "min", field: "totalCents" },
          high: { op: "max", field: "createdAt" },
        },
      });

      expect(response).toMatchObject({
        status: 200,
        body: { groups: [{ key: {}, n: "0", total: null, low: null, high: null }] },
      });

      const none = await db.collection("orders").aggregate({
        where: { status: { eq: "held" } },
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "amount" } },
      });

      expect(none.groups).toEqual([{ key: {}, n: "0", total: null }]);
    });

    it("counts every record when where is omitted and resolves aliases", async () => {
      await seed(sample);
      const response = await post({
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "amount" } },
      });
      const expected = brute(sample, () => true);

      expect(response.body.groups[0]).toMatchObject({ n: expected.n, total: expected.total });

      const filtered = await post({
        where: { status: "paid", amount: { gte: 0 } },
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "totalCents" } },
      });
      const paidNonNegative = brute(
        sample,
        (row) => row.data.status === "paid" && typeof row.data.totalCents === "number" && row.data.totalCents >= 0,
      );

      expect(filtered.body.groups[0]).toEqual({
        key: {},
        n: paidNonNegative.n,
        total: paidNonNegative.total,
      });
    });

    it("treats the string null as that string and JSON null as missing", async () => {
      const orders = db.collection("orders");

      await orders.put("word", { status: "null", totalCents: 1 });
      await orders.put("empty", { status: null, totalCents: 2 });
      await orders.put("gone", { totalCents: 4 });

      const literal = await post({
        where: { status: "null" },
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "totalCents" } },
      });
      const missing = await post({
        where: { status: null },
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "totalCents" } },
      });
      const both = await post({
        where: { status: { in: ["null", null] } },
        aggregates: { n: { op: "count" } },
      });
      const throughSdk = await orders.aggregate({
        where: { status: "null" },
        aggregates: { n: { op: "count" } },
      });

      expect(literal.body.groups[0]).toEqual({ key: {}, n: "1", total: "1" });
      expect(missing.body.groups[0]).toEqual({ key: {}, n: "2", total: "6" });
      expect(both.body.groups[0]).toEqual({ key: {}, n: "3" });
      expect(throughSdk.groups).toEqual([{ key: {}, n: "1" }]);
      expect((await post({ where: { totalCents: "null" }, aggregates: { n: { op: "count" } } })).status).toBe(400);
      expect((await post({ where: { totalCents: null }, aggregates: { n: { op: "count" } } })).body.groups[0].n).toBe("0");
    });

    it("accepts null, in, and prefix in where the same way list filters do", async () => {
      await seed(sample);

      const missingStatus = await post({
        where: { status: null },
        aggregates: { n: { op: "count" } },
      });
      const either = await post({
        where: { status: { in: ["paid", "open"] } },
        aggregates: { n: { op: "count" } },
      });
      const prefixed = await post({
        where: { label: { prefix: "a" } },
        aggregates: { n: { op: "count" }, total: { op: "sum", field: "totalCents" } },
      });

      expect(missingStatus.body.groups[0]).toEqual({ key: {}, n: "0" });
      expect(either.body.groups[0]).toEqual({ key: {}, n: String(sample.length) });

      const labels = brute(sample, (row) => typeof row.data.label === "string" && row.data.label.startsWith("a"));

      expect(prefixed.body.groups[0]).toEqual({ key: {}, n: labels.n, total: labels.total });
      expect(prefixed.body.groups[0]).toEqual({ key: {}, n: "2", total: "0" });
    });

    it("keeps an aggregate named like an object member", async () => {
      await db.admin.createCollection("odd", {
        fields: { constructor: "integer" } as Record<string, FieldType>,
      });
      await db.collection("odd").put("a", { constructor: 5 });
      await db.collection("odd").put("b", {});
      const response = await post(
        { aggregates: { constructor: { op: "sum", field: "constructor" }, n: { op: "count" } } },
        "/v1/collections/odd/query",
      );

      expect(response.status).toBe(200);
      expect(response.body.groups[0].constructor).toBe("5");
      expect(response.body.groups[0].n).toBe("2");
    });
  });

  describe("invalid queries", () => {
    it("rejects sum on a string or timestamp, an unknown field or operator, an empty aggregates, and more than 10", async () => {
      await seed(sample.slice(0, 1));
      const cases: { body: unknown; message: RegExp }[] = [
        { body: { aggregates: { total: { op: "sum", field: "status" } } }, message: /Sum only works on integer fields/ },
        { body: { aggregates: { total: { op: "sum", field: "createdAt" } } }, message: /timestamp/ },
        { body: { aggregates: { total: { op: "sum", field: "id" } } }, message: /string/ },
        { body: { aggregates: { total: { op: "sum", field: "price" } } }, message: /unknown field "price"/ },
        { body: { aggregates: { total: { op: "avg", field: "totalCents" } } }, message: /Unknown aggregate operator "avg"/ },
        { body: { where: { status: { like: "paid" } }, aggregates: { n: { op: "count" } } }, message: /Unknown filter operator "like"/ },
        { body: { where: { price: 1 }, aggregates: { n: { op: "count" } } }, message: /unknown field "price"/ },
        { body: { aggregates: {} }, message: /1 to 10 aggregates, got 0/ },
        {
          body: {
            aggregates: Object.fromEntries(Array.from({ length: LIMITS.maxAggregates + 1 }, (_, index) => [`n${index}`, { op: "count" }])),
          },
          message: new RegExp(`got ${LIMITS.maxAggregates + 1}`),
        },
      ];

      for (const item of cases) {
        const response = await post(item.body);

        expect(response.status, JSON.stringify(item.body)).toBe(400);
        expect(response.body.error.code).toBe("invalid_argument");
        expect(response.body.error.message).toMatch(item.message);
      }

      const ten = await post({
        aggregates: Object.fromEntries(Array.from({ length: LIMITS.maxAggregates }, (_, index) => [`n${index}`, { op: "count" }])),
      });

      expect(ten.status).toBe(200);
      expect(ten.body.groups[0].n0).toBe("1");
    });

    it("rejects a sum outside the safe integer range and leaves the records in place", async () => {
      const orders = db.collection("orders");
      const huge = Number.MAX_SAFE_INTEGER;

      await orders.put("big", { totalCents: huge });
      await orders.put("one", { totalCents: 1 });

      const response = await post({ aggregates: { total: { op: "sum", field: "totalCents" } } });

      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("invalid_argument");
      expect(response.body.error.message).toBe('Sum "total" is outside the safe integer range.');
      expect(await orders.get("big")).toMatchObject({ version: 1, data: { totalCents: huge } });
      expect(await orders.get("one")).toMatchObject({ data: { totalCents: 1 } });
    });

    it("rejects unknown body fields, including groupBy, select, and orderBy", async () => {
      await seed(sample.slice(0, 1));
      const aggregatesBody = { aggregates: { n: { op: "count" } } };

      for (const extra of ["groupBy", "select", "orderBy", "filter", "limit", "surprise"]) {
        const response = await post({ ...aggregatesBody, [extra]: extra === "groupBy" ? ["status"] : true });

        expect(response.status, extra).toBe(400);
        expect(response.body.error).toMatchObject({
          code: "invalid_argument",
          message: `Unknown property "${extra}". Expected "where" and "aggregates".`,
        });
      }

      const missing = await post({ ...aggregatesBody, groupBy: ["status"] }, "/v1/collections/ghost/query");

      expect(missing.status).toBe(400);
      expect((await db.collection("orders").get("a")).version).toBe(1);
    });

    it("rejects a bad where, a bad aggregate shape, and headers or query parameters, and leaves records unchanged", async () => {
      await seed(sample.slice(0, 2));
      const bad: unknown[] = [
        null,
        [],
        "nope",
        {},
        { where: { status: "paid" } },
        { aggregates: [] },
        { aggregates: { n: "count" } },
        { aggregates: { n: { op: "count", field: "status" } } },
        { aggregates: { n: { op: "min" } } },
        { aggregates: { n: { op: "sum" } } },
        { aggregates: { n: { op: "max", field: "" } } },
        { aggregates: { n: { op: "count", extra: true } } },
        { aggregates: { key: { op: "count" } } },
        { aggregates: { "bad-name": { op: "count" } } },
        { where: [], aggregates: { n: { op: "count" } } },
        { where: { status: {} }, aggregates: { n: { op: "count" } } },
        { where: { amount: { gte: null } }, aggregates: { n: { op: "count" } } },
        { where: { status: { prefix: "" } }, aggregates: { n: { op: "count" } } },
        { where: { totalCents: { prefix: "1" } }, aggregates: { n: { op: "count" } } },
        {
          where: { amount: { gte: 1 }, totalCents: { gte: 2 } },
          aggregates: { n: { op: "count" } },
        },
        {
          where: Object.fromEntries(Array.from({ length: LIMITS.maxFilterClauses + 1 }, (_, index) => [`f${index}`, "x"])),
          aggregates: { n: { op: "count" } },
        },
      ];

      for (const body of bad) {
        const response = await post(body);

        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(response.body.error.code).toBe("invalid_argument");
      }

      for (const headers of [{ "if-match": '"1"' }, { "idempotency-key": "k" }, { "if-none-match": "*" }]) {
        const response = await post({ aggregates: { n: { op: "count" } } }, QUERY, headers);

        expect(response.status, JSON.stringify(headers)).toBe(400);
        expect(response.body.error.code).toBe("invalid_argument");
      }

      for (const query of ["?limit=1", "?foo=1", "?groupBy=status"]) {
        const response = await post({ aggregates: { n: { op: "count" } } }, `${QUERY}${query}`);

        expect(response.status, query).toBe(400);
        expect(response.body.error.message).toMatch(/^Unknown query parameter/);
      }

      const text = await fetch(`${url}${QUERY}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });

      expect(text.status).toBe(400);

      const versions = (await db.collection("orders").list()).records.map((record) => record.version);

      expect(versions).toEqual([1, 1]);
    });

    it("returns 404 for a missing collection, 400 for a bad name, and 405 for other methods", async () => {
      expect((await post({ aggregates: { n: { op: "count" } } }, "/v1/collections/ghost/query")).status).toBe(404);
      expect((await post({ aggregates: { n: { op: "count" } } }, "/v1/collections/bad%20name/query")).status).toBe(400);

      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const response = await fetch(`${url}${QUERY}`, { method });

        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
      }
    });
  });

  describe("auth", () => {
    it("requires a key before the body is read and before storage is touched", async () => {
      const touched: string[] = [];
      const watched = new Proxy(new MemoryStore(), {
        get(target, property, receiver) {
          const value: unknown = Reflect.get(target, property, receiver);

          if (typeof value !== "function") {
            return value;
          }

          return (...args: unknown[]): unknown => {
            touched.push(String(property));

            return (value as (...inner: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const guarded = await startTestServer({ store: watched });

      try {
        const missing = await globalThis.fetch(`${guarded.server.url}${QUERY}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ aggregates: { n: { op: "count" } } }),
        });

        expect(missing.status).toBe(401);
        expect(missing.headers.get("www-authenticate")).toBe("Bearer");
        expect(await missing.json()).toEqual({
          error: { code: "unauthenticated", message: "A valid API key is required." },
        });

        const wrong = await globalThis.fetch(`${guarded.server.url}${QUERY}`, {
          method: "POST",
          headers: { authorization: "Bearer nope", "content-type": "application/json" },
          body: JSON.stringify({ groupBy: ["status"] }),
        });

        expect(wrong.status).toBe(401);

        const early = await new Promise<number>((resolve) => {
          const request = httpRequest(
            `${guarded.server.url}${QUERY}`,
            { method: "POST", headers: { "content-type": "application/json", "content-length": "1000" } },
            (response) => {
              response.resume();
              resolve(response.statusCode ?? 0);
              request.destroy();
            },
          );

          request.on("error", () => undefined);
          request.write("{");
        });

        expect(early).toBe(401);
        expect(touched).toEqual([]);
      } finally {
        await guarded.server.close();
      }
    });
  });

  describe("SDK and service", () => {
    it("rejects bad options before any request is sent", async () => {
      let calls = 0;
      const counting = new LamedDB({
        baseUrl: url,
        apiKey: TEST_API_KEY,
        fetch: (input, init) => {
          calls += 1;

          return globalThis.fetch(input, init);
        },
      });
      const orders = counting.collection("orders");
      const bad: unknown[] = [
        undefined,
        null,
        [],
        { where: { status: "paid" } },
        { aggregates: {} },
        { aggregates: { n: { op: "count" } }, groupBy: ["status"] },
        { aggregates: { n: { op: "avg" } } },
        { aggregates: { n: { op: "count", field: "status" } } },
        { aggregates: { total: { op: "sum" } } },
        { where: { status: { like: "a" } }, aggregates: { n: { op: "count" } } },
        { where: { status: { in: [] } }, aggregates: { n: { op: "count" } } },
        { where: { status: { in: ["a,b"] } }, aggregates: { n: { op: "count" } } },
        { where: { totalCents: 1.5 }, aggregates: { n: { op: "count" } } },
        { where: [], aggregates: { n: { op: "count" } } },
      ];

      for (const options of bad) {
        await expect(orders.aggregate(options as AggregateOptions), JSON.stringify(options)).rejects.toMatchObject({
          code: "invalid_argument",
        });
      }

      const hidden: AggregateOptions = { aggregates: { n: { op: "count" } } };

      Object.defineProperty(hidden, "groupBy", { value: ["status"], enumerable: false });
      await expect(orders.aggregate(hidden)).rejects.toMatchObject({ code: "invalid_argument" });
      expect(calls).toBe(0);
    });

    it("passes server errors through and rejects a bad name before sending", async () => {
      await expect(db.collection("ghost").aggregate({ aggregates: { n: { op: "count" } } })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(db.collection("orders").aggregate({ aggregates: { total: { op: "sum", field: "nope" } } })).rejects.toBeInstanceOf(
        LamedError,
      );

      let calls = 0;
      const local = new LamedDB({
        baseUrl: url,
        apiKey: TEST_API_KEY,
        fetch: async () => {
          calls += 1;
          throw new Error("should not send");
        },
      });

      await expect(local.collection("bad name").aggregate({ aggregates: { n: { op: "count" } } })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      expect(calls).toBe(0);
    });

    it("rejects a non-object body, symbol keys, and a sum of the wrong type before writing", async () => {
      const service = new CollectionService(new MemoryStore());

      await service.createCollection("orders", { fields: { status: "string", totalCents: "integer" } });
      await service.putRecord("orders", "a", { status: "paid", totalCents: 3 });

      const symbolBody: Record<string, unknown> = { aggregates: { n: { op: "count" } } };

      Object.defineProperty(symbolBody, Symbol("extra"), { value: true });
      await expect(service.aggregateRecords("orders", symbolBody)).rejects.toMatchObject({ code: "invalid_argument" });

      const hidden: Record<string, unknown> = { aggregates: { n: { op: "count" } } };

      Object.defineProperty(hidden, "select", { value: ["status"], enumerable: false });
      await expect(service.aggregateRecords("orders", hidden)).rejects.toMatchObject({
        code: "invalid_argument",
        message: 'Unknown property "select". Expected "where" and "aggregates".',
      });
      await expect(service.aggregateRecords("orders", { aggregates: { total: { op: "sum", field: "status" } } })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(service.aggregateRecords(5 as never, { aggregates: { n: { op: "count" } } })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      expect(await service.getRecord("orders", "a")).toMatchObject({ version: 1, data: { totalCents: 3 } });
    });

    it("reads one snapshot and does not await between the scan and the result", async () => {
      const store = new MemoryStore();
      const service = new CollectionService(store);

      await service.createCollection("orders", { fields: { totalCents: "integer" } });
      await service.putRecord("orders", "a", { totalCents: 1 });
      await service.putRecord("orders", "b", { totalCents: 2 });

      const state = await store.getCollection("orders");

      if (state === null) {
        throw new Error("orders was not stored");
      }

      const pending = store.aggregateRecords({
        collection: "orders",
        collectionRevision: state.revision,
        filters: [],
        aggregates: [
          { name: "n", op: "count" },
          { name: "total", op: "sum", field: "totalCents" },
        ],
      });

      expect(inspect(pending)).not.toContain("<pending>");

      await store.putRecord({
        collection: "orders",
        id: "a",
        data: { totalCents: 100 },
        createOnly: false,
        collectionRevision: state.revision,
      });

      await expect(pending).resolves.toEqual({ groups: [{ key: {}, n: "2", total: "3" }] });
      expect(await service.aggregateRecords("orders", { aggregates: { total: { op: "sum", field: "totalCents" } } })).toEqual({
        groups: [{ key: {}, total: "102" }],
      });
    });
  });
});

function brute(rows: readonly Row[], match: (row: Row) => boolean): Record<string, string | number | null> {
  const matched = rows.filter(match);
  const numbers = matched
    .map((row) => own(row.data, "totalCents"))
    .filter((value): value is number => typeof value === "number");
  const labels = matched
    .map((row) => own(row.data, "label"))
    .filter((value): value is string => typeof value === "string");
  const times = matched
    .map((row) => own(row.data, "createdAt"))
    .filter((value): value is string => typeof value === "string");

  return {
    n: String(matched.length),
    total: numbers.length === 0 ? null : String(numbers.reduce((sum, value) => sum + value, 0)),
    low: extreme(numbers, "min"),
    high: extreme(numbers, "max"),
    firstLabel: extreme(labels, "min"),
    lastLabel: extreme(labels, "max"),
    earliest: extreme(times, "min"),
    latest: extreme(times, "max"),
  };
}

function own(data: JsonObject, field: string): unknown {
  return Object.prototype.hasOwnProperty.call(data, field) ? data[field] : undefined;
}

function extreme(values: readonly (string | number)[], direction: "min" | "max"): string | number | null {
  const first = values[0];

  if (first === undefined) {
    return null;
  }

  return values.reduce((best, value) => {
    if (direction === "min") {
      return value < best ? value : best;
    }

    return value > best ? value : best;
  }, first);
}
