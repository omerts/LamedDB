import { RouteFallback } from "../engine/route-fallback.js";
import { Router, routerForStore, type ResolvedRoute } from "../engine/router.js";
import type { EngineOperation, EngineStore } from "../engine/registry.js";
import type { UsageEvent, UsageFilter } from "../engine/usage.js";
import { LamedError } from "../errors.js";
import { parseAggregateBody, parseAggregateQuery } from "./aggregate-query.js";
import { encodeChangePosition, parseChangeQuery } from "./change-query.js";
import { encodeCursor, parseListQuery } from "./list-query.js";
import { fieldValue, type RecordFilter } from "../storage/query.js";
import type { CollectionState, IdempotentPut, Store } from "../storage/store.js";
import type {
  AggregateResult,
  ChangeResult,
  CollectionInfo,
  JsonObject,
  JsonValue,
  DeleteOptions,
  ListResult,
  PutOptions,
  RecordEnvelope,
} from "../types.js";
import {
  isPlainObject,
  parseAliasDeclarations,
  parseCollectionName,
  parseDeleteOptions,
  parseFieldDeclarations,
  parsePutOptions,
  parseRecordId,
  preview,
  validateDocument,
} from "../validate.js";

export interface PutOutcome {
  created: boolean;
  record: RecordEnvelope;
}

/** Debug hook for the route a use case pinned. It is not part of the HTTP response. */
export interface CollectionServiceOptions {
  onRoute?: (route: ResolvedRoute) => void;
  /** Called after a successful read or write, and when a derived read falls back. Not part of the HTTP response. */
  observe?: (event: UsageEvent) => void;
}

const SERVICE_OPTION_FIELDS = new Set(["onRoute", "observe"]);

/**
 * Collection use cases shared by HTTP and any later in-process entry point.
 * Transport concerns (paths, headers, status codes) stay in the HTTP layer.
 * Each use case resolves one route and stays on that store, so the collection
 * read and the following put or list share one pinned generation.
 */
export class CollectionService {
  private readonly router: Router;

  private readonly onRoute: ((route: ResolvedRoute) => void) | undefined;

  private readonly observe: ((event: UsageEvent) => void) | undefined;

  constructor(backend: Store | Router, options?: CollectionServiceOptions) {
    const parsed = parseServiceOptions(options);

    if (backend instanceof Router) {
      this.router = backend;
    } else {
      this.router = routerForStore(backend);
    }

    this.onRoute = parsed.onRoute;
    this.observe = parsed.observe;
  }

  async createCollection(
    name: string,
    spec: { fields?: unknown; aliases?: unknown } = {},
  ): Promise<CollectionInfo> {
    const collectionName = parseCollectionName(name);
    const fields = parseFieldDeclarations(spec.fields);
    const aliases = parseAliasDeclarations(spec.aliases, fields);

    const route = this.open("createCollection", collectionName);

    return requireMethod(route, "createCollection")(collectionName, fields, aliases);
  }

  /**
   * The declaration returned by create. `revision` stays on the store.
   */
  async getCollection(name: string): Promise<CollectionInfo> {
    const collectionName = parseCollectionName(name);

    const route = this.open("getCollection", collectionName);
    const collection = await requireMethod(route, "getCollection")(collectionName);

    if (!collection) {
      throw new LamedError("not_found", `Collection "${collectionName}" does not exist.`);
    }

    return collectionPayload(collection);
  }

  async deleteCollection(name: string): Promise<void> {
    const collectionName = parseCollectionName(name);

    const route = this.open("deleteCollection", collectionName);
    const deleted = await requireMethod(route, "deleteCollection")(collectionName);

    if (!deleted) {
      throw new LamedError("not_found", `Collection "${collectionName}" does not exist.`);
    }

    this.observe?.({ kind: "deleteCollection", collection: collectionName });
  }

  async putRecord(
    name: string,
    id: string,
    data: unknown,
    options: PutOptions = {},
  ): Promise<PutOutcome> {
    const putOptions = parsePutOptions(options);
    const collectionName = parseCollectionName(name);
    const recordId = parseRecordId(id);

    const route = this.open("putRecord", collectionName, ["getCollection"]);
    const collection = await this.requireCollection(route, collectionName);

    const document = validateDocument(data, collection.fields);
    const idempotency = idempotentPut(putOptions, recordId, document);

    const written = await requireMethod(route, "putRecord")({
      collection: collectionName,
      id: recordId,
      data: document,
      createOnly: putOptions.createOnly,
      collectionRevision: collection.revision,
      ...(putOptions.ifVersion !== undefined ? { ifVersion: putOptions.ifVersion } : {}),
      ...(idempotency !== undefined ? { idempotency } : {}),
    });

    this.observe?.({ kind: "write", collection: collectionName });

    return written;
  }

  async getRecord(name: string, id: string): Promise<RecordEnvelope> {
    const collectionName = parseCollectionName(name);
    const recordId = parseRecordId(id);

    const route = this.open("getRecord", collectionName, ["getCollection"]);

    await this.requireCollection(route, collectionName);

    const record = await requireMethod(route, "getRecord")(collectionName, recordId);

    if (!record) {
      throw new LamedError(
        "not_found",
        `Record "${recordId}" was not found in collection "${collectionName}".`,
      );
    }

    return record;
  }

  async deleteRecord(name: string, id: string, options?: DeleteOptions): Promise<void> {
    const deleteOptions = parseDeleteOptions(options);
    const collectionName = parseCollectionName(name);
    const recordId = parseRecordId(id);

    const route = this.open("deleteRecord", collectionName, ["getCollection"]);
    const collection = await this.requireCollection(route, collectionName);

    const deleted = await requireMethod(route, "deleteRecord")(collectionName, recordId, {
      ...deleteOptions,
      collectionRevision: collection.revision,
    });

    if (!deleted) {
      throw new LamedError(
        "not_found",
        `Record "${recordId}" was not found in collection "${collectionName}".`,
      );
    }

    this.observe?.({ kind: "write", collection: collectionName });
  }

  /**
   * One page of records. `options` is the wire form: `limit`, `cursor`, `sort`, and `filter`
   * as strings (see `parseListQuery`). Records come back in the sort order and the cursor
   * holds the last position, so nothing is remembered between pages.
   */
  async listRecords(name: string, options?: unknown): Promise<ListResult> {
    const collectionName = parseCollectionName(name);
    const writer = this.pinned("listRecords", collectionName, ["getCollection"]);
    const derived = this.derivedCandidate(writer, "listRecords");

    if (derived !== undefined) {
      try {
        return await this.finishList(derived, writer, collectionName, options);
      } catch (error) {
        if (!(error instanceof RouteFallback)) {
          throw error;
        }

        if (error.refresh) {
          this.observe?.({ kind: "fallback", collection: collectionName });
        }
      }
    }

    return this.finishList(writer, writer, collectionName, options);
  }

  private async finishList(
    route: ResolvedRoute,
    writer: ResolvedRoute,
    collectionName: string,
    options: unknown,
  ): Promise<ListResult> {
    const found = await requireMethod(route, "getCollection")(collectionName);

    if (!found) {
      this.onRoute?.(route);

      throw new LamedError("not_found", `Collection "${collectionName}" does not exist.`);
    }

    const collection = found;
    const query = parseListQuery(options, collection);

    if (route.engineId !== writer.engineId && !representationCovers(route, collection, referencedFields(query.filters, [query.sort.field]), true)) {
      throw new RouteFallback();
    }

    this.onRoute?.(route);

    const page = await requireMethod(route, "listRecords")({
      collection: collectionName,
      collectionRevision: collection.revision,
      filters: query.filters,
      sort: query.sort,
      limit: query.limit,
      ...(query.after !== undefined ? { after: query.after } : {}),
    });

    this.observe?.({
      kind: "list",
      collection: collectionName,
      filters: usageFilters(query.filters),
      sortField: query.sort.field,
    });

    const last = page.records[page.records.length - 1];

    return {
      records: page.records,
      nextCursor:
        page.hasMore && last !== undefined
          ? encodeCursor(collection, query, { id: last.id, value: fieldValue(last, query.sort.field) ?? null })
          : null,
    };
  }

  /**
   * One group of totals. `query` is the wire body: optional `where` (the list filter
   * object) and `aggregates`. The scan is one store call, so it sees one snapshot.
   */
  async aggregateRecords(name: string, query?: unknown): Promise<AggregateResult> {
    const collectionName = parseCollectionName(name);

    parseAggregateBody(query);

    const writer = this.pinned("aggregateRecords", collectionName, ["getCollection"]);
    const derived = this.derivedCandidate(writer, "aggregateRecords");

    if (derived !== undefined) {
      try {
        return await this.finishAggregate(derived, writer, collectionName, query);
      } catch (error) {
        if (!(error instanceof RouteFallback)) {
          throw error;
        }

        if (error.refresh) {
          this.observe?.({ kind: "fallback", collection: collectionName });
        }
      }
    }

    return this.finishAggregate(writer, writer, collectionName, query);
  }

  private async finishAggregate(
    route: ResolvedRoute,
    writer: ResolvedRoute,
    collectionName: string,
    query: unknown,
  ): Promise<AggregateResult> {
    const found = await requireMethod(route, "getCollection")(collectionName);

    if (!found) {
      this.onRoute?.(route);

      throw new LamedError("not_found", `Collection "${collectionName}" does not exist.`);
    }

    const collection = found;
    const parsed = parseAggregateQuery(query, collection);
    const aggregateFields = parsed.aggregates.flatMap((spec) => (spec.field === undefined ? [] : [spec.field]));

    if (route.engineId !== writer.engineId && !representationCovers(route, collection, referencedFields(parsed.filters, aggregateFields), false)) {
      throw new RouteFallback();
    }

    this.onRoute?.(route);

    const result = await requireMethod(route, "aggregateRecords")({
      collection: collectionName,
      collectionRevision: collection.revision,
      filters: parsed.filters,
      aggregates: parsed.aggregates,
    });

    this.observe?.({
      kind: "aggregate",
      collection: collectionName,
      filters: usageFilters(parsed.filters),
      aggregateFields,
    });

    return result;
  }

  /**
   * One page of the committed change log. `options` is the wire form: `after` and `limit`
   * as strings. The page is one store call, so the window and the entries match.
   */
  async listChanges(name: string, options?: unknown): Promise<ChangeResult> {
    const collectionName = parseCollectionName(name);

    const route = this.open("listChanges", collectionName, ["getCollection"]);
    const collection = await this.requireCollection(route, collectionName);
    const query = parseChangeQuery(options, collection);

    const page = await requireMethod(route, "listChanges")({
      collection: collectionName,
      collectionRevision: collection.revision,
      limit: query.limit,
      ...(query.after !== undefined ? { after: query.after } : {}),
    });

    return {
      changes: page.changes.map((change) => ({
        position: encodeChangePosition(collection, change.position),
        type: change.type,
        id: change.id,
        version: change.version,
        time: change.time,
      })),
      nextPosition: encodeChangePosition(collection, page.nextPosition),
    };
  }

  private pinned(operation: EngineOperation, collection: string, also: readonly EngineOperation[]): ResolvedRoute {
    return this.open(operation, collection, also, false);
  }

  /**
   * A derived engine for this pinned generation, or undefined when the writer should serve the use case.
   * Field coverage is checked after that engine returns the collection, and a miss retries the whole use case on the writer.
   */
  private derivedCandidate(
    writer: ResolvedRoute,
    operation: "listRecords" | "aggregateRecords",
  ): ResolvedRoute | undefined {
    const ready = writer.representations.filter((representation) => {
      return (
        representation.collection === writer.collection &&
        representation.appliedPosition !== undefined &&
        representation.manifestVersion !== undefined
      );
    });

    if (ready.length === 0) {
      return undefined;
    }

    const ordered = [...ready].sort((left, right) =>
      operation === "listRecords" ? right.fields.length - left.fields.length : left.fields.length - right.fields.length,
    );

    for (const representation of ordered) {
      const selected = this.router.selectRead(writer, {
        operation,
        schemaVersion: representation.schemaVersion,
        declaredFields: [...representation.fields],
        referencedFields: [...representation.fields],
        needsOrdering: operation === "listRecords",
        fullRecord: operation === "listRecords",
      });

      if (selected.engineId !== writer.engineId && selected.operations.includes("getCollection") && selected.operations.includes(operation)) {
        return selected;
      }
    }

    return undefined;
  }

  private open(
    operation: EngineOperation,
    collection: string,
    also: readonly EngineOperation[] = [],
    notify = true,
  ): ResolvedRoute {
    const route = this.router.resolve({
      operation,
      collection,
      scope: "default",
      consistency: "strong",
    });

    for (const required of [operation, ...also]) {
      if (!route.operations.includes(required)) {
        throw new LamedError("internal", `No qualified route for operation "${required}".`, {
          operation: required,
        });
      }
    }

    if (notify) {
      this.onRoute?.(route);
    }

    return route;
  }

  private async requireCollection(route: ResolvedRoute, name: string): Promise<CollectionState> {
    const collection = await requireMethod(route, "getCollection")(name);

    if (!collection) {
      throw new LamedError("not_found", `Collection "${name}" does not exist.`);
    }

    return collection;
  }
}

function collectionPayload(collection: CollectionState): CollectionInfo {
  const payload: CollectionInfo = {
    name: collection.name,
    fields: collection.fields,
  };

  if (collection.aliases !== undefined && Object.keys(collection.aliases).length > 0) {
    payload.aliases = collection.aliases;
  }

  return payload;
}

function requireMethod<K extends EngineOperation>(
  route: ResolvedRoute,
  operation: K,
): NonNullable<EngineStore[K]> {
  const method = route.store[operation];

  if (!route.operations.includes(operation) || typeof method !== "function") {
    throw new LamedError("internal", `No qualified route for operation "${operation}".`, {
      operation,
    });
  }

  return method.bind(route.store) as NonNullable<EngineStore[K]>;
}

function parseServiceOptions(options: unknown): CollectionServiceOptions {
  if (options === undefined) {
    return {};
  }

  if (!isPlainObject(options)) {
    throw new LamedError("invalid_argument", "Collection service options must be an object.");
  }

  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !SERVICE_OPTION_FIELDS.has(key)) {
      throw new LamedError("invalid_argument", `Unknown service option "${optionName(key)}".`);
    }
  }

  if (options.onRoute !== undefined && typeof options.onRoute !== "function") {
    throw new LamedError("invalid_argument", "onRoute must be a function.", { parameter: "onRoute" });
  }

  if (options.observe !== undefined && typeof options.observe !== "function") {
    throw new LamedError("invalid_argument", "observe must be a function.", { parameter: "observe" });
  }

  const parsed: CollectionServiceOptions = {};

  if (typeof options.onRoute === "function") {
    parsed.onRoute = options.onRoute as (route: ResolvedRoute) => void;
  }

  if (typeof options.observe === "function") {
    parsed.observe = options.observe as (event: UsageEvent) => void;
  }

  return parsed;
}

function representationCovers(
  route: ResolvedRoute,
  collection: CollectionState,
  referenced: readonly string[],
  fullRecord: boolean,
): boolean {
  const representation = route.representations.find((candidate) => {
    return (
      candidate.engine === route.engineId &&
      candidate.collection === collection.name &&
      candidate.schemaVersion === collection.revision &&
      candidate.appliedPosition !== undefined &&
      candidate.manifestVersion !== undefined
    );
  });

  if (representation === undefined) {
    return false;
  }

  const required = new Set<string>();

  if (fullRecord) {
    for (const field of Object.keys(collection.fields)) {
      required.add(field);
    }
  }

  for (const field of referenced) {
    if (field !== "id") {
      required.add(field);
    }
  }

  for (const field of required) {
    if (!representation.fields.includes(field)) {
      return false;
    }
  }

  return true;
}

function referencedFields(filters: readonly RecordFilter[], extra: readonly string[]): string[] {
  const names: string[] = [];

  for (const field of [...filters.map((filter) => filter.field), ...extra]) {
    if (!names.includes(field)) {
      names.push(field);
    }
  }

  return names;
}

function usageFilters(filters: readonly RecordFilter[]): UsageFilter[] {
  return filters.map((filter) => ({
    field: filter.field,
    op: filter.op,
    scalar: typeof filter.value === "string" || (typeof filter.value === "number" && Number.isSafeInteger(filter.value)),
  }));
}

function optionName(key: string | symbol): string {
  if (typeof key === "string") {
    return preview(key);
  }

  return preview(key.description ?? "symbol");
}

function idempotentPut(
  options: { idempotencyKey?: string; createOnly: boolean; ifVersion?: number },
  id: string,
  data: JsonObject,
): IdempotentPut | undefined {
  if (options.idempotencyKey === undefined) {
    return undefined;
  }

  return {
    key: options.idempotencyKey,
    fingerprint: fingerprintRecordWrite({
      id,
      data,
      createOnly: options.createOnly,
      ifVersion: options.ifVersion,
    }),
  };
}

/**
 * Canonical request identity. Object key order is not part of the request.
 * Every option that changes the write belongs in this payload, including ifVersion.
 */
function fingerprintRecordWrite(input: {
  id: string;
  data: JsonObject;
  createOnly: boolean;
  ifVersion: number | undefined;
}): string {
  const payload: JsonObject = {
    id: input.id,
    data: input.data,
    createOnly: input.createOnly,
    ifVersion: input.ifVersion ?? null,
  };

  return stableStringify(payload);
}

function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const parts: string[] = [];

  for (const key of Object.keys(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);

    if (descriptor === undefined || !("value" in descriptor)) {
      throw new LamedError("internal", "Idempotency fingerprint is missing a value.");
    }

    parts.push(`${JSON.stringify(key)}:${stableStringify(descriptor.value as JsonValue)}`);
  }

  return `{${parts.join(",")}}`;
}
