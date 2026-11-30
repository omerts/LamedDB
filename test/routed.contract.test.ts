import { randomBytes } from "node:crypto";

import { escapeIdentifier, Pool } from "pg";
import { afterAll, describe, it } from "vitest";

import {
  MemoryStore,
  PostgresStore,
  memoryStoreDescriptor,
  postgresStoreDescriptor,
  type PostgresStoreOptions,
} from "../src/index.js";
import { POSTGRES_ROUTED_CONTRACT_SKIP, conformancePlan } from "./test-engine.js";
import { routedStoreFor } from "./routed-store.js";
import { runStoreContract, type StoreContractOptions } from "./store-contract.js";

const plan = conformancePlan(process.env);

process.stdout.write(`Routed store contract engine: ${plan.engine}.\n`);

runStoreContract("MemoryStore through the router", (options) =>
  routedStoreFor(new MemoryStore(options), memoryStoreDescriptor(), "memory"),
);

const testDatabaseUrl = plan.engine === "postgres" ? plan.databaseUrl : undefined;

if (testDatabaseUrl === undefined) {
  const reason =
    plan.databaseUrl === undefined
      ? POSTGRES_ROUTED_CONTRACT_SKIP
      : "Skipping routed PostgreSQL store contract: LAMEDDB_TEST_ENGINE is not postgres.";

  process.stdout.write(`${reason}\n`);

  describe("PostgresStore through the router", () => {
    it.skip("runs against PostgreSQL when LAMEDDB_TEST_DATABASE_URL is set", () => {});
  });
} else {
  const databaseUrl = testDatabaseUrl;
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 8,
    connectionTimeoutMillis: 10_000,
    application_name: "lameddb-test",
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

  runStoreContract("PostgresStore through the router", async (options) => {
    const schema = `r_${randomBytes(8).toString("hex")}`;

    schemas.push(schema);

    const store = new PostgresStore(postgresOptions(databaseUrl, schema, pool, options));

    await store.migrate();

    return routedStoreFor(store, postgresStoreDescriptor(), "postgres");
  });
}

function postgresOptions(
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
