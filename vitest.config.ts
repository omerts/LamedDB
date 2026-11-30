import { defineConfig } from "vitest/config";

import {
  POSTGRES_CONFORMANCE_SKIP,
  conformanceInclude,
  postgresRequestedWithoutDatabase,
} from "./test/test-engine.js";

if (postgresRequestedWithoutDatabase(process.env)) {
  process.stdout.write(`${POSTGRES_CONFORMANCE_SKIP}\n`);
}

const postgresMissing = postgresRequestedWithoutDatabase(process.env);
const files = conformanceInclude(process.env);

export default defineConfig({
  test: {
    environment: "node",
    include: files.include,
    exclude: files.exclude,
    // A targeted file that does not match the skip file must not exit 0 with nothing run.
    passWithNoTests: !postgresMissing,
  },
});
