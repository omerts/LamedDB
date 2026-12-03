import { request as httpRequest } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
  AdaptivePlanner,
  Catalog,
  EngineRegistry,
  INACTIVE_ADAPTATION,
  MemoryStore,
  duckdbReadDescriptor,
  listen,
  postgresStoreDescriptor,
  type AdaptationSnapshot,
  type PostgresStore,
  type RunningServer,
} from "../src/index.js";
import { startTestServer, TEST_API_KEY } from "./helpers.js";

const AUTH = { authorization: `Bearer ${TEST_API_KEY}` };

function fixture(
  indexes?: { collection: string; field: string }[],
  collection?: { revision: number; fields: Record<string, "string" | "integer" | "timestamp"> },
) {
  const registry = new EngineRegistry();

  registry.register("postgres", new MemoryStore(), postgresStoreDescriptor());
  registry.register("duckdb", new MemoryStore(), duckdbReadDescriptor());

  const catalog = new Catalog(registry, "postgres");
  let clock = 1_000;
  let loads = 0;
  const authority = {
    async ensureAdaptiveIndex() {
      return false;
    },
    async readSnapshot() {
      throw new Error("snapshot");
    },
    async hasAdaptiveIndex() {
      return false;
    },
    async getCollection(name: string) {
      if (collection === undefined) {
        return null;
      }

      return { name, revision: collection.revision, fields: collection.fields };
    },
    ...(indexes === undefined
      ? {}
      : {
          async listAdaptiveIndexes() {
            loads += 1;

            return indexes;
          },
        }),
  };
  const planner = new AdaptivePlanner({
    registry,
    catalog,
    authority: authority as unknown as PostgresStore,
    projections: {
      async build() {
        throw new Error("build was called");
      },
      async restore() {},
      async retire() {},
    },
    now: () => clock,
    windowMs: 100,
    minShapeCount: 100,
    cooldownMs: 1,
    fallbackLimit: 9,
  });

  return { planner, catalog, loads: () => loads, advance: (ms: number) => (clock += ms) };
}

describe("planner snapshot", () => {
  it("reports shapes per kind with window counts, ops and the observed engine", async () => {
    const { planner, advance } = fixture();

    planner.observe({
      kind: "list",
      collection: "orders",
      filters: [{ field: "status", op: "eq", scalar: true }],
      sortField: "id",
      engine: "postgres",
    });
    planner.observe({
      kind: "aggregate",
      collection: "orders",
      filters: [{ field: "status", op: "eq", scalar: true }],
      aggregateFields: [],
      engine: "duckdb",
    });
    advance(100);
    planner.observe({
      kind: "list",
      collection: "orders",
      filters: [{ field: "status", op: "eq", scalar: true }],
      engine: "duckdb",
    });

    const snapshot = await planner.snapshot();

    expect(snapshot.active).toBe(true);
    expect(snapshot.shapes).toEqual([
      {
        collection: "orders",
        kind: "aggregate",
        plan: "index",
        fields: ["status"],
        ops: ["eq"],
        windows: { open: 0, closed: [1] },
        catalogEngine: "postgres",
        lastServedBy: "duckdb",
      },
      {
        collection: "orders",
        kind: "list",
        plan: "index",
        fields: ["status"],
        ops: ["eq"],
        windows: { open: 1, closed: [1] },
        catalogEngine: "postgres",
        lastServedBy: "duckdb",
      },
    ]);
    expect(snapshot.indexes).toEqual([]);
    expect(snapshot.representations).toEqual([]);
    await planner.close();
  });

  it("does not move window boundaries when polled", async () => {
    const { planner, advance } = fixture();

    planner.observe({ kind: "list", collection: "orders", filters: [{ field: "status", op: "eq", scalar: true }] });
    advance(250);

    const first = await planner.snapshot();
    const second = await planner.snapshot();

    expect(first.shapes[0]?.windows).toEqual({ open: 0, closed: [1, 0] });
    expect(second).toEqual(first);

    // The real roll still happens from the original window start on the next observation.
    planner.observe({ kind: "list", collection: "orders", filters: [{ field: "status", op: "eq", scalar: true }] });

    expect((await planner.snapshot()).shapes[0]?.windows).toEqual({ open: 1, closed: [1, 0] });
    await planner.close();
  });

  it("reports catalog representations, a covering hint and indexes from the store", async () => {
    const { planner, catalog } = fixture([
      { collection: "orders", field: "status" },
      { collection: "carts", field: "owner" },
    ]);

    planner.observe({
      kind: "aggregate",
      collection: "orders",
      filters: [{ field: "totalCents", op: "gt", scalar: true }],
      aggregateFields: ["totalCents"],
    });
    planner.observe({
      kind: "aggregate",
      collection: "orders",
      filters: [{ field: "status", op: "in", scalar: false }],
      aggregateFields: [],
    });
    catalog.publish(catalog.current().generation, {
      representations: [
        { engine: "duckdb", collection: "orders", fields: ["totalCents"], schemaVersion: 1, sourceGeneration: 1 },
      ],
    });

    const snapshot = await planner.snapshot();
    const byFields = Object.fromEntries(snapshot.shapes.map((shape) => [shape.fields.join(","), shape.catalogEngine]));

    expect(byFields).toEqual({ totalCents: "duckdb", status: "postgres" });
    expect(snapshot.indexes).toEqual([
      { collection: "carts", field: "owner" },
      { collection: "orders", field: "status" },
    ]);
    expect(snapshot.representations).toEqual([{ collection: "orders", fields: ["totalCents"], engine: "duckdb" }]);
    await planner.close();
  });

  it("reports the writer for a list the router would send to PostgreSQL", async () => {
    const { planner, catalog } = fixture(undefined, {
      revision: 1,
      fields: { status: "string", totalCents: "integer" },
    });

    planner.observe({
      kind: "list",
      collection: "orders",
      filters: [{ field: "status", op: "eq", scalar: true }],
      sortField: "totalCents",
    });

    const publish = (representation: {
      fields: string[];
      schemaVersion: number;
      appliedPosition?: string;
      manifestVersion?: number;
    }) => {
      catalog.publish(catalog.current().generation, {
        representations: [
          {
            engine: "duckdb",
            collection: "orders",
            fields: representation.fields,
            schemaVersion: representation.schemaVersion,
            sourceGeneration: 1,
            ...(representation.appliedPosition === undefined ? {} : { appliedPosition: representation.appliedPosition }),
            ...(representation.manifestVersion === undefined ? {} : { manifestVersion: representation.manifestVersion }),
          },
        ],
      });
    };
    const listEngine = async () => (await planner.snapshot()).shapes.find((shape) => shape.kind === "list")?.catalogEngine;

    publish({ fields: ["status", "totalCents"], schemaVersion: 1 });
    expect(await listEngine()).toBe("postgres");

    publish({ fields: ["status"], schemaVersion: 1, appliedPosition: "1", manifestVersion: 1 });
    expect(await listEngine()).toBe("postgres");

    publish({ fields: ["status", "totalCents"], schemaVersion: 2, appliedPosition: "1", manifestVersion: 1 });
    expect(await listEngine()).toBe("postgres");

    publish({ fields: ["totalCents", "status"], schemaVersion: 1, appliedPosition: "1", manifestVersion: 1 });
    expect(await listEngine()).toBe("duckdb");

    await planner.close();
  });

  it("forgets a deleted collection and rejects a bad engine in a usage event", async () => {
    const { planner } = fixture();

    planner.observe({ kind: "list", collection: "orders", filters: [{ field: "status", op: "eq", scalar: true }] });
    planner.observe({ kind: "deleteCollection", collection: "orders" });

    expect((await planner.snapshot()).shapes).toEqual([]);
    expect(() =>
      planner.observe({ kind: "list", collection: "orders", engine: 7 } as never),
    ).toThrow(/Engine id/);
    await planner.close();
  });
});

describe("GET /v1/adaptation", () => {
  let running: RunningServer | undefined;

  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("rejects a missing key before adaptation runs, then serves the inactive payload", async () => {
    let calls = 0;
    const test = await startTestServer({
      store: new MemoryStore(),
      adaptation: async () => {
        calls += 1;

        return INACTIVE_ADAPTATION;
      },
    });

    running = test.server;

    const missing = await fetch(`${test.server.url}/v1/adaptation`);

    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");
    expect(await missing.json()).toEqual({
      error: { code: "unauthenticated", message: "A valid API key is required." },
    });
    expect(calls).toBe(0);

    const early = await new Promise<number>((resolve) => {
      const request = httpRequest(
        `${test.server.url}/v1/adaptation`,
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
    expect(calls).toBe(0);

    const ok = await fetch(`${test.server.url}/v1/adaptation`, { headers: AUTH });

    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ active: false, shapes: [], indexes: [], representations: [] });
    expect(calls).toBe(1);
    expect(Object.isFrozen(INACTIVE_ADAPTATION)).toBe(true);
  });

  it("serves the provider payload", async () => {
    const payload: AdaptationSnapshot = {
      active: true,
      shapes: [],
      indexes: [{ collection: "orders", field: "status" }],
      representations: [],
    };
    const test = await startTestServer({ store: new MemoryStore(), adaptation: async () => payload });

    running = test.server;

    const response = await fetch(`${test.server.url}/v1/adaptation`, { headers: AUTH });

    expect(await response.json()).toEqual(payload);
  });

  it("rejects other methods, parameters, headers and bodies", async () => {
    let calls = 0;
    const test = await startTestServer({
      store: new MemoryStore(),
      adaptation: async () => {
        calls += 1;

        return INACTIVE_ADAPTATION;
      },
    });

    running = test.server;

    const url = `${test.server.url}/v1/adaptation`;
    const post = await fetch(`${url}?x=1`, { method: "POST", headers: AUTH, body: "{}" });

    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    expect((await fetch(url, { method: "DELETE", headers: AUTH })).status).toBe(405);

    for (const request of [
      fetch(`${url}?x=1`, { headers: AUTH }),
      fetch(url, { headers: { ...AUTH, "if-match": '"1"' } }),
      fetch(url, { headers: { ...AUTH, "if-none-match": "*" } }),
      fetch(url, { headers: { ...AUTH, "idempotency-key": "k" } }),
    ]) {
      const response = await request;

      expect(response.status).toBe(400);
    }

    const withBody = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        url,
        { method: "GET", headers: { ...AUTH, "content-type": "application/json", "content-length": "2" } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );

      request.on("error", reject);
      request.end("{}");
    });

    expect(withBody).toBe(400);
    expect(calls).toBe(0);
  });

  it("refuses a provider that is not a function", async () => {
    await expect(listen({ apiKeys: [TEST_API_KEY], adaptation: "no" as never })).rejects.toThrow(/adaptation must be a function/);
  });
});
