import { LamedError } from "../errors.js";
import type { Store } from "../storage/store.js";
import { isPlainObject, parseCollectionName, preview } from "../validate.js";
import { Catalog, resolveWriter, type ReadRepresentation } from "./catalog.js";
import {
  ENGINE_OPERATIONS,
  EngineRegistry,
  memoryStoreDescriptor,
  type EngineOperation,
  type EngineStore,
} from "./registry.js";

/** Id of the engine created when one store is wrapped for the current server. */
export const SINGLE_STORE_ENGINE_ID = "memory";

export const REQUEST_SCOPES = Object.freeze(["default"] as const);

export type RequestScope = (typeof REQUEST_SCOPES)[number];

export const REQUEST_CONSISTENCY = Object.freeze(["strong"] as const);

export type RequestConsistency = (typeof REQUEST_CONSISTENCY)[number];

/**
 * One storage use case. Engine selection stays inside the router.
 * `scope` is `default` until requests are tenant-scoped.
 * `consistency` is `strong` until a bounded-staleness option exists.
 * `deadline` is carried and checked for shape. It is not enforced.
 */
export interface LogicalRequest {
  operation: EngineOperation;
  collection: string;
  scope: RequestScope;
  consistency: RequestConsistency;
  deadline?: number;
}

/** The engine chosen for one pinned catalog generation. */
export interface ResolvedRoute {
  engineId: string;
  store: EngineStore;
  generation: number;
  epoch: number;
  /** Operations this engine lists. Callers must not invoke any other method. */
  operations: readonly EngineOperation[];
  /** Collection this route was resolved for. */
  collection: string;
  /**
   * Derived reads published on the generation this route was resolved from.
   * Coverage uses this list and does not read the catalog again.
   */
  representations: readonly ReadRepresentation[];
}

const REQUEST_FIELDS = new Set(["operation", "collection", "scope", "consistency", "deadline"]);

/**
 * Resolves a logical request to one engine.
 * `resolve` pins the write authority and does not substitute another engine.
 * `resolveRead` is the one resolution for a list or an aggregate. It returns the
 * derived read when a representation on that generation can serve the operation,
 * and the write authority otherwise. A later catalog publish does not change a
 * route already returned.
 */
export class Router {
  private readonly registry: EngineRegistry;

  private readonly catalog: Catalog;

  constructor(registry: EngineRegistry, catalog: Catalog) {
    if (!(registry instanceof EngineRegistry)) {
      throw new LamedError("invalid_argument", "Router requires an EngineRegistry.");
    }

    if (!(catalog instanceof Catalog)) {
      throw new LamedError("invalid_argument", "Router requires a Catalog.");
    }

    if (!catalog.usesRegistry(registry)) {
      throw new LamedError("invalid_argument", "Router catalog must use the same registry.");
    }

    this.registry = registry;
    this.catalog = catalog;
  }

  /**
   * Pin the current catalog generation and choose its writer for `request`.
   * A later publish does not change this result. No other engine is substituted.
   */
  resolve(request: LogicalRequest): ResolvedRoute {
    const parsed = parseLogicalRequest(request);
    const pinned = this.catalog.current();
    const owner = resolveWriter(pinned, parsed.collection);
    const registered = this.registry.get(owner.writer);

    if (registered === undefined || !registered.descriptor.operations.includes(parsed.operation)) {
      throw new LamedError("internal", `No qualified route for operation "${parsed.operation}".`, {
        operation: parsed.operation,
      });
    }

    return {
      engineId: registered.id,
      store: registered.store,
      generation: pinned.generation,
      epoch: owner.epoch,
      operations: Object.freeze([...registered.descriptor.operations]),
      collection: parsed.collection,
      representations: pinned.representations,
    };
  }

  /**
   * The one engine for a list or an aggregate.
   * The returned route is retained for `getCollection`, coverage, and the scan.
   * A caller that must retry uses `resolve`, which stays on the write authority.
   */
  resolveRead(request: LogicalRequest): ResolvedRoute {
    const parsed = parseLogicalRequest(request);

    if (parsed.operation !== "listRecords" && parsed.operation !== "aggregateRecords") {
      throw new LamedError("invalid_argument", "resolveRead serves a list or an aggregate.", {
        operation: parsed.operation,
      });
    }

    const authority = this.resolve(parsed);
    const ready = authority.representations.filter((representation) => {
      return (
        representation.collection === authority.collection &&
        representation.appliedPosition !== undefined &&
        representation.manifestVersion !== undefined
      );
    });
    const ordered = [...ready].sort((left, right) =>
      parsed.operation === "listRecords" ? right.fields.length - left.fields.length : left.fields.length - right.fields.length,
    );

    for (const representation of ordered) {
      const selected = chooseDerived(this.registry, authority, {
        operation: parsed.operation,
        schemaVersion: representation.schemaVersion,
        declaredFields: [...representation.fields],
        referencedFields: [...representation.fields],
        needsOrdering: parsed.operation === "listRecords",
        fullRecord: parsed.operation === "listRecords",
      });

      if (
        selected !== undefined &&
        selected.engineId !== authority.engineId &&
        selected.operations.includes("getCollection") &&
        selected.operations.includes(parsed.operation)
      ) {
        return selected;
      }
    }

    return authority;
  }

  /**
   * Choose a derived read for a list or an aggregate on an already returned route.
   * The same route is returned when no representation on that pin covers the query.
   * A list use case does not call this after `resolve`. It calls `resolveRead` once.
   */
  selectRead(pinned: ResolvedRoute, request: ReadSelection): ResolvedRoute {
    const route = parsePinnedRoute(pinned);
    const selection = parseReadSelection(request);
    const chosen = chooseDerived(this.registry, route, selection);

    return chosen ?? route;
  }
}

/** What a list or aggregate needs from a derived representation. */
export interface ReadSelection {
  operation: "listRecords" | "aggregateRecords";
  schemaVersion: number;
  /** Declared field names. A full-record list needs every one of them covered. */
  declaredFields: readonly string[];
  /** Fields the query reads, including `id` when it filters or sorts by id. */
  referencedFields: readonly string[];
  /** True when the list sorts by a field other than `id`. */
  needsOrdering: boolean;
  /** True for a list, which returns the whole record. */
  fullRecord: boolean;
}

/**
 * One registry, catalog, and router around a single store.
 * `listen({ store })` and `new CollectionService(store)` use this so existing
 * callers keep one engine without building the catalog themselves.
 */
export function routerForStore(store: Store): Router {
  const registry = new EngineRegistry();

  registry.register(SINGLE_STORE_ENGINE_ID, store, memoryStoreDescriptor());

  return new Router(registry, new Catalog(registry, SINGLE_STORE_ENGINE_ID));
}

function parseLogicalRequest(request: unknown): LogicalRequest {
  if (!isPlainObject(request)) {
    throw new LamedError("invalid_argument", "Logical request must be an object.");
  }

  for (const key of Reflect.ownKeys(request)) {
    if (typeof key !== "string" || !REQUEST_FIELDS.has(key)) {
      throw new LamedError("invalid_argument", `Unknown logical request field "${fieldName(key)}".`);
    }
  }

  const parsed: LogicalRequest = {
    operation: parseOperation(request.operation),
    collection: parseCollectionName(request.collection),
    scope: parseScope(request.scope),
    consistency: parseConsistency(request.consistency),
  };

  // Accepted so the request can name a deadline. Enforcement is a later step.
  if (request.deadline !== undefined) {
    parsed.deadline = parseDeadline(request.deadline);
  }

  return parsed;
}

function parseOperation(operation: unknown): EngineOperation {
  if (typeof operation !== "string" || !isListed(operation, ENGINE_OPERATIONS)) {
    throw new LamedError(
      "invalid_argument",
      `operation must be one of ${listNames(ENGINE_OPERATIONS)}.`,
      { parameter: "operation" },
    );
  }

  return operation;
}

function parseScope(scope: unknown): RequestScope {
  if (scope !== "default") {
    throw new LamedError("invalid_argument", 'scope must be "default".', { parameter: "scope" });
  }

  return scope;
}

function parseConsistency(consistency: unknown): RequestConsistency {
  if (consistency !== "strong") {
    throw new LamedError("invalid_argument", 'consistency must be "strong".', {
      parameter: "consistency",
    });
  }

  return consistency;
}

function parseDeadline(deadline: unknown): number {
  if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline < 0) {
    throw new LamedError("invalid_argument", "deadline must be a non-negative safe integer.", {
      parameter: "deadline",
    });
  }

  return deadline;
}

function isListed<T extends string>(value: string, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value);
}

function listNames(names: readonly string[]): string {
  return names.map((name) => `"${name}"`).join(", ");
}

function fieldName(key: string | symbol): string {
  if (typeof key === "string") {
    return preview(key);
  }

  return preview(key.description ?? "symbol");
}

const READ_FIELDS = new Set(["operation", "schemaVersion", "declaredFields", "referencedFields", "needsOrdering", "fullRecord"]);
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function parsePinnedRoute(route: unknown): ResolvedRoute {
  if (!isPlainObject(route) || typeof route.engineId !== "string" || typeof route.collection !== "string") {
    throw new LamedError("invalid_argument", "Pinned route must be an object.");
  }

  if (typeof route.generation !== "number" || typeof route.epoch !== "number" || !Array.isArray(route.operations)) {
    throw new LamedError("invalid_argument", "Pinned route must be an object.");
  }

  if (route.store === null || typeof route.store !== "object" || !Array.isArray(route.representations)) {
    throw new LamedError("invalid_argument", "Pinned route must be an object.");
  }

  return route as unknown as ResolvedRoute;
}

function parseReadSelection(request: unknown): ReadSelection {
  if (!isPlainObject(request)) {
    throw new LamedError("invalid_argument", "Read selection must be an object.");
  }

  for (const key of Reflect.ownKeys(request)) {
    if (typeof key !== "string" || !READ_FIELDS.has(key)) {
      throw new LamedError("invalid_argument", `Unknown read selection field "${fieldName(key)}".`);
    }
  }

  if (request.operation !== "listRecords" && request.operation !== "aggregateRecords") {
    throw new LamedError("invalid_argument", 'operation must be "listRecords" or "aggregateRecords".', {
      parameter: "operation",
    });
  }

  if (typeof request.schemaVersion !== "number" || !Number.isSafeInteger(request.schemaVersion) || request.schemaVersion < 1) {
    throw new LamedError("invalid_argument", "schemaVersion must be a positive safe integer.", {
      parameter: "schemaVersion",
    });
  }

  if (typeof request.needsOrdering !== "boolean") {
    throw new LamedError("invalid_argument", "needsOrdering must be a boolean.", { parameter: "needsOrdering" });
  }

  if (typeof request.fullRecord !== "boolean") {
    throw new LamedError("invalid_argument", "fullRecord must be a boolean.", { parameter: "fullRecord" });
  }

  return {
    operation: request.operation,
    schemaVersion: request.schemaVersion,
    declaredFields: parseFieldNames(request.declaredFields, "declaredFields"),
    referencedFields: parseFieldNames(request.referencedFields, "referencedFields", true),
    needsOrdering: request.needsOrdering,
    fullRecord: request.fullRecord,
  };
}

function parseFieldNames(value: unknown, parameter: string, allowId = false): string[] {
  if (!Array.isArray(value)) {
    throw new LamedError("invalid_argument", `${parameter} must be an array.`, { parameter });
  }

  const names: string[] = [];

  for (const entry of value) {
    const allowed = typeof entry === "string" && (FIELD_NAME.test(entry) || (allowId && entry === "id"));

    if (!allowed) {
      throw new LamedError("invalid_argument", `${parameter} must contain field names.`, { parameter });
    }

    if (names.includes(entry)) {
      throw new LamedError("invalid_argument", `Field "${entry}" is listed more than once.`, { parameter });
    }

    names.push(entry);
  }

  return names;
}

function chooseDerived(registry: EngineRegistry, route: ResolvedRoute, selection: ReadSelection): ResolvedRoute | undefined {
  const required = new Set<string>();

  if (selection.fullRecord) {
    if (selection.declaredFields.length === 0) {
      return undefined;
    }

    for (const field of selection.declaredFields) {
      required.add(field);
    }
  }

  for (const field of selection.referencedFields) {
    if (field !== "id") {
      required.add(field);
    }
  }

  let best: { id: string; width: number } | undefined;

  for (const representation of route.representations) {
    if (!isPlainObject(representation) || typeof representation.engine !== "string" || !Array.isArray(representation.fields)) {
      continue;
    }

    if (!covers(representation, route.collection, selection, required)) {
      continue;
    }

    const registered = registry.get(representation.engine);

    if (registered === undefined || registered.id === route.engineId || !qualified(registered.descriptor, selection)) {
      continue;
    }

    const width = representation.fields.length;

    if (best === undefined || width < best.width || (width === best.width && registered.id < best.id)) {
      best = { id: registered.id, width };
    }
  }

  if (best === undefined) {
    return undefined;
  }

  const registered = registry.get(best.id);

  if (registered === undefined) {
    return undefined;
  }

  return {
    engineId: registered.id,
    store: registered.store,
    generation: route.generation,
    epoch: route.epoch,
    operations: Object.freeze([...registered.descriptor.operations]),
    collection: route.collection,
    representations: route.representations,
  };
}

function covers(
  representation: ReadRepresentation,
  collection: string,
  selection: ReadSelection,
  required: ReadonlySet<string>,
): boolean {
  if (representation.collection !== collection || representation.schemaVersion !== selection.schemaVersion) {
    return false;
  }

  if (representation.appliedPosition === undefined || representation.manifestVersion === undefined) {
    return false;
  }

  for (const field of required) {
    if (!representation.fields.includes(field)) {
      return false;
    }
  }

  return true;
}

function qualified(
  descriptor: { roles: readonly string[]; operations: readonly string[]; exactness: string; ordering: boolean },
  selection: ReadSelection,
): boolean {
  if (!descriptor.roles.includes("derived-read") || descriptor.exactness !== "exact") {
    return false;
  }

  if (selection.needsOrdering && descriptor.ordering !== true) {
    return false;
  }

  return descriptor.operations.includes(selection.operation);
}
