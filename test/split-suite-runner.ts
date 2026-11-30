import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  POSTGRES_SPLIT_SKIP,
  conformancePlan,
  parseTestEngine,
  postgresRequestedWithoutDatabase,
} from "./test-engine.js";

/** HTTP, SDK, and MCP files that use the default test server. */
export const HTTP_SUITE = [
  "test/collections.test.ts",
  "test/list.test.ts",
  "test/aggregate.test.ts",
  "test/changes.test.ts",
  "test/auth.test.ts",
  "test/idempotency.test.ts",
  "test/mcp.test.ts",
  "test/health.test.ts",
  "test/synthetic-check.test.ts",
];

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

/**
 * Second `npm test` pass: the same HTTP, SDK, and MCP suite with two engines.
 * PostgreSQL without a test URL skips. An unknown engine fails.
 */
export function runSplitSuite(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  parseTestEngine(env.LAMEDDB_TEST_ENGINE);

  if (postgresRequestedWithoutDatabase(env)) {
    console.info(POSTGRES_SPLIT_SKIP);

    return Promise.resolve(0);
  }

  const plan = conformancePlan({ ...env, LAMEDDB_TEST_LAYOUT: "split" });

  process.stdout.write(
    `Running the HTTP, SDK, and MCP suite through the router (${plan.engine}, two engines, disjoint collections).\n`,
  );

  return spawnSuite(env);
}

function spawnSuite(env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(process.execPath, [vitest, "run", ...HTTP_SUITE], {
    cwd: repoRoot,
    env: { ...env, LAMEDDB_TEST_LAYOUT: "split" },
    stdio: "inherit",
  });

  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      resolve(code ?? 1);
    });
  });
}

const entry = process.argv[1];

if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  runSplitSuite()
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);

      console.error(message);
      process.exit(1);
    });
}
