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
      expect(await fixture.authority.listAdaptiveIndexes()).toEqual([{ collection: "orders", field: "status" }]);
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
      await fixture.planner.idle();
      expect(await fixture.db.collection("orders").aggregate(rangeAggregate())).toEqual(
        await memory.db.collection("orders").aggregate(rangeAggregate()),
      );
      expect(fixture.lastRoute()).toBe("duckdb");

      await fixture.db.collection("orders").delete("ord_paid");
      await memory.db.collection("orders").delete("ord_paid");
      await fixture.planner.idle();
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

  it("matches id aggregates and a __proto__ total, and lists after the manifest is removed", async () => {
    const fixture = await openFixture(pool!, connectionString);
    const memory = await startTestServer();

    try {
      await seed(fixture.db);
      await seed(memory.db);
      await fixture.sustain(() => fixture.db.collection("orders").aggregate(rangeAggregate()));

      const idAggregate = {
        aggregates: { first: { op: "min" as const, field: "id" }, last: { op: "max" as const, field: "id" } },
      };

      expect(await fixture.db.collection("orders").aggregate(idAggregate)).toEqual(
        await memory.db.collection("orders").aggregate(idAggregate),
      );
      await fixture.db.collection("orders").put("ord_tail", row("paid", 1, LATER));
      await memory.db.collection("orders").put("ord_tail", row("paid", 1, LATER));
      await fixture.planner.idle();
      expect(await fixture.db.collection("orders").aggregate(idAggregate)).toEqual(
        await memory.db.collection("orders").aggregate(idAggregate),
      );

      const proto = await fetch(`${fixture.url}/v1/collections/orders/query`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_API_KEY}`, "content-type": "application/json" },
        body: '{"aggregates":{"__proto__":{"op":"count"}}}',
      });
      const protoBody = (await proto.json()) as { groups: Record<string, unknown>[] };

      expect(proto.status).toBe(200);
      expect(Object.getOwnPropertyDescriptor(protoBody.groups[0], "__proto__")?.value).toBe("4");

      await rm(join(fixture.projectionDir, "current.json"), { force: true });
      const page = await fixture.db.collection("orders").list();

      expect(page.records.map((record) => record.id).sort()).toEqual(
        (await memory.db.collection("orders").list()).records.map((record) => record.id).sort(),
      );
    } finally {
      await fixture.close();
      await memory.server.close();
    }
  }, 30_000);

  it("does not answer from the old projection when the collection is recreated mid-read", async () => {
    const schema = `a${randomBytes(4).toString("hex")}`;
    const projectionDir = await mkdtemp(join(tmpdir(), "lamed-race-"));
    const store = new RacingStore({ connectionString, schema, pool: pool! });

    await store.migrate();
    const projections = await DuckDbProjection.open(projectionDir, store, { engineId: "duckdb" });
    const registry = new EngineRegistry();

    registry.register("postgres", store, postgresStoreDescriptor());
    registry.register("duckdb", projections, duckdbReadDescriptor());

    const catalog = new Catalog(registry, "postgres");
    const service = new CollectionService(new Router(registry, catalog));

    try {
      await service.createCollection("orders", { fields: { status: "string" } });
      await service.putRecord("orders", "a", { status: "paid" });
      const built = await projections.build("orders", ["status"]);

      catalog.publish(catalog.current().generation, { representations: [built.representation] });
      store.arm();

      await expect(service.aggregateRecords("orders", { aggregates: { n: { op: "count" } } })).resolves.toEqual({
        groups: [{ key: {}, n: "0" }],
      });
    } finally {
      await projections.close();
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await rm(projectionDir, { recursive: true, force: true });
    }
  });

  it("retries projection retirement when the first attempt fails", async () => {
    const registry = new EngineRegistry();
    const authority = {
      async ensureAdaptiveIndex() {
        return false;
      },
      async hasAdaptiveIndex() {
        return false;
      },
      async getCollection() {
        return { name: "orders", fields: { status: "string" }, revision: 1 };
      },
      async readSnapshot() {
        throw new Error("snapshot");
      },
    };
    let retired = 0;
    const representation = {
      engine: "duckdb",
      collection: "orders",
      fields: ["status"],
      schemaVersion: 1,
      sourceGeneration: 1,
      appliedPosition: "1",
      manifestVersion: 1,
    };
    const projections = {
      async build() {
        return { representation };
      },
      async restore() {},
      async retire() {
        retired += 1;

        if (retired === 1) {
          throw new Error("disk full");
        }
      },
      async dropSuperseded() {},
    };

    registry.register("postgres", new MemoryStore(), postgresStoreDescriptor());
    registry.register(
      "duckdb",
      { async getCollection() {}, async listRecords() {}, async aggregateRecords() {} } as never,
      duckdbReadDescriptor(),
    );

    const catalog = new Catalog(registry, "postgres");

    catalog.publish(1, { representations: [representation] });

    const planner = new AdaptivePlanner({
      registry,
      catalog,
      authority: authority as unknown as PostgresStore,
      projections,
      now: () => 1_000,
      windowMs: 1,
      minShapeCount: 1,
      cooldownMs: 1,
      fallbackLimit: 3,
    });

    planner.observe({ kind: "deleteCollection", collection: "orders" });
    await planner.idle();
    expect(retired).toBe(1);
    expect(catalog.current().representations).toHaveLength(1);
    await planner.decide();
    expect(retired).toBe(2);
    expect(catalog.current().representations).toEqual([]);
    await planner.close();
  });

  it("reads list metadata and the scan on the derived route", async () => {
    const seen: string[] = [];
    const store = new TracingStore(seen);
    const duck = {
      async getCollection(name: string) {
        seen.push("duckdb getCollection");

        return MemoryStore.prototype.getCollection.call(store, name);
      },
      async listRecords(input: Parameters<MemoryStore["listRecords"]>[0]) {
        seen.push("duckdb listRecords");

        return MemoryStore.prototype.listRecords.call(store, input);
      },
      async aggregateRecords(input: Parameters<MemoryStore["aggregateRecords"]>[0]) {
        seen.push("duckdb aggregateRecords");

        return MemoryStore.prototype.aggregateRecords.call(store, input);
      },
    };
    const registry = new EngineRegistry();

    registry.register("postgres", store, postgresStoreDescriptor());
    registry.register("duckdb", duck, duckdbReadDescriptor());

    const catalog = new Catalog(registry, "postgres");

    await store.createCollection("orders", { status: "string" });

    const created = await MemoryStore.prototype.getCollection.call(store, "orders");

    if (created === null) {
      throw new Error("missing collection");
    }

    await store.putRecord({
      collection: "orders",
      id: "a",
      data: { status: "paid" },
      createOnly: false,
      collectionRevision: created.revision,
    });

    catalog.publish(catalog.current().generation, {
      representations: [
        {
          engine: "duckdb",
          collection: "orders",
          fields: ["status"],
          schemaVersion: created.revision,
          sourceGeneration: 1,
          appliedPosition: "1",
          manifestVersion: 1,
        },
      ],
    });

    const router = new Router(registry, catalog);
    let readResolutions = 0;
    let switched = 0;
    const resolveRead = router.resolveRead.bind(router);
    const selectRead = router.selectRead.bind(router);

    router.resolveRead = (request) => {
      readResolutions += 1;

      return resolveRead(request);
    };
    router.selectRead = (pinned, request) => {
      switched += 1;

      return selectRead(pinned, request);
    };

    const service = new CollectionService(router);
    const page = await service.listRecords("orders");

    expect(page.records.map((record) => record.id)).toEqual(["a"]);
    expect(seen).toEqual(["duckdb getCollection", "duckdb listRecords"]);
    expect(readResolutions).toBe(1);
    expect(switched).toBe(0);
  });

  it("queues a short read behind a long local query", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lamed-queue-"));
    const local = await startLocalPostgres(dir);

    try {
      const store = new PostgresStore({ connectionString: local.connectionString, schema: "app", maxConnections: 1 });

      await store.migrate();
      await store.createCollection("orders", { status: "string" });

      const held = (
        store as unknown as {
          withTransaction(run: (client: { query: (text: string) => Promise<unknown> }) => Promise<void>): Promise<void>;
        }
      ).withTransaction(async (client) => {
        await client.query("SELECT 1");
        await new Promise((resolve) => setTimeout(resolve, 6_000));
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();

      await expect(store.getCollection("orders")).resolves.toMatchObject({ name: "orders" });
      expect(Date.now() - started).toBeGreaterThan(4_000);
      await held;
    } finally {
      await local.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("holds the parquet file for the whole aggregate scan", async () => {
    const schema = `a${randomBytes(4).toString("hex")}`;
    const projectionDir = await mkdtemp(join(tmpdir(), "lamed-hold-"));
    const store = new PostgresStore({ connectionString, schema, pool: pool! });

    await store.migrate();

    const projections = await DuckDbProjection.open(projectionDir, store, { engineId: "duckdb" });

    try {
      await store.createCollection("orders", { status: "string" });

      const created = await store.getCollection("orders");

      if (created === null) {
        throw new Error("missing collection");
      }

      await store.putRecord({
        collection: "orders",
        id: "a",
        data: { status: "paid" },
        createOnly: false,
        collectionRevision: created.revision,
      });
      await projections.build("orders", ["status"]);

      const internal = projections as unknown as {
        readers: Map<string, number>;
        readAggregate: (...args: unknown[]) => Promise<unknown>;
        aggregateRecords: DuckDbProjection["aggregateRecords"];
      };
      const original = internal.readAggregate.bind(projections);
      let heldDuringScan = false;

      internal.readAggregate = async (...args: unknown[]) => {
        heldDuringScan = internal.readers.size > 0;

        return original(...args);
      };

      await internal.aggregateRecords({
        collection: "orders",
        collectionRevision: created.revision,
        filters: [],
        aggregates: [{ name: "n", op: "count" }],
      });
      expect(heldDuringScan).toBe(true);
      expect(internal.readers.size).toBe(0);
    } finally {
      await projections.close();
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await rm(projectionDir, { recursive: true, force: true });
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

class TracingStore extends MemoryStore {
  constructor(private readonly seen: string[]) {
    super();
  }

  override async getCollection(name: string) {
    this.seen.push("postgres getCollection");

    return super.getCollection(name);
  }

  override async listRecords(input: Parameters<MemoryStore["listRecords"]>[0]) {
    this.seen.push("postgres listRecords");

    return super.listRecords(input);
  }

  override async aggregateRecords(input: Parameters<MemoryStore["aggregateRecords"]>[0]) {
    this.seen.push("postgres aggregateRecords");

    return super.aggregateRecords(input);
  }
}

class RacingStore extends PostgresStore {
  private armed = false;

  private reads = 0;

  arm(): void {
    this.armed = true;
    this.reads = 0;
  }

  override async getCollection(name: string) {
    const found = await super.getCollection(name);

    if (!this.armed || name !== "orders") {
      return found;
    }

    this.reads += 1;

    if (this.reads === 2 && found !== null) {
      await super.deleteCollection(name);
      await super.createCollection(name, { status: "string" });

      return super.getCollection(name);
    }

    return found;
  }
}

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
