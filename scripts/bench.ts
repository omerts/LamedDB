import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { redactSecrets } from "./bench/config.js";
import { createDefaultIo, main } from "./bench/main.js";
import { installBenchmarkSignalHandlers } from "./bench/signals.js";

function isDirectRun(): boolean {
  const arg = process.argv[1];

  if (!arg) {
    return false;
  }

  try {
    if (import.meta.url === pathToFileURL(realpathSync(arg)).href) {
      return true;
    }
  } catch {
    return arg.endsWith("bench.ts");
  }

  return arg.endsWith("bench.ts");
}

if (isDirectRun()) {
  installBenchmarkSignalHandlers();

  try {
    process.exitCode = await main(process.env, process.argv.slice(2), createDefaultIo());
  } catch (error) {
    const message = error instanceof Error ? error.message : "benchmark failed";

    process.stderr.write(
      `benchmark: ${redactSecrets(message, [
        process.env.LAMEDDB_URL,
        process.env.LAMEDDB_API_KEY,
        process.env.LAMEDDB_DATABASE_URL,
      ])}\n`,
    );
    process.exitCode = 1;
  }
}
