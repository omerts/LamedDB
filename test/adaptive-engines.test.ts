import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { escapeIdentifier, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AdaptivePlanner,
  Catalog,
  CollectionService,
  DuckDbProjection,
  EngineRegistry,
  MemoryStore,
  openProductBackend,
  PostgresStore,
  Router,
  duckdbReadDescriptor,
  postgresStoreDescriptor,
  startLocalPostgres,
  type ReadRepresentation,
  type ResolvedRoute,
} from "../src/index.js";
import { startTestServer, TEST_API_KEY } from "./helpers.js";

const DAY = "2026-11-19T00:00:00.000Z";
const LATER = "2026-11-19T08:00:00.000Z";
const BEFORE = "2026-11-18T08:00:00.000Z";
const FIELDS = { status: "string", totalCents: "integer", createdAt: "timestamp" } as const;

describe("adaptive postgres and duckdb", () => {
  let dataDir = "";
  let connectionString = "";
  let closeLocal: (() => Promise<void>) | undefined;
  let pool: Pool | undefined;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "lamed-adaptive-"));
    const local = await startLocalPostgres(join(dataDir, "pg"));

    connectionString = local.connectionString;
    closeLocal = () => local.close();
    pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
    pool.on("error", () => {
      // The next query reports a dropped idle client.
    });
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
    await closeLocal?.();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("rejects planner options and usage events it does not understand", () => {
    const registry = new EngineRegistry();
    const store = new MemoryStore();

    registry.register("memory", store, postgresStoreDescriptor());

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
      async getCollection() {
        return null;
      },
    };

    expect(() => new AdaptivePlanner({ extra: true } as never)).toThrow(/Unknown planner option/);
    expect(() =>
      new AdaptivePlanner({
        registry,
        catalog: new Catalog(registry, "memory"),
        authority: authority as unknown as PostgresStore,
        projections: {
          async build() {
            return { representation: { engine: "duckdb", collection: "orders", fields: ["status"], schemaVersion: 1, sourceGeneration: 1 } };
          },
          async restore() {},
          async retire() {},
        },
        windowMs: 0,
      }),
    ).toThrow(/windowMs/);

    const planner = new AdaptivePlanner({
      registry,
      catalog: new Catalog(registry, "memory"),
      authority: authority as unknown as PostgresStore,
      projections: {
        async build() {
          throw new Error("build was called");
        },
        async restore() {},
        async retire() {},
      },
      now: () => 0,
      windowMs: 1,
      minShapeCount: 1,
      cooldownMs: 1,
      fallbackLimit: 1,
    });

    expect(() => planner.observe({ kind: "list", collection: "orders", surprise: true } as never)).toThrow(
      /Unknown usage field/,
    );
    expect(() => new CollectionService(store, { observe: "no" } as never)).toThrow(/observe must be a function/);
  });

  it("adds an equality index from repeated list filters and leaves the HTTP result unchanged", async () => {
    const fixture = await openFixture(pool!, connectionString);
    const memory = await startTestServer();

    try {
      await seed(fixture.db);
      await seed(memory.db);
      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(false);

      await fixture.sustain(() => fixture.db.collection("orders").list({ filter: { status: "paid" } }));

      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(true);
      expect(fixture.representations()).toEqual([]);
      expect(fixture.routes.at(-1)?.engineId).toBe("postgres");
      expect(await fixture.db.collection("orders").list({ filter: { status: "paid" } })).toEqual(
        await memory.db.collection("orders").list({ filter: { status: "paid" } }),
      );
      expect(fixture.lastRoute()).toBe("postgres");
      await expect(fixture.db.collection("orders").get("ord_open")).resolves.toMatchObject({
        data: { status: "open" },
      });
      expect(fixture.lastRoute()).toBe("postgres");
    } finally {
      await fixture.close();
      await memory.server.close();
    }
  }, 30_000);

  it("does not add an index or a route from writes alone", async () => {
    const fixture = await openFixture(pool!, connectionString);

    try {
      await fixture.db.admin.createCollection("orders", { fields: FIELDS });
      await fixture.sustain(() => fixture.db.collection("orders").put(`ord_${randomBytes(4).toString("hex")}`, row("open", 1, DAY)));

      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(false);
      expect(fixture.representations()).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("routes a repeated range aggregate to DuckDB, reconciles later writes, and keeps the HTTP body", async () => {
    const fixture = await openFixture(pool!, connectionString);
    const memory = await startTestServer();

    try {
      await seed(fixture.db);
      await seed(memory.db);

      const before = await fixture.db.collection("orders").aggregate(rangeAggregate());

      expect(before).toEqual(await memory.db.collection("orders").aggregate(rangeAggregate()));
      expect(fixture.lastRoute()).toBe("postgres");

      await fixture.sustain(() => fixture.db.collection("orders").aggregate(rangeAggregate()));

      expect(fixture.representations().map((representation) => [...representation.fields].sort())).toEqual([
        ["createdAt", "totalCents"],
      ]);
      expect(await fixture.db.collection("orders").aggregate(rangeAggregate())).toEqual(
        await memory.db.collection("orders").aggregate(rangeAggregate()),
      );
      expect(fixture.lastRoute()).toBe("duckdb");

      await fixture.db.collection("orders").put("ord_new", row("paid", 3, LATER));
      await memory.db.collection("orders").put("ord_new", row("paid", 3, LATER));
      expect(await fixture.db.collection("orders").aggregate(rangeAggregate())).toEqual(
        await memory.db.collection("orders").aggregate(rangeAggregate()),
      );
      expect(fixture.lastRoute()).toBe("duckdb");

      await fixture.db.collection("orders").delete("ord_paid");
      await memory.db.collection("orders").delete("ord_paid");
      expect(await fixture.db.collection("orders").aggregate(rangeAggregate())).toEqual(
        await memory.db.collection("orders").aggregate(rangeAggregate()),
      );
      expect(fixture.lastRoute()).toBe("duckdb");
      expect(await fixture.db.collection("orders").list()).toEqual(await memory.db.collection("orders").list());
      expect(fixture.lastRoute()).toBe("postgres");
      await expect(fixture.db.collection("orders").get("ord_open")).resolves.toMatchObject({ id: "ord_open" });
      expect(fixture.lastRoute()).toBe("postgres");

      const missing = await fetch(`${fixture.url}/v1/collections/orders/records/ord_open`);

      expect(missing.status).toBe(401);
      expect(fixture.representations()).toHaveLength(1);
    } finally {
      await fixture.close();
      await memory.server.close();
    }
  }, 30_000);

  it("prefers an index over a second engine until the cooldown passes", async () => {
    const fixture = await openFixture(pool!, connectionString);

    try {
      await seed(fixture.db);
      await fixture.sustain(async () => {
        await fixture.db.collection("orders").list({ filter: { status: "paid" } });
        await fixture.db.collection("orders").aggregate(rangeAggregate());
      });

      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(true);
      expect(fixture.representations()).toEqual([]);

      await fixture.keepAlive(() => fixture.db.collection("orders").aggregate(rangeAggregate()));

      expect(fixture.representations()).toHaveLength(1);
      await fixture.db.collection("orders").aggregate(rangeAggregate());
      expect(fixture.lastRoute()).toBe("duckdb");
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("narrows a representation to the fields that are still queried and retires it when the scan stops", async () => {
    const fixture = await openFixture(pool!, connectionString);

    try {
      await seed(fixture.db);
      await fixture.sustain(() =>
        fixture.db.collection("orders").aggregate({
          where: { status: "paid", createdAt: { gte: DAY } },
          aggregates: { revenue: { op: "sum", field: "totalCents" }, n: { op: "count" } },
        }),
      );

      expect([...(fixture.representations()[0]?.fields ?? [])].sort()).toEqual(["createdAt", "status", "totalCents"]);

      await fixture.keepAlive(() => fixture.db.collection("orders").aggregate(rangeAggregate()));

      expect([...(fixture.representations()[0]?.fields ?? [])].sort()).toEqual(["createdAt", "totalCents"]);
      expect(fixture.lastRoute()).toBe("duckdb");

      await fixture.db.collection("orders").aggregate({
        where: { status: "paid", createdAt: { gte: DAY } },
        aggregates: { revenue: { op: "sum", field: "totalCents" } },
      });
      expect(fixture.lastRoute()).toBe("postgres");

      await fixture.quiet();

      expect(fixture.representations()).toEqual([]);
      expect((await fixture.db.collection("orders").aggregate(rangeAggregate())).groups).toEqual([
        expect.objectContaining({ revenue: "17" }),
      ]);
      expect(fixture.lastRoute()).toBe("postgres");
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("falls back to PostgreSQL when the projection cannot be read and then retires the route", async () => {
    const fixture = await openFixture(pool!, connectionString, { fallbackLimit: 3 });

    try {
      await seed(fixture.db);
      await fixture.sustain(() => fixture.db.collection("orders").aggregate(rangeAggregate()));
      await fixture.db.collection("orders").aggregate(rangeAggregate());
      expect(fixture.lastRoute()).toBe("duckdb");

      await rm(join(fixture.projectionDir, "orders", "1", "records.parquet"));

      const first = await fixture.db.collection("orders").aggregate(rangeAggregate());

      expect(first.groups).toEqual([expect.objectContaining({ revenue: "17" })]);
      await fixture.planner.idle();
      expect((await fixture.db.collection("orders").aggregate(rangeAggregate())).groups[0]).toMatchObject({
        revenue: "17",
      });
      expect(fixture.lastRoute()).toBe("duckdb");
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("uses PostgreSQL when the change tail no longer covers the manifest", async () => {
    const fixture = await openFixture(pool!, connectionString, { maxChangeLogEntries: 2 });

    try {
      await fixture.db.admin.createCollection("orders", { fields: FIELDS });
      await fixture.db.collection("orders").put("ord_paid", row("paid", 10, LATER));
      await fixture.sustain(() => fixture.db.collection("orders").aggregate(rangeAggregate()));
      await fixture.db.collection("orders").aggregate(rangeAggregate());
      expect(fixture.lastRoute()).toBe("duckdb");

      await fixture.db.collection("orders").put("ord_2", row("paid", 1, LATER));
      await fixture.db.collection("orders").put("ord_3", row("paid", 1, LATER));
      await fixture.db.collection("orders").put("ord_4", row("paid", 1, LATER));
      await fixture.planner.idle();

      const result = await fixture.db.collection("orders").aggregate(rangeAggregate());

      expect(result.groups[0]).toMatchObject({ revenue: "13" });
      expect(fixture.lastRoute()).toBe("duckdb");
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("drops an automatic index and a route when the collection is deleted", async () => {
    const fixture = await openFixture(pool!, connectionString);

    try {
      await seed(fixture.db);
      await fixture.sustain(() => fixture.db.collection("orders").list({ filter: { status: "paid" } }));
      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(true);

      await fixture.db.admin.deleteCollection("orders");
      await fixture.planner.idle();

      expect(await fixture.authority.hasAdaptiveIndex("orders", "status")).toBe(false);
      expect(fixture.representations()).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it("rejects null projection options and builds when the path contains an apostrophe", async () => {
    const schema = `a${randomBytes(4).toString("hex")}`;
    const store = new PostgresStore({ connectionString, schema, pool: pool!, maxConnections: 1 });
    const quoted = join(dataDir, "o'brien");

    await store.migrate();

    try {
      await expect(DuckDbProjection.open(quoted, store, null as never)).rejects.toMatchObject({
        code: "invalid_argument",
      });

      const projections = await DuckDbProjection.open(quoted, store, { engineId: "duckdb" });

      try {
        await store.createCollection("notes", { status: "string" });
        const collection = await store.getCollection("notes");

        if (collection === null) {
          throw new Error("missing collection");
        }

        await store.putRecord({
          collection: "notes",
          id: "n1",
          data: { status: "open" },
          createOnly: false,
          collectionRevision: collection.revision,
        });
        const built = await projections.build("notes", ["status"]);

        expect(built.representation.fields).toEqual(["status"]);
        expect(built.representation.appliedPosition).toBe("1");
      } finally {
        await projections.close();
      }
    } finally {
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("refuses a second process and other local users for the same data directory", async () => {
    await expect(startLocalPostgres(join(dataDir, "pg"))).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringMatching(/Another process is using this local database directory/),
    });

    const info = await stat(join(dataDir, "pg", "sock", ".s.PGSQL.5432"));

    expect(info.mode & 0o077).toBe(0);
    expect(connectionString.startsWith("postgres://127.0.0.1:")).toBe(false);
  });

  it("keeps a record across a restart of the local database without a connection URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lamed-restart-"));

    try {
      const first = await openProduct(dir);

      await first.db.admin.createCollection("orders", { fields: { status: "string" } });
      await first.db.collection("orders").put("ord_1", { status: "paid" });
      await first.close();

      const second = await openProduct(dir);

      try {
        await expect(second.db.collection("orders").get("ord_1")).resolves.toMatchObject({
          id: "ord_1",
          version: 1,
          data: { status: "paid" },
        });
      } finally {
        await second.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

function row(status: string, totalCents: number, createdAt: string): {
  status: string;
  totalCents: number;
  createdAt: string;
} {
  return { status, totalCents, createdAt };
}

function rangeAggregate(): {
  where: { createdAt: { gte: string } };
  aggregates: { revenue: { op: "sum"; field: "totalCents" }; n: { op: "count" } };
} {
  return {
    where: { createdAt: { gte: DAY } },
    aggregates: { revenue: { op: "sum", field: "totalCents" }, n: { op: "count" } },
  };
}

async function seed(db: Awaited<ReturnType<typeof startTestServer>>["db"]): Promise<void> {
  await db.admin.createCollection("orders", { fields: FIELDS });
  const orders = db.collection("orders");

  await orders.put("ord_paid", row("paid", 10, LATER));
  await orders.put("ord_open", row("open", 5, BEFORE));
  await orders.put("ord_later", row("paid", 7, LATER));
}

interface FixtureOptions {
  maxChangeLogEntries?: number;
  fallbackLimit?: number;
  maxTailKeys?: number;
}

async function openFixture(pool: Pool, connectionString: string, options: FixtureOptions = {}) {
  const schema = `a${randomBytes(8).toString("hex")}`;
  const projectionDir = await mkdtemp(join(tmpdir(), "lamed-proj-"));
  const store = new PostgresStore({
    connectionString,
    schema,
    pool,
    maxChangeLogEntries: options.maxChangeLogEntries ?? 100,
  });

  await store.migrate();

  const projections = await DuckDbProjection.open(projectionDir, store, {
    engineId: "duckdb",
    maxTailKeys: options.maxTailKeys ?? 1024,
  });
  const registry = new EngineRegistry();
  const descriptor = postgresStoreDescriptor();

  descriptor.resourceProfile = "embedded-postgres";
  registry.register("postgres", store, descriptor);
  registry.register("duckdb", projections, duckdbReadDescriptor());

  const catalog = new Catalog(registry, "postgres");
  let now = 1_000_000;
  const windowMs = 1_000;
  const cooldownMs = 2_000;
  const routes: ResolvedRoute[] = [];
  const planner = new AdaptivePlanner({
    registry,
    catalog,
    authority: store,
    projections,
    now: () => now,
    windowMs,
    minShapeCount: 2,
    cooldownMs,
    fallbackLimit: options.fallbackLimit ?? 3,
  });
  const service = new CollectionService(new Router(registry, catalog), {
    onRoute(route) {
      routes.push(route);
    },
    observe(event) {
      planner.observe(event);
    },
  });
  const running = await startTestServer({ service, apiKeys: [TEST_API_KEY] });

  return {
    db: running.db,
    url: running.server.url,
    authority: store,
    planner,
    projectionDir,
    routes,
    representations(): ReadRepresentation[] {
      return [...catalog.current().representations];
    },
    lastRoute(): string {
      return routes.at(-1)?.engineId ?? "";
    },
    async sustain(run: () => Promise<unknown>) {
      await run();
      await run();
      await planner.idle();
      now += windowMs;
      await run();
      await run();
      await planner.idle();
      now += windowMs;
      await planner.decide();
      await planner.idle();
    },
    async keepAlive(run: () => Promise<unknown>) {
      now += windowMs;
      await run();
      await run();
      await planner.idle();
      now += windowMs;
      await run();
      await run();
      await planner.idle();
      now += windowMs;
      await planner.decide();
      await planner.idle();
    },
    async quiet() {
      now += windowMs * 3;

      await planner.decide();
      await planner.idle();
    },
    async close() {
      await running.server.close();
      await planner.close();
      await projections.close();
      await pool.query(`DROP SCHEMA IF EXISTS ${escapeIdentifier(schema)} CASCADE`);
      await rm(projectionDir, { recursive: true, force: true });
    },
  };
}

async function openProduct(dataDir: string) {
  const backend = await openProductBackend({
    dataDir,
    retention: { idempotencyTtlMs: 60_000, maxIdempotencyKeys: 10 },
    maxChangeLogEntries: 100,
    planner: { windowMs: 60_000, minShapeCount: 3, cooldownMs: 3_600_000, fallbackLimit: 3 },
  });
  const running = await startTestServer({ service: backend.service, apiKeys: [TEST_API_KEY] });

  return {
    db: running.db,
    async close() {
      await running.server.close();
      await backend.close();
    },
  };
}
