import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { escapeIdentifier, Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import {
  ENGINE_OPERATIONS,
  LamedError,
  PostgresStore,
  postgresStoreDescriptor,
  type PostgresStoreOptions,
  type StoredChange,
} from "../src/index.js";
import { databaseUrlFromEnv } from "../src/validate.js";
import type { StoreContractOptions } from "./store-contract.js";
import { runStoreContract } from "./store-contract.js";

const SECRET = "super-secret-db-pass";
const UNREACHABLE = `postgres://lamed:${SECRET}@127.0.0.1:1/lameddb`;
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const testDatabaseUrl = configuredDatabaseUrl(process.env.LAMEDDB_TEST_DATABASE_URL);

describe("PostgresStore options and startup", () => {
  it("describes a durable write authority for every current operation", () => {
    const descriptor = postgresStoreDescriptor();

    expect(descriptor).toMatchObject({
      kind: "postgres",
      roles: ["write-authority"],
      recovery: "durable",
      ordering: true,
      exactness: "exact",
      snapshot: "per-call",
    });
    expect(descriptor.operations).toEqual([...ENGINE_OPERATIONS]);
  });

  it("rejects a missing URL, a bad schema, a bad clock, and unknown options", () => {
    expect(() => new PostgresStore({} as PostgresStoreOptions)).toThrow(
      expect.objectContaining({ message: "Database URL must be a non-empty string." }),
    );
    expect(() => new PostgresStore({ connectionString: "   " })).toThrow(/non-empty string/);
    expect(() => new PostgresStore({ connectionString: UNREACHABLE, schema: "Bad-Name" })).toThrow(/Schema name/);
    expect(
      () => new PostgresStore({ connectionString: UNREACHABLE, now: "no" as unknown as () => number }),
    ).toThrow(/Clock must be a function/);
    expect(
      () => new PostgresStore({ connectionString: UNREACHABLE, extra: true } as PostgresStoreOptions),
    ).toThrow(/Unknown store option "extra"/);

    const hidden: PostgresStoreOptions = { connectionString: UNREACHABLE };

    Object.defineProperty(hidden, "lane", { value: true, enumerable: false });
    expect(() => new PostgresStore(hidden)).toThrow(/Unknown store option "lane"/);
    expect(
      () =>
        new PostgresStore({
          connectionString: UNREACHABLE,
          [Symbol("lane")]: true,
        } as unknown as PostgresStoreOptions),
    ).toThrow(/Unknown store option/);
  });

  it("reads LAMEDDB_DATABASE_URL without copying it into an error", () => {
    expect(databaseUrlFromEnv({})).toBeUndefined();
    expect(databaseUrlFromEnv({ LAMEDDB_DATABASE_URL: `  ${UNREACHABLE}  ` })).toBe(UNREACHABLE);
    expect(() => databaseUrlFromEnv(null as unknown as { LAMEDDB_DATABASE_URL?: string })).toThrow(
      /Environment must be an object/,
    );

    for (const env of [
      { LAMEDDB_DATABASE_URL: "" },
      { LAMEDDB_DATABASE_URL: "   " },
      { LAMEDDB_DATABASE_URL: 12 as unknown as string },
    ]) {
      const error = errorFrom(() => databaseUrlFromEnv(env));

      expect(error).toBeInstanceOf(LamedError);
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain(UNREACHABLE);
    }
  });

  it("does not include the database URL when migrate cannot connect", async () => {
    const store = new PostgresStore({ connectionString: UNREACHABLE });

    try {
      const error = await rejected(store.migrate());
      const text = errorText(error);

      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(UNREACHABLE);
    } finally {
      await store.close();
    }
  }, 20_000);

  it("exits when the database URL is unreachable and does not reveal it", async () => {
    const result = await runCli({
      ...process.env,
      LAMEDDB_API_KEYS: "dev-key",
      LAMEDDB_DATABASE_URL: UNREACHABLE,
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Could not open the database");
    expect(result.stderr).toContain("LAMEDDB_DATABASE_URL");
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).not.toContain(UNREACHABLE);
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain(UNREACHABLE);
    expect(result.stdout).not.toContain("LamedDB listening");
  }, 20_000);

  it("exits when the database URL is blank and does not listen", async () => {
    const result = await runCli({
      ...process.env,
      LAMEDDB_API_KEYS: "dev-key",
      LAMEDDB_DATABASE_URL: "   ",
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("LAMEDDB_DATABASE_URL is set but empty");
    expect(result.stdout).not.toContain("LamedDB listening");
  }, 20_000);
});

if (testDatabaseUrl === undefined) {
  console.info("Skipping PostgreSQL store contract: LAMEDDB_TEST_DATABASE_URL is not set.");

  describe("PostgresStore contract", () => {
    it.skip("runs against PostgreSQL when LAMEDDB_TEST_DATABASE_URL is set", () => {});
  });
} else {
  const databaseUrl = testDatabaseUrl;
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 8,
    connectionTimeoutMillis: 10_000,
  });
  const schemas: string[] = [];

  pool.on("error", () => {
    // The next query reports a dropped idle client.
  });

  afterAll(async () => {
    for (const schema of schemas) {
      await pool.query(`DROP SCHEMA IF EXISTS ${escapeIdentifier(schema)} CASCADE`);
    }

    await pool.end();
  });

  runStoreContract("PostgresStore", async (options) => {
    const schema = `c_${randomBytes(8).toString("hex")}`;

    schemas.push(schema);

    const store = new PostgresStore(contractStoreOptions(databaseUrl, schema, pool, options));

    await store.migrate();

    return store;
  });

  describe("PostgresStore durability and change log", () => {
    it("creates an idempotent index for idempotency retention order", async () => {
      const schema = `i_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const store = new PostgresStore(contractStoreOptions(databaseUrl, schema, pool, undefined));

      try {
        await store.migrate();
        await store.migrate();

        const indexes = await pool.query<{ indexdef: string }>(
          `SELECT indexdef
           FROM pg_indexes
           WHERE schemaname = $1
             AND tablename = 'idempotency'
             AND indexname = 'idempotency_stored_at_seq'`,
          [schema],
        );

        expect(indexes.rows).toHaveLength(1);
        expect(indexes.rows[0]?.indexdef).toContain("(collection, stored_at, seq)");

        await pool.query(
          `UPDATE pg_index
           SET indisvalid = false
           WHERE indexrelid = (
             SELECT index_rel.oid
             FROM pg_class AS index_rel
             JOIN pg_namespace AS namespace ON namespace.oid = index_rel.relnamespace
             WHERE namespace.nspname = $1
               AND index_rel.relname = 'idempotency_stored_at_seq'
           )`,
          [schema],
        );
        await store.migrate();

        const rebuilt = await pool.query<{ valid: boolean; indexdef: string }>(
          `SELECT index_entry.indisvalid AS valid, pg_get_indexdef(index_entry.indexrelid) AS indexdef
           FROM pg_class AS index_rel
           JOIN pg_namespace AS namespace ON namespace.oid = index_rel.relnamespace
           JOIN pg_index AS index_entry ON index_entry.indexrelid = index_rel.oid
           WHERE namespace.nspname = $1
             AND index_rel.relname = 'idempotency_stored_at_seq'`,
          [schema],
        );

        expect(rebuilt.rows).toHaveLength(1);
        expect(rebuilt.rows[0]?.valid).toBe(true);
        expect(rebuilt.rows[0]?.indexdef).toContain("(collection, stored_at, seq)");
      } finally {
        await store.close();
      }
    });

    it("keeps records after the store is closed and migrate runs twice", async () => {
      const schema = `d_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const firstPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 10_000 });
      const first = new PostgresStore({ connectionString: databaseUrl, schema, pool: firstPool });

      try {
        await first.migrate();
        await first.createCollection("orders", { status: "string" }, { state: "status" });

        const created = await first.getCollection("orders");

        if (created === null) {
          throw new Error("expected the collection to be stored");
        }

        const written = await first.putRecord({
          collection: "orders",
          id: "a",
          data: { status: "open" },
          createOnly: false,
          collectionRevision: created.revision,
        });

        await first.migrate();
        expect(await first.getRecord("orders", "a")).toEqual(written.record);
        expect((await first.getCollection("orders"))?.revision).toBe(created.revision);
        await first.close();
      } finally {
        await firstPool.end();
      }

      const secondPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 10_000 });
      const second = new PostgresStore({ connectionString: databaseUrl, schema, pool: secondPool });

      try {
        await second.migrate();
        expect(await second.getRecord("orders", "a")).toEqual({
          id: "a",
          version: 1,
          data: { status: "open" },
        });
        expect((await second.getCollection("orders"))?.aliases).toEqual({ state: "status" });
      } finally {
        await secondPool.end();
      }
    });

    it("keeps field, alias, and document key order on a new schema", async () => {
      const schema = `j_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const store = new PostgresStore(contractStoreOptions(databaseUrl, schema, pool, undefined));

      try {
        await store.migrate();
        await store.migrate();

        const types = await jsonColumnTypes(schema);

        expect(types).toHaveLength(4);
        expect(types.every((typeName) => typeName === "json")).toBe(true);

        await store.createCollection(
          "orders",
          { status: "string", totalCents: "integer", createdAt: "timestamp" },
          { amount: "totalCents", state: "status" },
        );

        const loaded = await store.getCollection("orders");

        if (loaded === null || loaded.aliases === undefined) {
          throw new Error("expected the collection and its aliases to be stored");
        }

        expect(Object.keys(loaded.fields)).toEqual(["status", "totalCents", "createdAt"]);
        expect(Object.keys(loaded.aliases)).toEqual(["amount", "state"]);

        const document = { status: "open", totalCents: 10, createdAt: "2026-11-01T00:00:00.000Z" };
        const written = await store.putRecord({
          collection: "orders",
          id: "a",
          data: document,
          createOnly: false,
          collectionRevision: loaded.revision,
          idempotency: { key: "once", fingerprint: "once" },
        });

        expect(Object.keys(written.record.data)).toEqual(["status", "totalCents", "createdAt"]);
        expect(Object.keys((await store.getRecord("orders", "a"))?.data ?? {})).toEqual([
          "status",
          "totalCents",
          "createdAt",
        ]);

        const replayed = await store.putRecord({
          collection: "orders",
          id: "a",
          data: { createdAt: document.createdAt, totalCents: document.totalCents, status: document.status },
          createOnly: false,
          collectionRevision: loaded.revision,
          idempotency: { key: "once", fingerprint: "once" },
        });

        expect(Object.keys(replayed.record.data)).toEqual(["status", "totalCents", "createdAt"]);
        expect(replayed).toEqual(written);
      } finally {
        await store.close();
      }
    });

    it("leaves an existing jsonb schema in place and still reads and writes it", async () => {
      const schema = `o_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const store = new PostgresStore(contractStoreOptions(databaseUrl, schema, pool, undefined));
      const qualified = escapeIdentifier(schema);

      try {
        await store.migrate();
        await pool.query(`ALTER TABLE ${qualified}.collections ALTER COLUMN fields TYPE jsonb USING fields::jsonb`);
        await pool.query(`ALTER TABLE ${qualified}.collections ALTER COLUMN aliases TYPE jsonb USING aliases::jsonb`);
        await pool.query(`ALTER TABLE ${qualified}.records ALTER COLUMN data TYPE jsonb USING data::jsonb`);
        await pool.query(
          `ALTER TABLE ${qualified}.idempotency ALTER COLUMN record_data TYPE jsonb USING record_data::jsonb`,
        );
        await store.migrate();

        const types = await jsonColumnTypes(schema);

        expect(types).toHaveLength(4);
        expect(types.every((typeName) => typeName === "jsonb")).toBe(true);

        await store.createCollection("orders", { status: "string" }, { state: "status" });

        const loaded = await store.getCollection("orders");

        if (loaded === null) {
          throw new Error("expected the collection to be stored");
        }

        const written = await store.putRecord({
          collection: "orders",
          id: "a",
          data: { status: "open", note: "kept" },
          createOnly: false,
          collectionRevision: loaded.revision,
          idempotency: { key: "once", fingerprint: "once" },
        });
        const replayed = await store.putRecord({
          collection: "orders",
          id: "a",
          data: { note: "kept", status: "open" },
          createOnly: false,
          collectionRevision: loaded.revision,
          idempotency: { key: "once", fingerprint: "once" },
        });

        expect(replayed).toEqual(written);
        expect(await store.getRecord("orders", "a")).toEqual(written.record);
        expect(await store.listRecords({
          collection: "orders",
          collectionRevision: loaded.revision,
          filters: [{ field: "status", op: "eq", value: "open" }],
          sort: { field: "id", direction: "asc" },
          limit: 10,
        })).toEqual({ records: [written.record], hasMore: false });
      } finally {
        await store.close();
      }
    });

    it("replays an idempotency key after the store is closed and reopened, and does not write again", async () => {
      const schema = `k_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const key = { key: "ord-paid", fingerprint: "paid-once" };
      const document = { status: "paid", note: "once" };
      const firstPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 10_000 });
      const first = new PostgresStore({ connectionString: databaseUrl, schema, pool: firstPool });
      let written: Awaited<ReturnType<PostgresStore["putRecord"]>> | undefined;

      try {
        await first.migrate();
        await first.createCollection("orders", { status: "string" });

        const created = await first.getCollection("orders");

        if (created === null) {
          throw new Error("expected the collection to be stored");
        }

        written = await first.putRecord({
          collection: "orders",
          id: "a",
          data: document,
          createOnly: false,
          collectionRevision: created.revision,
          idempotency: key,
        });
        expect(await committedChanges(first, "orders")).toEqual([
          { position: 1, type: "put", id: "a", version: 1, time: expect.any(Number) },
        ]);
        await first.close();
      } finally {
        await firstPool.end();
      }

      if (written === undefined) {
        throw new Error("expected the first put to be stored");
      }

      const secondPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 10_000 });
      const second = new PostgresStore({ connectionString: databaseUrl, schema, pool: secondPool });

      try {
        await second.migrate();

        const orders = await second.getCollection("orders");

        if (orders === null) {
          throw new Error("expected the collection to survive the restart");
        }

        const replayed = await second.putRecord({
          collection: "orders",
          id: "a",
          data: { note: "once", status: "paid" },
          createOnly: false,
          collectionRevision: orders.revision,
          idempotency: key,
        });

        expect(replayed).toEqual(written);
        expect(await second.getRecord("orders", "a")).toEqual(written.record);
        expect(await committedChanges(second, "orders")).toEqual([
          { position: 1, type: "put", id: "a", version: 1, time: expect.any(Number) },
        ]);

        await expect(
          second.putRecord({
            collection: "orders",
            id: "a",
            data: { status: "open" },
            createOnly: false,
            collectionRevision: orders.revision,
            idempotency: { key: key.key, fingerprint: "other" },
          }),
        ).rejects.toMatchObject({ code: "idempotency_conflict" });
        expect(await second.getRecord("orders", "a")).toEqual(written.record);
        expect((await committedChanges(second, "orders")).map((change) => change.position)).toEqual([1]);
      } finally {
        await secondPool.end();
      }
    });

    it("writes one change per committed put or delete, and none when the transaction rolls back", async () => {
      const clock = { millis: 50 };
      const { store, release } = await openStore({ now: () => clock.millis });

      try {
        await store.createCollection("orders", { status: "string" });

        const orders = await store.getCollection("orders");

        if (orders === null) {
          throw new Error("expected the collection to be stored");
        }

        await store.putRecord({
          collection: "orders",
          id: "a",
          data: { status: "open" },
          createOnly: false,
          collectionRevision: orders.revision,
        });
        clock.millis = 60;
        await store.putRecord({
          collection: "orders",
          id: "a",
          data: { status: "paid" },
          createOnly: false,
          collectionRevision: orders.revision,
          idempotency: { key: "paid", fingerprint: "paid" },
        });
        clock.millis = 70;
        expect(await store.deleteRecord("orders", "a")).toBe(true);
        expect(await committedChanges(store, "orders")).toEqual([
          { position: 1, type: "put", id: "a", version: 1, time: 50 },
          { position: 2, type: "put", id: "a", version: 2, time: 60 },
          { position: 3, type: "delete", id: "a", version: 2, time: 70 },
        ] satisfies StoredChange[]);

        const beforeReplay = await committedChanges(store, "orders");

        await store.putRecord({
          collection: "orders",
          id: "a",
          data: { status: "paid" },
          createOnly: false,
          collectionRevision: orders.revision,
          idempotency: { key: "paid", fingerprint: "paid" },
        });
        await expect(
          store.putRecord({
            collection: "orders",
            id: "b",
            data: { status: "open" },
            createOnly: true,
            collectionRevision: orders.revision,
            ifVersion: 1,
            idempotency: { key: "bad", fingerprint: "bad" },
          }),
        ).rejects.toMatchObject({ code: "invalid_argument" });
        expect(await committedChanges(store, "orders")).toEqual(beforeReplay);
        expect(await store.deleteCollection("orders")).toBe(true);

        await store.createCollection("orders", { status: "string" });

        const recreated = await store.getCollection("orders");

        if (recreated === null) {
          throw new Error("expected the collection to be stored again");
        }

        expect(await committedChanges(store, "orders")).toEqual([]);

        const failing = await openFailingStore();

        try {
          await failing.store.createCollection("orders", { status: "string" });

          const target = await failing.store.getCollection("orders");

          if (target === null) {
            throw new Error("expected the failing store collection");
          }

          await expect(
            failing.store.putRecord({
              collection: "orders",
              id: "a",
              data: { status: "open" },
              createOnly: true,
              collectionRevision: target.revision,
              idempotency: { key: "once", fingerprint: "once" },
            }),
          ).rejects.toThrow("forced failure");
          expect(await failing.store.getRecord("orders", "a")).toBeNull();
          expect(await committedChanges(failing.store, "orders")).toEqual([]);

          failing.store.armed = false;
          const written = await failing.store.putRecord({
            collection: "orders",
            id: "a",
            data: { status: "open" },
            createOnly: true,
            collectionRevision: target.revision,
            idempotency: { key: "once", fingerprint: "once" },
          });

          expect(written.record).toEqual({ id: "a", version: 1, data: { status: "open" } });
          expect(await failing.store.getRecord("orders", "a")).toEqual(written.record);
          expect(await committedChanges(failing.store, "orders")).toEqual([
            { position: 1, type: "put", id: "a", version: 1, time: expect.any(Number) },
          ]);
        } finally {
          await failing.release();
        }
      } finally {
        await release();
      }
    });
  });

  async function jsonColumnTypes(schema: string): Promise<string[]> {
    const types = await pool.query<{ udt_name: string }>(
      `SELECT udt_name
       FROM information_schema.columns
       WHERE table_schema = $1
         AND (
           (table_name = 'collections' AND column_name IN ('fields', 'aliases'))
           OR (table_name = 'records' AND column_name = 'data')
           OR (table_name = 'idempotency' AND column_name = 'record_data')
         )`,
      [schema],
    );

    return types.rows.map((row) => row.udt_name);
  }

  async function openStore(
    options: StoreContractOptions = {},
  ): Promise<{ store: PostgresStore; release: () => Promise<void> }> {
    const schema = `b_${randomBytes(8).toString("hex")}`;

    schemas.push(schema);

    const store = new PostgresStore(contractStoreOptions(databaseUrl, schema, pool, options));

    await store.migrate();

    return { store, release: async () => {} };
  }

  async function openFailingStore(): Promise<{ store: ForcedFailureStore; release: () => Promise<void> }> {
    const schema = `f_${randomBytes(8).toString("hex")}`;

    schemas.push(schema);

    const store = new ForcedFailureStore({
      connectionString: databaseUrl,
      schema,
      pool,
    });

    await store.migrate();

    return { store, release: async () => {} };
  }
}

class ForcedFailureStore extends PostgresStore {
  armed = true;

  protected override async beforeCommit(): Promise<void> {
    if (this.armed) {
      throw new Error("forced failure");
    }
  }
}

function configuredDatabaseUrl(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }

  return value.trim();
}

function errorFrom(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }

    throw error;
  }

  throw new Error("expected a thrown error");
}

async function rejected(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }

  throw new Error("expected a rejected promise");
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}\n${error.message}\n${error.stack ?? ""}`;
  }

  return String(error);
}

function runCli(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [tsx, "src/cli.ts"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return collect(child);
}

async function committedChanges(store: PostgresStore, name: string): Promise<StoredChange[]> {
  const collection = await store.getCollection(name);

  if (collection === null) {
    throw new Error(`expected collection "${name}"`);
  }

  const page = await store.listChanges({
    collection: name,
    collectionRevision: collection.revision,
    limit: 100,
  });

  return page.changes;
}

function contractStoreOptions(
  connectionString: string,
  schema: string,
  pool: Pool,
  options: StoreContractOptions | undefined,
): PostgresStoreOptions {
  const parsed: PostgresStoreOptions = { connectionString, schema, pool };

  if (options !== undefined && options.now !== undefined) {
    parsed.now = options.now;
  }

  if (options !== undefined && options.idempotencyTtlMs !== undefined) {
    parsed.idempotencyTtlMs = options.idempotencyTtlMs;
  }

  if (options !== undefined && options.maxIdempotencyKeys !== undefined) {
    parsed.maxIdempotencyKeys = options.maxIdempotencyKeys;
  }

  if (options !== undefined && options.maxChangeLogEntries !== undefined) {
    parsed.maxChangeLogEntries = options.maxChangeLogEntries;
  }

  return parsed;
}

function collect(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
  });

  return once(child, "exit").then(([code]) => ({
    code: code as number | null,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  }));
}
