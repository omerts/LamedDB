import { describe, it } from "vitest";

import { POSTGRES_CONFORMANCE_SKIP } from "./test-engine.js";

process.stdout.write(`${POSTGRES_CONFORMANCE_SKIP}\n`);

describe("PostgreSQL conformance through the router", () => {
  it.skip("runs the store contract and the HTTP, SDK, and MCP suite when LAMEDDB_TEST_DATABASE_URL is set", () => {});
});
