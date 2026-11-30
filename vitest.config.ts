import { defineConfig } from "vitest/config";

import {
  POSTGRES_CONFORMANCE_SKIP,
  conformanceInclude,
  postgresRequestedWithoutDatabase,
} from "./test/test-engine.js";

if (postgresRequestedWithoutDatabase(process.env)) {
  process.stdout.write(`${POSTGRES_CONFORMANCE_SKIP}\n`);
}

const files = conformanceInclude(process.env);

export default defineConfig({
  test: {
    environment: "node",
    include: files.include,
    exclude: files.exclude,
    passWithNoTests: true,
  },
});
