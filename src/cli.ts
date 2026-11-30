import { Catalog } from "./engine/catalog.js";
import { EngineRegistry, postgresStoreDescriptor } from "./engine/registry.js";
import { Router } from "./engine/router.js";
import { CollectionService } from "./collections/service.js";
import { listen, type ListenOptions } from "./http/server.js";
import { MemoryStore } from "./storage/memory-store.js";
import { PostgresStore } from "./storage/postgres-store.js";
import { apiKeysFromEnv, changeLogMaxFromEnv, databaseUrlFromEnv, idempotencyRetentionFromEnv } from "./validate.js";

const port = readPort(process.env.PORT);
const host = process.env.HOST ?? "127.0.0.1";
const retention = idempotencyRetentionFromEnv(process.env);
const maxChangeLogEntries = changeLogMaxFromEnv(process.env);
const apiKeys = apiKeysFromEnv(process.env);
const databaseUrl = databaseUrlFromEnv(process.env);
const backend = await openBackend(databaseUrl, retention, maxChangeLogEntries);

const listenOptions: ListenOptions = { port, host, apiKeys };

if (backend.kind === "postgres") {
  listenOptions.service = backend.service;
} else {
  listenOptions.store = backend.store;
}

try {
  const running = await listen(listenOptions);

  console.log(`LamedDB listening on ${running.url}`);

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
} catch (error) {
  await backend.close();

  throw error;
}

type OpenBackend =
  | { kind: "memory"; store: MemoryStore; close(): Promise<void> }
  | { kind: "postgres"; service: CollectionService; close(): Promise<void> };

async function openBackend(
  databaseUrl: string | undefined,
  retention: { idempotencyTtlMs: number; maxIdempotencyKeys: number },
  maxChangeLogEntries: number,
): Promise<OpenBackend> {
  if (databaseUrl === undefined) {
    return {
      kind: "memory",
      store: new MemoryStore({ ...retention, maxChangeLogEntries }),
      close: async () => {},
    };
  }

  let store: PostgresStore | undefined;

  try {
    store = new PostgresStore({
      connectionString: databaseUrl,
      idempotencyTtlMs: retention.idempotencyTtlMs,
      maxIdempotencyKeys: retention.maxIdempotencyKeys,
      maxChangeLogEntries,
    });
    await store.migrate();
  } catch {
    if (store !== undefined) {
      try {
        await store.close();
      } catch {
        // The startup message below is the one the operator sees.
      }
    }

    console.error(
      "Could not open the database. Check LAMEDDB_DATABASE_URL and that PostgreSQL is accepting connections.",
    );
    process.exit(1);
  }

  const registry = new EngineRegistry();

  registry.register("postgres", store, postgresStoreDescriptor());

  return {
    kind: "postgres",
    service: new CollectionService(new Router(registry, new Catalog(registry, "postgres"))),
    close: () => store.close(),
  };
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
