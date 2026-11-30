import { request as httpRequest } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
  CollectionService,
  LamedDB,
  MemoryStore,
  type ChangeEntry,
  type ChangeResult,
  type RunningServer,
} from "../src/index.js";
import { changeLogMaxFromEnv, LIMITS } from "../src/validate.js";
import { startTestServer, TEST_API_KEY, type TestServer } from "./helpers.js";

const BASE = "/v1/collections/orders/changes";

describe("change log", () => {
  const running: RunningServer[] = [];

  afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.close()));
  });

  async function start(): Promise<TestServer> {
    const server = await startTestServer();

    running.push(server.server);

    return server;
  }

  it("appends one entry for a create, a replace, and a delete, in commit order", async () => {
    const { db, fetch, server } = await start();
    const orders = db.collection("orders");

    await db.admin.createCollection("orders", { fields: { status: "string" } });
    await orders.put("a", { status: "open", note: "kept" });
    await orders.put("a", { status: "paid", note: "kept" });
    await orders.delete("a");

    const response = await fetch(`${server.url}${BASE}`);
    const body = (await response.json()) as ChangeResult;

    expect(response.status).toBe(200);
    expect(body.changes.map((change) => [change.type, change.id, change.version])).toEqual([
      ["put", "a", 1],
      ["put", "a", 2],
      ["delete", "a", 2],
    ]);
    expect(body.nextPosition).toBe(body.changes[2]?.position);
    expect(body.changes.every((change) => !Object.hasOwn(change, "data"))).toBe(true);
    expect(Object.keys(body.changes[0] ?? {}).sort()).toEqual(["id", "position", "time", "type", "version"]);
    expect(body.changes[0]?.position).toMatch(/[A-Za-z]/);
    expect(body.changes.map((change) => change.position)).toEqual([
      body.changes[0]?.position,
      body.changes[1]?.position,
      body.nextPosition,
    ]);
  });

  it("appends nothing for a replay, a 412, a 400, or an already_exists", async () => {
    const { db, fetch, server } = await start();

    await db.admin.createCollection("orders", { fields: { status: "string" } });

    const mismatched = await fetch(`${server.url}/v1/collections/orders/records/a`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": '"1"',
        "if-none-match": "*",
      },
      body: JSON.stringify({ status: "open" }),
    });

    expect(mismatched.status).toBe(400);

    const orders = db.collection("orders");

    await orders.put("a", { status: "open" }, { idempotencyKey: "once", createOnly: true });
    await orders.put("a", { status: "open" }, { idempotencyKey: "once", createOnly: true });
    await expect(orders.put("a", { status: "paid" }, { ifVersion: 9 })).rejects.toMatchObject({
      code: "precondition_failed",
      status: 412,
    });
    await expect(orders.put("b", { status: "open" }, { createOnly: true, ifVersion: 1 })).rejects.toMatchObject({
      code: "invalid_argument",
      status: 400,
    });
    await expect(orders.delete("a", { ifVersion: 4 })).rejects.toMatchObject({
      code: "precondition_failed",
      status: 412,
    });
    await expect(db.admin.createCollection("orders", { fields: { status: "string" } })).rejects.toMatchObject({
      code: "already_exists",
      status: 409,
    });

    const page = await orders.changes();

    expect(page.changes.map((change) => [change.type, change.id, change.version])).toEqual([["put", "a", 1]]);
    expect(await orders.get("a")).toEqual({ id: "a", version: 1, data: { status: "open" } });
  });

  it("walks with nextPosition while writes commit and does not repeat or skip", async () => {
    const { db } = await start();

    await db.admin.createCollection("orders", { fields: { status: "string" } });

    const orders = db.collection("orders");
    const seen: Array<Pick<ChangeEntry, "id" | "version" | "type">> = [];
    let after: string | undefined;

    for (let index = 0; index < 5; index += 1) {
      await orders.put(`id-${index}`, { status: "open" });

      if (index === 2) {
        await orders.put("id-0", { status: "paid" });
      }

      const page = await orders.changes(after === undefined ? { limit: 1 } : { after, limit: 1 });

      if (page.changes.length > 0) {
        expect(page.nextPosition).toBe(page.changes[page.changes.length - 1]?.position);
      }

      for (const change of page.changes) {
        expect(seen).not.toContainEqual({ id: change.id, version: change.version, type: change.type });
        seen.push({ id: change.id, version: change.version, type: change.type });
      }

      after = page.nextPosition;
    }

    while (seen.length < 6) {
      const page = await orders.changes({ ...(after === undefined ? {} : { after }), limit: 2 });

      expect(page.changes.length).toBeGreaterThan(0);
      expect(page.nextPosition).toBe(page.changes[page.changes.length - 1]?.position);

      for (const change of page.changes) {
        expect(seen).not.toContainEqual({ id: change.id, version: change.version, type: change.type });
        seen.push({ id: change.id, version: change.version, type: change.type });
      }

      after = page.nextPosition;
    }

    const done = await orders.changes({ ...(after === undefined ? {} : { after }), limit: 10 });

    expect(done.changes).toEqual([]);
    expect(done.nextPosition).toBe(after);
    expect(seen).toEqual([
      { id: "id-0", version: 1, type: "put" },
      { id: "id-1", version: 1, type: "put" },
      { id: "id-2", version: 1, type: "put" },
      { id: "id-0", version: 2, type: "put" },
      { id: "id-3", version: 1, type: "put" },
      { id: "id-4", version: 1, type: "put" },
    ]);
  });

  it("gives concurrent puts distinct positions and resumes after the first", async () => {
    const { db } = await start();

    await db.admin.createCollection("orders", { fields: { status: "string" } });

    const orders = db.collection("orders");

    await Promise.all([
      orders.put("a", { status: "open" }),
      orders.put("b", { status: "open" }),
      orders.put("c", { status: "open" }),
    ]);

    const page = await orders.changes();
    const first = page.changes[0];

    if (first === undefined) {
      throw new Error("expected a committed change");
    }

    const rest = await orders.changes({ after: first.position });

    expect(page.changes.map((change) => change.id).sort()).toEqual(["a", "b", "c"]);
    expect(new Set(page.changes.map((change) => change.position)).size).toBe(3);
    expect(rest.changes.map((change) => change.position)).toEqual(page.changes.slice(1).map((change) => change.position));
    expect(page.changes.every((change) => change.version === 1 && change.type === "put")).toBe(true);
  });

  it("pages with the default limit and rejects a limit above 100", async () => {
    const { db, fetch, server } = await start();

    await db.admin.createCollection("orders", { fields: { status: "string" } });

    const orders = db.collection("orders");

    for (let index = 0; index < LIMITS.defaultChangeLimit + 1; index += 1) {
      await orders.put(`id-${index}`, { status: "open" });
    }

    const first = await orders.changes();
    const second = await orders.changes({ after: first.nextPosition });

    expect(first.changes).toHaveLength(LIMITS.defaultChangeLimit);
    expect(second.changes).toHaveLength(1);
    expect(second.changes[0]?.id).toBe(`id-${LIMITS.defaultChangeLimit}`);
    expect(first.changes.map((change) => change.id)).not.toContain(second.changes[0]?.id);

    const accepted = await fetch(`${server.url}${BASE}?limit=${LIMITS.maxChangeLimit}`);
    const tooHigh = await fetch(`${server.url}${BASE}?limit=${LIMITS.maxChangeLimit + 1}`);
    const zero = await fetch(`${server.url}${BASE}?limit=0`);
    const text = await fetch(`${server.url}${BASE}?limit=abc`);
    const tooHighBody = (await tooHigh.json()) as { error: { code: string; message: string } };

    expect(accepted.status).toBe(200);
    expect(tooHigh.status).toBe(400);
    expect(zero.status).toBe(400);
    expect(text.status).toBe(400);
    expect(tooHighBody.error).toMatchObject({
      code: "invalid_argument",
      message: `limit must be a whole number from 1 to ${LIMITS.maxChangeLimit}.`,
    });
    expect((await orders.changes({ limit: 1 })).changes).toHaveLength(1);
  });

  it("rejects an expired, foreign, recreated, or raw position and does not return the log", async () => {
    const clock = { millis: 15 };
    const store = new MemoryStore({ now: () => clock.millis, maxChangeLogEntries: 2 });
    const started = await startTestServer({ store });

    running.push(started.server);

    await started.db.admin.createCollection("orders", { fields: { status: "string" } });
    await started.db.admin.createCollection("tickets", { fields: { status: "string" } });
    await started.db.admin.createCollection("notes", { fields: { status: "string" } });

    const orders = started.db.collection("orders");
    const start = await orders.changes();

    expect(start.changes).toEqual([]);

    await orders.put("a", { status: "open", detail: "not-in-the-log" });

    const afterFirst = (await orders.changes()).nextPosition;

    await orders.put("b", { status: "open" });
    await orders.put("c", { status: "open" });
    await started.db.collection("tickets").put("t", { status: "open" });

    const expired = await started.fetch(
      `${started.server.url}${BASE}?after=${encodeURIComponent(start.nextPosition)}`,
    );
    const expiredBody = (await expired.json()) as { error: { code: string; message: string }; changes?: unknown };

    expect(expired.status).toBe(410);
    expect(expiredBody.error.code).toBe("position_expired");
    expect(expiredBody.error.message).toContain("no longer available");
    expect(expiredBody.changes).toBeUndefined();

    const stillThere = await orders.changes({ after: afterFirst });

    expect(stillThere.changes.map((change) => [change.id, change.time])).toEqual([
      ["b", 15],
      ["c", 15],
    ]);
    expect(stillThere.changes.every((change) => !Object.hasOwn(change, "data") && !Object.hasOwn(change, "detail"))).toBe(
      true,
    );

    await orders.put("d", { status: "open" });
    await expect(orders.changes({ after: afterFirst })).rejects.toMatchObject({
      code: "position_expired",
      status: 410,
    });

    const retained = await orders.changes();

    expect(retained.changes.map((change) => change.id)).toEqual(["c", "d"]);

    const foreign = await started.fetch(
      `${started.server.url}/v1/collections/tickets/changes?after=${encodeURIComponent(retained.nextPosition)}`,
    );
    const foreignBody = (await foreign.json()) as { error: { code: string }; changes?: unknown };

    expect(foreign.status).toBe(410);
    expect(foreignBody.error.code).toBe("position_expired");
    expect(foreignBody.changes).toBeUndefined();

    const emptyForeign = await started.fetch(
      `${started.server.url}/v1/collections/notes/changes?after=${encodeURIComponent(retained.nextPosition)}`,
    );

    expect(emptyForeign.status).toBe(410);
    expect(((await emptyForeign.json()) as { changes?: unknown }).changes).toBeUndefined();

    const tickets = await started.db.collection("tickets").changes();

    expect(tickets.changes.map((change) => change.id)).toEqual(["t"]);

    const raw = await started.fetch(`${started.server.url}${BASE}?after=1`);
    const rawBody = (await raw.json()) as { error: { code: string }; changes?: unknown };

    expect(raw.status).toBe(400);
    expect(rawBody.error.code).toBe("invalid_argument");
    expect(rawBody.changes).toBeUndefined();
    expect((await orders.changes()).changes.map((change) => change.id)).toEqual(["c", "d"]);

    await started.db.admin.deleteCollection("orders");
    await started.db.admin.createCollection("orders", { fields: { status: "string" } });
    await orders.put("fresh", { status: "open" });

    const recreated = await started.fetch(
      `${started.server.url}${BASE}?after=${encodeURIComponent(retained.nextPosition)}`,
    );
    const recreatedBody = (await recreated.json()) as { error: { code: string }; changes?: unknown };

    expect(recreated.status).toBe(410);
    expect(recreatedBody.error.code).toBe("position_expired");
    expect(recreatedBody.changes).toBeUndefined();
    expect((await orders.changes()).changes.map((change) => [change.id, change.version])).toEqual([["fresh", 1]]);
    expect((await started.db.collection("tickets").changes()).changes.map((change) => change.id)).toEqual(["t"]);
  });

  it("rejects unknown query parameters, conditional headers, and a body", async () => {
    const { db, fetch, server } = await start();

    await db.admin.createCollection("orders", { fields: { status: "string" } });
    await db.collection("orders").put("a", { status: "open" });

    for (const query of ["?foo=1", "?filters=1", "?cursor=abc", "?after=abc&after=def", "?limit=1&limit=2", "?after="]) {
      const response = await fetch(`${server.url}${BASE}${query}`);
      const body = (await response.json()) as { error: { code: string; message: string } };

      expect(response.status, query).toBe(400);
      expect(body.error.code).toBe("invalid_argument");
    }

    const unknown = await fetch(`${server.url}${BASE}?foo=1`);
    const unknownBody = (await unknown.json()) as { error: { message: string } };

    expect(unknownBody.error.message).toContain('Unknown query parameter "foo"');

    for (const headers of [{ "if-match": '"1"' }, { "idempotency-key": "k" }, { "if-none-match": "*" }]) {
      expect((await fetch(`${server.url}${BASE}`, { headers })).status).toBe(400);
    }

    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        `${server.url}${BASE}`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${TEST_API_KEY}`,
            "content-type": "application/json",
            "content-length": "2",
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );

      request.on("error", reject);
      request.end("{}");
    });

    expect(status).toBe(400);
    expect((await db.collection("orders").changes()).changes).toHaveLength(1);
  });

  it("returns 401 before any storage read and 404 or 405 afterward", async () => {
    const touched: string[] = [];
    const spy = new MemoryStore();
    const watched = new Proxy(spy, {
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

    running.push(guarded.server);

    const missing = await globalThis.fetch(`${guarded.server.url}${BASE}?foo=1&after=1`);
    const missingBody = (await missing.json()) as { error: { code: string; message: string } };
    const wrong = await globalThis.fetch(`${guarded.server.url}${BASE}`, {
      headers: { authorization: "Bearer nope" },
    });

    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");
    expect(missingBody.error).toEqual({ code: "unauthenticated", message: "A valid API key is required." });
    expect(wrong.status).toBe(401);

    const early = await new Promise<number>((resolve) => {
      const request = httpRequest(
        `${guarded.server.url}${BASE}`,
        { method: "GET", headers: { "content-length": "1000" } },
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

    const { fetch, server, db } = await start();

    expect((await fetch(`${server.url}/v1/collections/missing/changes`)).status).toBe(404);
    expect((await fetch(`${server.url}/v1/collections/bad%20name/changes`)).status).toBe(400);

    await db.admin.createCollection("orders", { fields: { status: "string" } });
    await db.collection("orders").put("a", { status: "open" });

    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await fetch(`${server.url}${BASE}`, { method });

      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    }

    expect((await db.collection("orders").changes()).changes).toHaveLength(1);
  });

  it("rejects unknown SDK options before sending a request", async () => {
    const { server } = await start();
    let calls = 0;
    const client = new LamedDB({
      baseUrl: server.url,
      apiKey: TEST_API_KEY,
      fetch: async () => {
        calls += 1;

        return new Response("{}", { status: 200 });
      },
    });
    const symbolic: Record<string, unknown> = {};

    Object.defineProperty(symbolic, Symbol("lane"), { value: true });

    await expect(client.collection("orders").changes({ limit: 101 })).rejects.toMatchObject({
      code: "invalid_argument",
      status: 400,
    });
    await expect(client.collection("orders").changes({ after: "" })).rejects.toMatchObject({
      code: "invalid_argument",
      status: 400,
    });
    await expect(client.collection("orders").changes({ extra: true } as never)).rejects.toMatchObject({
      code: "invalid_argument",
      message: 'Unknown change option "extra".',
    });
    await expect(client.collection("orders").changes(symbolic as never)).rejects.toMatchObject({
      code: "invalid_argument",
      message: 'Unknown change option "symbol".',
    });
    await expect(client.collection("orders").changes([] as never)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(calls).toBe(0);
  });

  it("rejects unknown service options and a non-object page request", async () => {
    const service = new CollectionService(new MemoryStore());

    await service.createCollection("orders", { fields: { status: "string" } });
    await service.putRecord("orders", "a", { status: "open" });

    const hidden: Record<string, unknown> = { limit: 1 };

    Object.defineProperty(hidden, "extra", { value: true, enumerable: false });

    const symbolic: Record<string, unknown> = { limit: 1 };

    Object.defineProperty(symbolic, Symbol("lane"), { value: true });

    await expect(service.listChanges("orders", { surprise: 1 })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service.listChanges("orders", hidden)).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service.listChanges("orders", symbolic)).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service.listChanges("orders", 5)).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service.listChanges(5 as never)).rejects.toMatchObject({ code: "invalid_argument" });

    const page = await service.listChanges("orders");

    expect(page.changes).toHaveLength(1);
    expect(page.changes[0]?.type).toBe("put");
  });

  it("reads the change log cap from the environment and rejects a bad store option", () => {
    expect(LIMITS.maxChangeLogEntries).toBe(10_000);
    expect(LIMITS.defaultChangeLimit).toBe(50);
    expect(LIMITS.maxChangeLimit).toBe(100);
    expect(changeLogMaxFromEnv({})).toBe(LIMITS.maxChangeLogEntries);
    expect(changeLogMaxFromEnv({ LAMEDDB_CHANGE_LOG_MAX: "" })).toBe(LIMITS.maxChangeLogEntries);
    expect(changeLogMaxFromEnv({ LAMEDDB_CHANGE_LOG_MAX: "25" })).toBe(25);
    expect(() => changeLogMaxFromEnv({ LAMEDDB_CHANGE_LOG_MAX: "0" })).toThrow(
      expect.objectContaining({
        code: "invalid_argument",
        status: 400,
        message: "LAMEDDB_CHANGE_LOG_MAX must be a positive integer.",
      }),
    );
    expect(() => changeLogMaxFromEnv(null as unknown as { LAMEDDB_CHANGE_LOG_MAX?: unknown })).toThrow(
      expect.objectContaining({ message: "Environment must be an object." }),
    );
    expect(() => new MemoryStore({ maxChangeLogEntries: 0 })).toThrow(
      expect.objectContaining({
        code: "invalid_argument",
        status: 400,
        message: "maxChangeLogEntries must be a positive integer.",
      }),
    );
    expect(() => new MemoryStore({ maxChangeLog: 2 } as never)).toThrow(
      expect.objectContaining({ message: 'Unknown store option "maxChangeLog".' }),
    );
  });
});
