export { CollectionService } from "./collections/service.js";
export type { CollectionServiceOptions, PutOutcome } from "./collections/service.js";
export {
  ENGINE_EXACTNESS,
  ENGINE_OPERATIONS,
  ENGINE_RECOVERY,
  ENGINE_ROLES,
  ENGINE_SNAPSHOTS,
  EngineRegistry,
  duckdbReadDescriptor,
  memoryStoreDescriptor,
  postgresStoreDescriptor,
} from "./engine/registry.js";
export type {
  EngineStore,
  EngineDescriptor,
  EngineExactness,
  EngineOperation,
  EngineRecovery,
  EngineRole,
  EngineSnapshot,
  RegisteredEngine,
} from "./engine/registry.js";
export { Catalog, resolveWriter } from "./engine/catalog.js";
export { AdaptivePlanner } from "./engine/planner.js";
export { INACTIVE_ADAPTATION } from "./engine/adaptation.js";
export type {
  AdaptationIndex,
  AdaptationProvider,
  AdaptationRepresentation,
  AdaptationShape,
  AdaptationSnapshot,
} from "./engine/adaptation.js";
export type { PlannerOptions, ProjectionControl } from "./engine/planner.js";
export { openProductBackend } from "./engine/product-backend.js";
export type { ProductBackend, ProductBackendOptions } from "./engine/product-backend.js";
export { Router, SINGLE_STORE_ENGINE_ID, routerForStore } from "./engine/router.js";
export type { LogicalRequest, ReadSelection, RequestConsistency, RequestScope, ResolvedRoute } from "./engine/router.js";
export type { UsageEvent, UsageFilter } from "./engine/usage.js";
export type {
  CatalogChange,
  CatalogGeneration,
  OwnershipEntry,
  ReadRepresentation,
} from "./engine/catalog.js";
export { LamedError } from "./errors.js";
export type { ErrorCode } from "./errors.js";
export { listen } from "./http/server.js";
export type { ListenOptions, RunningServer } from "./http/server.js";
export { CollectionClient, LamedDB } from "./sdk/client.js";
export type { LamedDBOptions } from "./sdk/client.js";
export { MemoryStore } from "./storage/memory-store.js";
export type { MemoryStoreOptions } from "./storage/memory-store.js";
export { DuckDbProjection } from "./storage/duckdb-projection.js";
export type { BuiltProjection, DuckDbProjectionOptions } from "./storage/duckdb-projection.js";
export { startLocalPostgres } from "./storage/local-postgres.js";
export type { LocalPostgres } from "./storage/local-postgres.js";
export { PostgresStore } from "./storage/postgres-store.js";
export type { ChangeTail, CollectionSnapshot, PostgresStoreOptions, StoredChange } from "./storage/postgres-store.js";
export type { Store } from "./storage/store.js";
export type {
  AggregateCall,
  AggregateGroup,
  AggregateOp,
  AggregateOptions,
  AggregateResult,
  CollectionInfo,
  CollectionSpec,
  DeleteOptions,
  FieldMap,
  FieldType,
  FilterOperator,
  FilterOperators,
  FilterScalar,
  JsonObject,
  JsonValue,
  ListOptions,
  ListResult,
  AliasMap,
  ChangeEntry,
  ChangeOptions,
  ChangeResult,
  PutOptions,
  RecordEnvelope,
} from "./types.js";
