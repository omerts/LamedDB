import { LamedError } from "../errors.js";
import type { PostgresStore } from "../storage/postgres-store.js";
import { isPlainObject, parseCollectionName, preview } from "../validate.js";
import type { AdaptationShape, AdaptationSnapshot } from "./adaptation.js";
import { Catalog, resolveWriter, type ReadRepresentation } from "./catalog.js";
import { EngineRegistry, parseEngineId } from "./registry.js";
import type { UsageEvent, UsageFilter } from "./usage.js";

const FILTER_OPS = new Set(["eq", "ne", "gt", "gte", "lt", "lte", "in", "prefix"]);
const EVENT_FIELDS = new Set(["kind", "collection", "filters", "aggregateFields", "sortField", "engine"]);
const EVENT_KINDS = new Set(["list", "aggregate", "write", "deleteCollection", "fallback"]);
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const OPTION_FIELDS = new Set([
  "registry",
  "catalog",
  "authority",
  "projections",
  "now",
  "windowMs",
  "minShapeCount",
  "cooldownMs",
  "fallbackLimit",
]);

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MIN_SHAPE_COUNT = 3;
const DEFAULT_COOLDOWN_MS = 3_600_000;
const DEFAULT_FALLBACK_LIMIT = 3;

export interface ProjectionControl {
  build(collection: string, fields: readonly string[]): Promise<{ representation: ReadRepresentation; previousVersion?: number }>;
  restore(collection: string, version: number | undefined): Promise<void>;
  retire(collection: string): Promise<void>;
  dropSuperseded?(collection: string, keepVersion: number): Promise<void>;
}

export interface PlannerOptions {
  registry: EngineRegistry;
  catalog: Catalog;
  authority: PostgresStore;
  projections: ProjectionControl;
  now?: () => number;
  /** Length of one evaluation window. A shape must recur in two closed windows. */
  windowMs?: number;
  /** Minimum observations of one shape inside a window. */
  minShapeCount?: number;
  /** Minimum time between planned changes for one collection. */
  cooldownMs?: number;
  /** Derived-read failures in the open window that retire the route. */
  fallbackLimit?: number;
}

interface ShapeState {
  kind: "index" | "scan";
  fields: string[];
  forList: boolean;
  count: number;
  listCount: number;
  aggregateCount: number;
  ops: Set<string>;
  lastListEngine?: string;
  lastAggregateEngine?: string;
}

interface WindowState {
  start: number;
  shapes: Map<string, ShapeState>;
  scanCount: number;
  fallbacks: number;
}

interface CollectionPlan {
  born: number;
  open?: WindowState;
  closed: WindowState[];
  lastChangeAt?: number;
  /** Fallbacks since the last successful projection build. Not cleared when a window rolls. */
  fallbacks: number;
  writesSinceBuild: number;
  lastRefreshWindow?: number;
}

/**
 * Turns repeated query shapes into one physical change at a time.
 * A single equality becomes an index on the write authority. A scan or a range
 * aggregate becomes a DuckDB representation. A request never waits for either build.
 */
export class AdaptivePlanner {
  private readonly catalog: Catalog;

  private readonly authority: PostgresStore;

  private readonly projections: ProjectionControl;

  private readonly now: () => number;

  private readonly windowMs: number;

  private readonly minShapeCount: number;

  private readonly cooldownMs: number;

  private readonly fallbackLimit: number;

  private readonly readEngineId: string | undefined;

  private readonly collections = new Map<string, CollectionPlan>();

  private readonly pendingDeletes = new Map<string, number>();

  private sequence = 0;

  private chain: Promise<void> = Promise.resolve();

  private stopped = false;

  /** The last decision that threw. A failed decision leaves the previous route in place. */
  lastFailure: unknown;

  constructor(options: PlannerOptions) {
    const parsed = parsePlannerOptions(options);

    this.catalog = parsed.catalog;
    this.authority = parsed.authority;
    this.projections = parsed.projections;
    this.now = parsed.now;
    this.windowMs = parsed.windowMs;
    this.minShapeCount = parsed.minShapeCount;
    this.cooldownMs = parsed.cooldownMs;
    this.fallbackLimit = parsed.fallbackLimit;
    this.readEngineId = derivedReadId(parsed.registry);
  }

  /** Record `event` and schedule a decision. The call returns before a projection is built. */
  observe(event: UsageEvent): void {
    this.record(parseUsageEvent(event));

    if (!this.stopped) {
      this.enqueue();
    }
  }

  /** Run a decision now, on the same chain shutdown waits for. */
  async decide(): Promise<void> {
    if (this.stopped) {
      return;
    }

    const run = this.chain.then(async () => {
      if (this.stopped) {
        return;
      }

      await this.evaluate();
    });

    this.chain = run.catch((error: unknown) => {
      this.lastFailure = error;
    });
    await run;
  }

  /** Resolves when scheduled decisions have finished. */
  async idle(): Promise<void> {
    await this.chain;
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.chain;
  }

  private record(event: UsageEvent): void {
    if (event.kind === "deleteCollection") {
      this.pendingDeletes.set(event.collection, ++this.sequence);

      return;
    }

    if (event.kind === "write") {
      const existing = this.collections.get(event.collection);
      const deletedAt = this.pendingDeletes.get(event.collection);

      if (existing !== undefined && (deletedAt === undefined || existing.born > deletedAt)) {
        existing.writesSinceBuild += 1;
      }

      return;
    }

    const now = this.readNow();
    const state = this.freshPlan(event.collection);

    this.roll(state, now);

    const open = state.open;

    if (open === undefined) {
      return;
    }

    if (event.kind === "fallback") {
      state.fallbacks += 1;
      open.fallbacks += 1;

      return;
    }

    const shape = shapeOf(event);

    if (shape === undefined) {
      return;
    }

    let existing = open.shapes.get(shape.key);

    if (existing === undefined) {
      existing = {
        kind: shape.kind,
        fields: shape.fields,
        forList: shape.forList,
        count: 0,
        listCount: 0,
        aggregateCount: 0,
        ops: new Set(),
      };
      open.shapes.set(shape.key, existing);
    }

    existing.count += 1;

    if (event.kind === "list") {
      existing.listCount += 1;
    } else {
      existing.aggregateCount += 1;
    }

    for (const filter of event.filters ?? []) {
      existing.ops.add(filter.op);
    }

    if (event.engine !== undefined) {
      if (event.kind === "list") {
        existing.lastListEngine = event.engine;
      } else {
        existing.lastAggregateEngine = event.engine;
      }
    }

    if (shape.kind === "scan") {
      open.scanCount += 1;
    }
  }

  private enqueue(): void {
    this.chain = this.chain.then(() => this.evaluate()).catch((error: unknown) => {
      this.lastFailure = error;
    });
  }

  private async evaluate(): Promise<void> {
    if (this.stopped) {
      return;
    }

    const now = this.readNow();
    const names = new Set<string>([...this.collections.keys(), ...this.pendingDeletes.keys()]);

    for (const collection of names) {
      const deletedAt = this.pendingDeletes.get(collection);

      if (deletedAt !== undefined) {
        await this.removeRoute(collection);
        this.pendingDeletes.delete(collection);
        const state = this.collections.get(collection);

        if (state === undefined || state.born <= deletedAt) {
          this.collections.delete(collection);
        }

        if (this.collections.get(collection) === undefined) {
          continue;
        }
      }

      const state = this.collections.get(collection);

      if (state === undefined) {
        continue;
      }

      this.roll(state, now);
      await this.consider(collection, state, now);
    }
  }

  private async consider(collection: string, state: CollectionPlan, now: number): Promise<void> {
    if (state.fallbacks >= this.fallbackLimit) {
      await this.removeRoute(collection);
      state.fallbacks = 0;
      state.writesSinceBuild = 0;
      state.open = emptyWindow(now);
      state.closed = [];

      return;
    }

    const current = this.currentRepresentation(collection);
    const windowStart = state.open?.start;

    if (current !== undefined && this.readEngineId !== undefined && (state.fallbacks > 0 || (state.writesSinceBuild > 0 && state.lastRefreshWindow !== windowStart))) {
      await this.activate(collection, [...current.fields]);
      state.fallbacks = 0;
      state.writesSinceBuild = 0;

      if (windowStart !== undefined) {
        state.lastRefreshWindow = windowStart;
      }

      state.lastChangeAt = now;

      return;
    }

    if (state.lastChangeAt !== undefined && now - state.lastChangeAt < this.cooldownMs) {
      return;
    }

    const sustained = this.sustained(state);
    const index = sustained.find((shape) => shape.kind === "index");
    const scans = sustained.filter((shape) => shape.kind === "scan");

    if (index !== undefined) {
      const field = index.fields[0];

      if (field !== undefined && !(await this.authority.hasAdaptiveIndex(collection, field))) {
        const created = await this.authority.ensureAdaptiveIndex(collection, field);

        if (created) {
          state.lastChangeAt = now;

          return;
        }
      }
    }

    if (scans.length > 0 && this.readEngineId !== undefined) {
      const fields = await this.scanFields(collection, scans);

      if (fields === undefined) {
        return;
      }

      if (current === undefined || !sameFields(current.fields, fields)) {
        await this.activate(collection, fields);
        state.lastChangeAt = now;
      }

      return;
    }

    if (this.currentRepresentation(collection) !== undefined && quiet(state)) {
      await this.removeRoute(collection);
      state.lastChangeAt = now;
    }
  }

  private async scanFields(collection: string, scans: readonly ShapeState[]): Promise<string[] | undefined> {
    const stored = await this.authority.getCollection(collection);

    if (stored === null) {
      return undefined;
    }

    const declared = Object.keys(stored.fields).filter((field) => FIELD_NAME.test(field));

    if (declared.length === 0) {
      return undefined;
    }

    if (scans.some((shape) => shape.forList)) {
      return declared;
    }

    const covered = new Set<string>();

    for (const shape of scans) {
      for (const field of shape.fields) {
        if (declared.includes(field)) {
          covered.add(field);
        }
      }
    }

    if (covered.size === 0) {
      return declared;
    }

    return [...covered].sort();
  }

  private async activate(collection: string, fields: readonly string[]): Promise<void> {
    const built = await this.projections.build(collection, fields);

    try {
      this.replaceRepresentation(collection, built.representation);
    } catch (error) {
      await this.projections.restore(collection, built.previousVersion);

      throw error;
    }

    if (built.representation.manifestVersion !== undefined) {
      await this.projections.dropSuperseded?.(collection, built.representation.manifestVersion);
    }
  }

  private async removeRoute(collection: string): Promise<void> {
    if (this.currentRepresentation(collection) === undefined) {
      return;
    }

    await this.projections.retire(collection);
    this.replaceRepresentation(collection, undefined);
  }

  private replaceRepresentation(collection: string, next: ReadRepresentation | undefined): void {
    const engineId = this.readEngineId;
    const kept = this.catalog.current().representations.filter((representation) => {
      return !(representation.collection === collection && representation.engine === engineId);
    });

    if (next !== undefined) {
      kept.push(next);
    }

    const generation = this.catalog.current().generation;

    try {
      this.catalog.publish(generation, { representations: kept });
    } catch (error) {
      if (!(error instanceof LamedError) || error.code !== "precondition_failed") {
        throw error;
      }

      const retry = this.catalog.current().representations.filter((representation) => {
        return !(representation.collection === collection && representation.engine === engineId);
      });

      if (next !== undefined) {
        retry.push(next);
      }

      this.catalog.publish(this.catalog.current().generation, { representations: retry });
    }
  }

  private currentRepresentation(collection: string): ReadRepresentation | undefined {
    return this.catalog.current().representations.find((representation) => {
      return representation.collection === collection && representation.engine === this.readEngineId;
    });
  }

  private sustained(state: CollectionPlan): ShapeState[] {
    const [first, second] = state.closed;

    if (first === undefined || second === undefined) {
      return [];
    }

    const shapes: ShapeState[] = [];

    for (const [key, shape] of first.shapes) {
      const other = second.shapes.get(key);

      if (other === undefined || shape.count < this.minShapeCount || other.count < this.minShapeCount) {
        continue;
      }

      shapes.push(shape);
    }

    return shapes;
  }

  private freshPlan(collection: string): CollectionPlan {
    const deletedAt = this.pendingDeletes.get(collection);
    const existing = this.collections.get(collection);

    if (existing !== undefined && (deletedAt === undefined || existing.born > deletedAt)) {
      return existing;
    }

    const created: CollectionPlan = { born: ++this.sequence, closed: [], fallbacks: 0, writesSinceBuild: 0 };

    this.collections.set(collection, created);

    return created;
  }

  private roll(state: CollectionPlan, now: number): void {
    if (state.open === undefined) {
      state.open = emptyWindow(now);

      return;
    }

    const rolled = rolledWindows(state.open, state.closed, now, this.windowMs);

    state.open = rolled.open;
    state.closed = rolled.closed;
  }

  /**
   * What the planner has learned, read without changing it. It does not roll windows,
   * wait for a decision, or touch the clock beyond one read.
   */
  async snapshot(): Promise<AdaptationSnapshot> {
    const now = this.readNow();
    const generation = this.catalog.current();
    const indexes = (typeof this.authority.listAdaptiveIndexes === "function" ? await this.authority.listAdaptiveIndexes() : [])
      .map((index) => ({ collection: index.collection, field: index.field }))
      .sort((a, b) => compareText(a.collection, b.collection) || compareText(a.field, b.field));
    const representations = generation.representations
      .map((representation) => ({
        collection: representation.collection,
        fields: [...representation.fields],
        engine: representation.engine,
      }))
      .sort((a, b) => compareText(a.collection, b.collection) || compareText(a.engine, b.engine));
    const shapes: AdaptationShape[] = [];
    const schemas = new Map<string, { revision: number; fields: Readonly<Record<string, unknown>> } | null>();

    for (const [collection, state] of this.collections) {
      const deletedAt = this.pendingDeletes.get(collection);

      if (deletedAt !== undefined && state.born <= deletedAt) {
        continue;
      }

      const windows =
        state.open === undefined
          ? { open: undefined, closed: state.closed }
          : rolledWindows(state.open, state.closed, now, this.windowMs);
      const ordered = [...(windows.open === undefined ? [] : [windows.open]), ...windows.closed.slice().reverse()];
      const keys = new Set<string>();

      for (const window of ordered) {
        for (const key of window.shapes.keys()) {
          keys.add(key);
        }
      }

      for (const key of keys) {
        for (const kind of ["list", "aggregate"] as const) {
          const count = (window: WindowState | undefined): number => {
            const shape = window?.shapes.get(key);

            return shape === undefined ? 0 : kind === "list" ? shape.listCount : shape.aggregateCount;
          };
          const open = count(windows.open);
          const closed = windows.closed.map(count);

          if (open === 0 && closed.every((value) => value === 0)) {
            continue;
          }

          const ops = new Set<string>();
          let first: ShapeState | undefined;
          let served: string | undefined;

          for (const window of ordered) {
            const shape = window.shapes.get(key);

            if (shape === undefined || count(window) === 0) {
              continue;
            }

            first ??= shape;
            served ??= kind === "list" ? shape.lastListEngine : shape.lastAggregateEngine;

            for (const op of shape.ops) {
              ops.add(op);
            }
          }

          if (first === undefined) {
            continue;
          }

          const entry: AdaptationShape = {
            collection,
            kind,
            plan: first.kind,
            fields: [...first.fields],
            ops: [...ops].sort(compareText),
            windows: { open, closed },
            catalogEngine: await this.catalogEngine(generation, collection, first.fields, kind, schemas),
          };

          if (served !== undefined) {
            entry.lastServedBy = served;
          }

          shapes.push(entry);
        }
      }
    }

    shapes.sort(
      (a, b) =>
        compareText(a.collection, b.collection) ||
        compareText(a.kind, b.kind) ||
        compareText(a.plan, b.plan) ||
        compareText(a.fields.join(","), b.fields.join(",")),
    );

    return { active: true, shapes, indexes, representations };
  }

  private async catalogEngine(
    generation: ReturnType<Catalog["current"]>,
    collection: string,
    fields: readonly string[],
    kind: "list" | "aggregate",
    schemas: Map<string, { revision: number; fields: Readonly<Record<string, unknown>> } | null>,
  ): Promise<string> {
    const writer = resolveWriter(generation, collection).writer;
    const readId = this.readEngineId;

    if (readId === undefined) {
      return writer;
    }

    if (kind === "list") {
      return this.listCatalogEngine(generation, collection, fields, readId, writer, schemas);
    }

    const covering = generation.representations.some((representation) => {
      return (
        representation.collection === collection &&
        representation.engine === readId &&
        fields.every((field) => representation.fields.includes(field))
      );
    });

    return covering ? readId : writer;
  }

  /**
   * The engine a full-record list of this shape is routed to.
   * The same checks as `representationCovers`: the first ready representation
   * for the derived read must match the collection revision and cover every
   * declared field. Otherwise the list stays on the writer.
   */
  private async listCatalogEngine(
    generation: ReturnType<Catalog["current"]>,
    collection: string,
    fields: readonly string[],
    readId: string,
    writer: string,
    schemas: Map<string, { revision: number; fields: Readonly<Record<string, unknown>> } | null>,
  ): Promise<string> {
    const published = generation.representations.some((representation) => {
      return representation.collection === collection && representation.engine === readId;
    });

    if (!published) {
      return writer;
    }

    const schema = await this.collectionSchema(collection, schemas);

    if (schema === null) {
      return writer;
    }

    const representation = generation.representations.find((candidate) => {
      return (
        candidate.engine === readId &&
        candidate.collection === collection &&
        candidate.schemaVersion === schema.revision &&
        candidate.appliedPosition !== undefined &&
        candidate.manifestVersion !== undefined
      );
    });

    if (representation === undefined) {
      return writer;
    }

    const required = new Set<string>(Object.keys(schema.fields));

    for (const field of fields) {
      if (field !== "id") {
        required.add(field);
      }
    }

    for (const field of required) {
      if (!representation.fields.includes(field)) {
        return writer;
      }
    }

    return readId;
  }

  private async collectionSchema(
    collection: string,
    schemas: Map<string, { revision: number; fields: Readonly<Record<string, unknown>> } | null>,
  ): Promise<{ revision: number; fields: Readonly<Record<string, unknown>> } | null> {
    const cached = schemas.get(collection);

    if (cached !== undefined) {
      return cached;
    }

    const stored = await this.authority.getCollection(collection);
    const schema = stored === null ? null : { revision: stored.revision, fields: stored.fields };

    schemas.set(collection, schema);

    return schema;
  }

  private readNow(): number {
    const now = this.now();

    if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
      throw new LamedError("internal", "Clock must return a non-negative safe integer timestamp in milliseconds.");
    }

    return now;
  }
}

/** The windows after time reaches `now`. Pure: the inputs are not changed. */
function rolledWindows(
  open: WindowState,
  closed: readonly WindowState[],
  now: number,
  windowMs: number,
): { open: WindowState; closed: WindowState[] } {
  if (now < open.start || now - open.start < windowMs) {
    return { open, closed: [...closed] };
  }

  const steps = Math.floor((now - open.start) / windowMs);
  const next = [...closed, open];
  const blanks = Math.min(steps - 1, 2);

  for (let step = 1; step <= blanks; step += 1) {
    next.push(emptyWindow(open.start + step * windowMs));
  }

  while (next.length > 2) {
    next.shift();
  }

  return { open: emptyWindow(open.start + steps * windowMs), closed: next };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function quiet(state: CollectionPlan): boolean {
  if (state.closed.length < 2) {
    return false;
  }

  if (state.closed.some((window) => window.scanCount > 0)) {
    return false;
  }

  return (state.open?.scanCount ?? 0) === 0;
}

function emptyWindow(start: number): WindowState {
  return { start, shapes: new Map(), scanCount: 0, fallbacks: 0 };
}

function sameFields(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const sorted = [...right].sort();

  return [...left].sort().every((field, index) => field === sorted[index]);
}

function shapeOf(event: UsageEvent): { key: string; kind: "index" | "scan"; fields: string[]; forList: boolean } | undefined {
  if (event.kind !== "list" && event.kind !== "aggregate") {
    return undefined;
  }

  const filters = event.filters ?? [];
  const only = filters[0];
  const singleEquality = filters.length === 1 && only !== undefined && only.op === "eq" && only.scalar && only.field !== "id";

  if (singleEquality && only !== undefined) {
    return { key: `index:${only.field}`, kind: "index", fields: [only.field], forList: event.kind === "list" };
  }

  if (event.kind === "list" && filters.length === 0) {
    return undefined;
  }

  const fields = new Set<string>();

  for (const filter of filters) {
    if (filter.field !== "id") {
      fields.add(filter.field);
    }
  }

  for (const field of event.aggregateFields ?? []) {
    if (field !== "id") {
      fields.add(field);
    }
  }

  const covered = [...fields].sort();

  return { key: `scan:${covered.join(",")}`, kind: "scan", fields: covered, forList: event.kind === "list" };
}

function derivedReadId(registry: EngineRegistry): string | undefined {
  const found = registry.list().find((engine) => {
    const descriptor = engine.descriptor;

    return (
      descriptor.kind === "duckdb" &&
      descriptor.roles.includes("derived-read") &&
      descriptor.exactness === "exact" &&
      descriptor.operations.includes("listRecords") &&
      descriptor.operations.includes("aggregateRecords")
    );
  });

  return found?.id;
}

function parsePlannerOptions(options: unknown): {
  registry: EngineRegistry;
  catalog: Catalog;
  authority: PostgresStore;
  projections: ProjectionControl;
  now: () => number;
  windowMs: number;
  minShapeCount: number;
  cooldownMs: number;
  fallbackLimit: number;
} {
  if (!isPlainObject(options)) {
    throw new LamedError("invalid_argument", "Planner options must be an object.");
  }

  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !OPTION_FIELDS.has(key)) {
      throw new LamedError("invalid_argument", `Unknown planner option "${optionName(key)}".`);
    }
  }

  if (!(options.registry instanceof EngineRegistry)) {
    throw new LamedError("invalid_argument", "Planner requires an EngineRegistry.", { parameter: "registry" });
  }

  if (!(options.catalog instanceof Catalog)) {
    throw new LamedError("invalid_argument", "Planner requires a Catalog.", { parameter: "catalog" });
  }

  if (!options.catalog.usesRegistry(options.registry)) {
    throw new LamedError("invalid_argument", "Planner catalog must use the same registry.");
  }

  if (options.authority === null || typeof options.authority !== "object") {
    throw new LamedError("invalid_argument", "Planner requires a PostgresStore.", { parameter: "authority" });
  }

  const authority = options.authority as PostgresStore;

  if (typeof authority.ensureAdaptiveIndex !== "function" || typeof authority.readSnapshot !== "function") {
    throw new LamedError("invalid_argument", "Planner requires a PostgresStore.", { parameter: "authority" });
  }

  const projections = options.projections;

  if (
    projections === null ||
    typeof projections !== "object" ||
    typeof (projections as ProjectionControl).build !== "function" ||
    typeof (projections as ProjectionControl).restore !== "function" ||
    typeof (projections as ProjectionControl).retire !== "function"
  ) {
    throw new LamedError("invalid_argument", "Planner projections must build and retire representations.", {
      parameter: "projections",
    });
  }

  const now = options.now === undefined ? Date.now : options.now;

  if (typeof now !== "function") {
    throw new LamedError("invalid_argument", "now must be a function.", { parameter: "now" });
  }

  return {
    registry: options.registry,
    catalog: options.catalog,
    authority,
    projections: projections as ProjectionControl,
    now: now as () => number,
    windowMs: positive("windowMs", options.windowMs, DEFAULT_WINDOW_MS),
    minShapeCount: positive("minShapeCount", options.minShapeCount, DEFAULT_MIN_SHAPE_COUNT),
    cooldownMs: positive("cooldownMs", options.cooldownMs, DEFAULT_COOLDOWN_MS),
    fallbackLimit: positive("fallbackLimit", options.fallbackLimit, DEFAULT_FALLBACK_LIMIT),
  };
}

function parseUsageEvent(event: unknown): UsageEvent {
  if (!isPlainObject(event)) {
    throw new LamedError("invalid_argument", "Usage event must be an object.");
  }

  for (const key of Reflect.ownKeys(event)) {
    if (typeof key !== "string" || !EVENT_FIELDS.has(key)) {
      throw new LamedError("invalid_argument", `Unknown usage field "${optionName(key)}".`);
    }
  }

  if (typeof event.kind !== "string" || !EVENT_KINDS.has(event.kind)) {
    throw new LamedError("invalid_argument", "Usage event kind is not recognized.", { parameter: "kind" });
  }

  const parsed: UsageEvent = {
    kind: event.kind as UsageEvent["kind"],
    collection: parseCollectionName(event.collection),
  };

  if (event.filters !== undefined) {
    parsed.filters = parseFilters(event.filters);
  }

  if (event.aggregateFields !== undefined) {
    parsed.aggregateFields = parseNameList(event.aggregateFields, "aggregateFields");
  }

  if (event.sortField !== undefined) {
    if (typeof event.sortField !== "string" || (event.sortField !== "id" && !FIELD_NAME.test(event.sortField))) {
      throw new LamedError("invalid_argument", "sortField must be a field name.", { parameter: "sortField" });
    }

    parsed.sortField = event.sortField;
  }

  if (event.engine !== undefined) {
    parsed.engine = parseEngineId(event.engine);
  }

  return parsed;
}

function parseFilters(value: unknown): UsageFilter[] {
  if (!Array.isArray(value)) {
    throw new LamedError("invalid_argument", "filters must be an array.", { parameter: "filters" });
  }

  const filters: UsageFilter[] = [];

  for (const entry of value) {
    if (!isPlainObject(entry)) {
      throw new LamedError("invalid_argument", "filters must contain objects.", { parameter: "filters" });
    }

    for (const key of Reflect.ownKeys(entry)) {
      if (typeof key !== "string" || (key !== "field" && key !== "op" && key !== "scalar")) {
        throw new LamedError("invalid_argument", `Unknown filter field "${optionName(key)}".`);
      }
    }

    if (typeof entry.field !== "string" || (entry.field !== "id" && !FIELD_NAME.test(entry.field))) {
      throw new LamedError("invalid_argument", "Filter field must be a field name.", { parameter: "filters" });
    }

    if (typeof entry.op !== "string" || !FILTER_OPS.has(entry.op)) {
      throw new LamedError("invalid_argument", "Filter operator is not supported.", { parameter: "filters" });
    }

    if (typeof entry.scalar !== "boolean") {
      throw new LamedError("invalid_argument", "Filter scalar must be a boolean.", { parameter: "filters" });
    }

    filters.push({ field: entry.field, op: entry.op as UsageFilter["op"], scalar: entry.scalar });
  }

  return filters;
}

function parseNameList(value: unknown, parameter: string): string[] {
  if (!Array.isArray(value)) {
    throw new LamedError("invalid_argument", `${parameter} must be an array.`, { parameter });
  }

  const names: string[] = [];

  for (const entry of value) {
    if (typeof entry !== "string" || (entry !== "id" && !FIELD_NAME.test(entry))) {
      throw new LamedError("invalid_argument", `${parameter} must contain field names.`, { parameter });
    }

    if (!names.includes(entry)) {
      names.push(entry);
    }
  }

  return names;
}

function positive(parameter: string, value: unknown, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LamedError("invalid_argument", `${parameter} must be a positive safe integer.`, { parameter });
  }

  return value;
}

function optionName(key: string | symbol): string {
  if (typeof key === "string") {
    return preview(key);
  }

  return preview(key.description ?? "symbol");
}
