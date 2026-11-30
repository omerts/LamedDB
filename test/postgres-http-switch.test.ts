import { randomBytes } from "node:crypto";

import { DatabaseError, escapeIdentifier, Pool } from "pg";
import { describe, expect, it } from "vitest";

import { MemoryStore } from "../src/index.js";
import { startTestServer } from "./helpers.js";
import { conformancePlan } from "./test-engine.js";

const plan = conformancePlan(process.env);
const postgresUrl = plan.engine === "postgres" ? plan.databaseUrl : undefined;

describe("HTTP test server store", () => {
  it("keeps a store the caller passed", async () => {
    const memory = new MemoryStore();
    const started = await startTestServer({ store: memory });

    try {
      await started.db.admin.createCollection("orders", { fields: { status: "string" } });
      const written = await started.db.collection("orders").put("a", { status: "open" });

      expect(await memory.getRecord("orders", "a")).toEqual(written);
    } finally {
      await started.server.close();
    }
  });

  if (postgresUrl === undefined) {
    const reason =
      plan.engine === "postgres"
        ? "Skipping PostgreSQL HTTP switch: LAMEDDB_TEST_DATABASE_URL is not set."
        : "Skipping PostgreSQL HTTP switch: LAMEDDB_TEST_ENGINE is not postgres.";

    process.stdout.write(`${reason}\n`);

    it.skip("runs the default test server on PostgreSQL when the engine is postgres and LAMEDDB_TEST_DATABASE_URL is set", () => {});
  } else {
    const url = postgresUrl;

    it("writes the default test server to PostgreSQL and drops that schema on close", async () => {
      const id = `rec_${randomBytes(8).toString("hex")}`;
      const pool = new Pool({
        connectionString: url,
        max: 2,
        connectionTimeoutMillis: 10_000,
        application_name: "lameddb-test-switch",
      });

      pool.on("error", () => {
        // An idle client can drop after PostgreSQL closes it. The next query reports that.
      });

      try {
        const started = await startTestServer();

        try {
          await started.db.admin.createCollection("orders", { fields: { status: "string" } });
          const written = await started.db.collection("orders").put(id, { status: "open" });

          expect(await started.db.collection("orders").get(id)).toEqual(written);
          expect(await schemasHolding(pool, id)).toHaveLength(1);
        } finally {
          await started.server.close();
        }

        expect(await schemasHolding(pool, id)).toEqual([]);
      } finally {
        await pool.end();
      }
    });
  }
});

async function schemasHolding(pool: Pool, id: string): Promise<string[]> {
  const schemas = await pool.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace WHERE nspname ~ '^h_[0-9a-f]{16}$'`,
  );
  const found: string[] = [];

  for (const row of schemas.rows) {
    try {
      const hits = await pool.query(`SELECT 1 FROM ${escapeIdentifier(row.nspname)}.records WHERE id = $1`, [id]);

      if ((hits.rowCount ?? 0) > 0) {
        found.push(row.nspname);
      }
    } catch (error) {
      if (error instanceof DatabaseError && (error.code === "42P01" || error.code === "3F000")) {
        continue;
      }

      throw error;
    }
  }

  return found;
}

