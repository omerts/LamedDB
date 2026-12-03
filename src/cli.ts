import { homedir } from "node:os";
import { join } from "node:path";

import { CollectionService } from "./collections/service.js";
import type { AdaptationProvider } from "./engine/adaptation.js";
import { openProductBackend } from "./engine/product-backend.js";
import { listen, type ListenOptions } from "./http/server.js";
import { MemoryStore } from "./storage/memory-store.js";
import {
  apiKeysFromEnv,
  changeLogMaxFromEnv,
  dataDirFromEnv,
  databaseUrlFromEnv,
  engineChoiceFromEnv,
  idempotencyRetentionFromEnv,
  plannerSettingsFromEnv,
} from "./validate.js";

const port = readPort(process.env.PORT);
const host = process.env.HOST ?? "127.0.0.1";
const retention = idempotencyRetentionFromEnv(process.env);
const maxChangeLogEntries = changeLogMaxFromEnv(process.env);
const apiKeys = apiKeysFromEnv(process.env);
const databaseUrl = databaseUrlFromEnv(process.env);
const engine = engineChoiceFromEnv(process.env);
const backend = await openBackend(engine, databaseUrl, retention, maxChangeLogEntries);

const listenOptions: ListenOptions = {
  port,
  host,
  apiKeys,
  service: backend.service,
  ...(backend.adaptation !== undefined ? { adaptation: backend.adaptation } : {}),
};

try {
  const running = await listen(listenOptions);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void running
        .close()
        .then(() => backend.close())
        .then(() => {
          process.exit(0);
        });
    });
  }

  console.log(`LamedDB listening on ${running.url}`);
} catch (error) {
  await backend.close();

  throw error;
}

interface OpenBackend {
  service: CollectionService;
  adaptation?: AdaptationProvider;
  close(): Promise<void>;
}

async function openBackend(
  engine: "memory" | "postgres",
  databaseUrl: string | undefined,
  retention: { idempotencyTtlMs: number; maxIdempotencyKeys: number },
  maxChangeLogEntries: number,
): Promise<OpenBackend> {
  if (engine === "memory") {
    if (databaseUrl !== undefined) {
      console.error("LAMEDDB_ENGINE=memory cannot be used with LAMEDDB_DATABASE_URL. Unset one of them.");
      process.exit(1);
    }

    const store = new MemoryStore({ ...retention, maxChangeLogEntries });

    return {
      service: new CollectionService(store),
      close: async () => {},
    };
  }

  const dataDir = dataDirFromEnv(process.env) ?? join(homedir(), ".lameddb");
  const planner = plannerSettingsFromEnv(process.env);

  try {
    return await openProductBackend({
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
      dataDir,
      retention,
      maxChangeLogEntries,
      planner,
    });
  } catch (error) {
    if (databaseUrl === undefined) {
      console.error("Could not open the local database.");
      console.error(localStartupCause(error));
    } else {
      console.error(
        "Could not open the database. Check LAMEDDB_DATABASE_URL and that PostgreSQL is accepting connections.",
      );
    }

    process.exit(1);
  }
}

function localStartupCause(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : "The local database did not start.";
  const redacted = message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]");

  return `${name}: ${redacted}`.slice(0, 300);
}

function readPort(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 8080;
  }

  const port = Number(value);

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${value}". Expected an integer from 0 to 65535.`);
  }

  return port;
}
