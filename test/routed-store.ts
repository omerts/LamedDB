import { randomBytes } from "node:crypto";

import { escapeIdentifier, Pool } from "pg";

import { LamedError } from "../src/errors.js";
import {
  Catalog,
  CollectionService,
  EngineRegistry,
  MemoryStore,
  PostgresStore,
  Router,
  SINGLE_STORE_ENGINE_ID,
  memoryStoreDescriptor,
  postgresStoreDescriptor,
  type EngineDescriptor,
  type EngineOperation,
} from "../src/index.js";
import type { AliasMap, CollectionInfo, FieldMap, RecordEnvelope } from "../src/types.js";
import type {
  AggregateRecordsInput,
  AggregateRecordsResult,
  CollectionState,
  DeleteRecordOptions,
  ListChangesInput,
  ListChangesResult,
  ListRecordsInput,
  ListRecordsResult,
  PutRecordInput,
  PutRecordResult,
  Store,
} from "../src/storage/store.js";
import { isPlainObject, parseCollectionName } from "../src/validate.js";
import { POSTGRES_URL_REQUIRED, type TestEngineName, type TestLayout } from "./test-engine.js";

export interface RoutedEngines {
  service: CollectionService;
  /** Engine id to the store registered under it. */
  stores: ReadonlyMap<string, Store>;
  close(): Promise<void>;
}

interface EngineSlot {
  id: string;
  store: Store;
  descriptor: EngineDescriptor;
}

/**
 * Forwards every `Store` call through the router.
 * The route is chosen synchronously, then the engine method runs, so the
 * engine's own atomic put and delete still start before another call can enter.
 */
export class RoutedStore implements Store {
  private readonly router: Router;

  constructor(router: Router) {
    if (!(router instanceof Router)) {
      throw new LamedError("invalid_argument", "Routed store requires a Router.");
    }

    this.router = router;
  }

  createCollection(name: string, fields: FieldMap, aliases?: AliasMap): Promise<CollectionInfo> {
    const store = this.storeFor("createCollection", name);

    return store.createCollection(name, fields, aliases);
  }

  getCollection(name: string): Promise<CollectionState | null> {
    const store = this.storeFor("getCollection", name);

    return store.getCollection(name);
  }

  deleteCollection(name: string): Promise<boolean> {
    const store = this.storeFor("deleteCollection", name);

    return store.deleteCollection(name);
  }

  putRecord(input: PutRecordInput): Promise<PutRecordResult> {
    const store = this.storeFor("putRecord", input.collection);

    return store.putRecord(input);
  }

  getRecord(collection: string, id: string): Promise<RecordEnvelope | null> {
    const store = this.storeFor("getRecord", collection);

    return store.getRecord(collection, id);
  }

  deleteRecord(collection: string, id: string, options?: DeleteRecordOptions): Promise<boolean> {
    const store = this.storeFor("deleteRecord", collection);

    return store.deleteRecord(collection, id, options);
  }

  listRecords(input: ListRecordsInput): Promise<ListRecordsResult> {
    const store = this.storeFor("listRecords", input.collection);

    return store.listRecords(input);
  }

  aggregateRecords(input: AggregateRecordsInput): Promise<AggregateRecordsResult> {
    const store = this.storeFor("aggregateRecords", input.collection);

    return store.aggregateRecords(input);
  }

  listChanges(input: ListChangesInput): Promise<ListChangesResult> {
    const store = this.storeFor("listChanges", input.collection);

    return store.listChanges(input);
  }

  private storeFor(operation: EngineOperation, collection: string): Store {
    const route = this.router.resolve({
      operation,
      collection,
      scope: "default",
      consistency: "strong",
    });
    const method = route.store[operation];
    const missingCollection =
      COLLECTION_BEFORE_RECORD.has(operation) && !route.operations.includes("getCollection");

    if (missingCollection || !route.operations.includes(operation) || typeof method !== "function") {
      throw new LamedError("internal", `No qualified route for operation "${operation}".`, {
        operation,
      });
    }

    return route.store as Store;
  }
}

/** One registered engine. Every collection uses that writer. */
export function routedStoreFor(store: Store, descriptor: EngineDescriptor, id: string): RoutedStore {
  return new RoutedStore(routerForEngines([{ id, store, descriptor }]));
}

const COLLECTION_BEFORE_RECORD = new Set<EngineOperation>([
  "putRecord",
  "getRecord",
  "deleteRecord",
  "listRecords",
  "listChanges",
]);

/**
 * Which of `owners` holds `name`. The same name always returns the same owner.
 * `owners` is in registration order. The first entry is the catalog default.
 * The low bit of FNV-1a is only the parity of odd character codes, which put
 * `orders` and `tickets` on that default. The high bits are flipped so `orders`
 * is owned by the other engine and the two instances stay disjoint.
 */
export function partitionOwner(name: string, owners: readonly string[]): string {
  const count = owners.length;

  if (count === 0) {
    throw new Error("A routed layout needs at least one engine.");
  }

  let hash = 2166136261;

  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  const slot = count - 1 - ((hash >>> 16) % count);
  const owner = owners[slot];

  if (owner === undefined) {
    throw new Error("A routed layout needs at least one engine.");
  }

  return owner;
}

/**
 * Registry, catalog, and router around one engine, or two engines that own
 * disjoint collections. `databaseUrl` is required for `postgres` and is never
 * copied into an error.
 */
export async function openRoutedEngines(spec: {
  engine: TestEngineName;
  layout: TestLayout;
  databaseUrl?: string;
}): Promise<RoutedEngines> {
  if (spec.engine === "postgres") {
    if (spec.databaseUrl === undefined || spec.databaseUrl.trim() === "") {
      throw new Error(POSTGRES_URL_REQUIRED);
    }

    return openPostgresEngines(spec.databaseUrl, spec.layout);
  }

  if (spec.engine !== "memory") {
    throw new Error(`Unknown test engine "${String(spec.engine)}". The run does not fall back to memory.`);
  }

  return openMemoryEngines(spec.layout);
}

function openMemoryEngines(layout: TestLayout): RoutedEngines {
  const slots =
    layout === "split"
      ? [
          slot("memory-a", new MemoryStore(), memoryStoreDescriptor()),
          slot("memory-b", new MemoryStore(), memoryStoreDescriptor()),
        ]
      : [slot(SINGLE_STORE_ENGINE_ID, new MemoryStore(), memoryStoreDescriptor())];

  return {
    service: new CollectionService(routerForEngines(slots)),
    stores: storeMap(slots),
    close: async () => {},
  };
}

async function openPostgresEngines(databaseUrl: string, layout: TestLayout): Promise<RoutedEngines> {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 10_000,
    application_name: "lameddb-test",
  });
  const ids = layout === "split" ? ["postgres-a", "postgres-b"] : ["postgres"];
  const schemas: string[] = [];
  const slots: EngineSlot[] = [];
  let closed = false;

  pool.on("error", () => {
    // An idle client can drop after PostgreSQL closes it. The next request reports that.
  });

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }

    closed = true;

    try {
      for (const schema of schemas) {
        await pool.query(`DROP SCHEMA IF EXISTS ${escapeIdentifier(schema)} CASCADE`);
      }
    } finally {
      await pool.end();
    }
  };

  try {
    for (const id of ids) {
      const schema = `h_${randomBytes(8).toString("hex")}`;

      schemas.push(schema);

      const store = new PostgresStore({
        connectionString: databaseUrl,
        schema,
        pool,
      });

      await store.migrate();
      slots.push(slot(id, store, postgresStoreDescriptor()));
    }
  } catch (error) {
    await close();

    throw error;
  }

  return {
    service: new CollectionService(routerForEngines(slots)),
    stores: storeMap(slots),
    close,
  };
}

function slot(id: string, store: Store, descriptor: EngineDescriptor): EngineSlot {
  return { id, store, descriptor };
}

function storeMap(slots: readonly EngineSlot[]): ReadonlyMap<string, Store> {
  return new Map(slots.map((entry) => [entry.id, entry.store]));
}

function routerForEngines(slots: readonly EngineSlot[]): Router {
  const first = slots[0];

  if (first === undefined) {
    throw new Error("A routed layout needs at least one engine.");
  }

  const registry = new EngineRegistry();

  for (const entry of slots) {
    registry.register(entry.id, entry.store, entry.descriptor);
  }

  const catalog = new Catalog(registry, first.id);

  if (slots.length === 1) {
    return new Router(registry, catalog);
  }

  return new PlacingRouter(
    registry,
    catalog,
    slots.map((entry) => entry.id),
  );
}

/**
 * Assigns a collection to one registered engine before the router resolves it.
 * The first engine stays the default writer. Any other owner is published as
 * an explicit partition, so the two instances own disjoint collections.
 */
class PlacingRouter extends Router {
  private readonly placingCatalog: Catalog;

  private readonly owners: readonly string[];

  constructor(registry: EngineRegistry, catalog: Catalog, owners: readonly string[]) {
    super(registry, catalog);
    this.placingCatalog = catalog;
    this.owners = owners;
  }

  override resolve(request: Parameters<Router["resolve"]>[0]): ReturnType<Router["resolve"]> {
    this.place(request);

    return super.resolve(request);
  }

  private place(request: unknown): void {
    if (!isPlainObject(request) || typeof request.collection !== "string") {
      return;
    }

    let name: string;

    try {
      name = parseCollectionName(request.collection);
    } catch {
      return;
    }

    this.assign(name, partitionOwner(name, this.owners));
  }

  private assign(name: string, writer: string): void {
    const generation = this.placingCatalog.current();

    if (Object.hasOwn(generation.ownership, name) || writer === generation.defaultOwnership.writer) {
      return;
    }

    this.placingCatalog.publish(generation.generation, { ownership: { [name]: writer } });
  }
}
