import { join } from "node:path";

import { CollectionService } from "../collections/service.js";
import { DuckDbProjection } from "../storage/duckdb-projection.js";
import { startLocalPostgres } from "../storage/local-postgres.js";
import { PostgresStore } from "../storage/postgres-store.js";
import type { PlannerEnvSettings } from "../validate.js";
import type { AdaptationProvider } from "./adaptation.js";
import { Catalog } from "./catalog.js";
import { AdaptivePlanner } from "./planner.js";
import { duckdbReadDescriptor, EngineRegistry, postgresStoreDescriptor } from "./registry.js";
import { Router } from "./router.js";

const WRITER_ID = "postgres";
const READ_ID = "duckdb";

export interface ProductBackendOptions {
  /** When set, connect to this PostgreSQL instead of starting one. Never logged. */
  databaseUrl?: string;
  /** Directory for a local database and for Parquet projections. */
  dataDir: string;
  retention: { idempotencyTtlMs: number; maxIdempotencyKeys: number };
  maxChangeLogEntries: number;
  planner: PlannerEnvSettings;
}

export interface ProductBackend {
  service: CollectionService;
  /** Read-only view of what the planner has learned. */
  adaptation: AdaptationProvider;
  close(): Promise<void>;
}

/**
 * PostgreSQL is the write authority. DuckDB reads Parquet projections of that data.
 * When `databaseUrl` is omitted, PostgreSQL is started in `dataDir`.
 */
export async function openProductBackend(options: ProductBackendOptions): Promise<ProductBackend> {
  let local: Awaited<ReturnType<typeof startLocalPostgres>> | undefined;
  let store: PostgresStore | undefined;
  let projections: DuckDbProjection | undefined;

  try {
    local = options.databaseUrl === undefined ? await startLocalPostgres(join(options.dataDir, "pg")) : undefined;
    const connectionString = options.databaseUrl ?? local?.connectionString;

    if (connectionString === undefined) {
      throw new Error("Could not start the local database.");
    }

    store = new PostgresStore({
      connectionString,
      idempotencyTtlMs: options.retention.idempotencyTtlMs,
      maxIdempotencyKeys: options.retention.maxIdempotencyKeys,
      maxChangeLogEntries: options.maxChangeLogEntries,
      ...(local !== undefined ? { maxConnections: 1 } : {}),
    });
    await store.migrate();
    projections = await DuckDbProjection.open(join(options.dataDir, "projections"), store, { engineId: READ_ID });
  } catch (error) {
    await closeQuietly(() => projections?.close() ?? Promise.resolve());
    await closeQuietly(() => store?.close() ?? Promise.resolve());
    await closeQuietly(() => local?.close() ?? Promise.resolve());

    throw error;
  }

  if (store === undefined || projections === undefined) {
    throw new Error("Could not open the database.");
  }

  const authority = store;
  const reads = projections;
  const registry = new EngineRegistry();
  const descriptor = postgresStoreDescriptor();

  if (local !== undefined) {
    descriptor.resourceProfile = "embedded-postgres";
  }

  registry.register(WRITER_ID, authority, descriptor);
  registry.register(READ_ID, reads, duckdbReadDescriptor());

  const catalog = new Catalog(registry, WRITER_ID);

  try {
    const restored = await reads.loadRepresentations();

    if (restored.length > 0) {
      catalog.publish(catalog.current().generation, { representations: restored });
    }
  } catch {
    // A projection that cannot be read stays offline. Writes continue on PostgreSQL.
  }

  const planner = new AdaptivePlanner({
    registry,
    catalog,
    authority,
    projections: reads,
    windowMs: options.planner.windowMs,
    minShapeCount: options.planner.minShapeCount,
    cooldownMs: options.planner.cooldownMs,
    fallbackLimit: options.planner.fallbackLimit,
  });
  const ownedLocal = local;
  const service = new CollectionService(new Router(registry, catalog), {
    observe: (event) => {
      try {
        planner.observe(event);
      } catch {
        // A usage event the planner rejects must not fail a read that already succeeded.
      }
    },
  });

  return {
    service,
    adaptation: () => planner.snapshot(),
    async close() {
      await closeQuietly(() => planner.close());
      await closeQuietly(() => reads.close());
      await closeQuietly(() => authority.close());
      await closeQuietly(() => ownedLocal?.close() ?? Promise.resolve());
    },
  };
}

async function closeQuietly(close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    // Shutdown continues so the local database process is still stopped.
  }
}
