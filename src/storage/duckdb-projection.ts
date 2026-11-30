import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";

import type { ReadRepresentation } from "../engine/catalog.js";
import { parseEngineId } from "../engine/registry.js";
import { RouteFallback } from "../engine/route-fallback.js";
import { LamedError } from "../errors.js";
import { compareRecords, computeAggregates, isAfter, matchesFilters } from "./query.js";
import { PostgresStore } from "./postgres-store.js";
import type {
  AggregateRecordsInput,
  AggregateRecordsResult,
  CollectionState,
  ListRecordsInput,
  ListRecordsResult,
} from "./store.js";
import type { AggregateGroup, FieldMap, FieldType, JsonObject, JsonValue, RecordEnvelope } from "../types.js";
import type { AggregateSpec, RecordFilter } from "./query.js";
import { parseCollectionName } from "../validate.js";

const PROJECTION_OPTIONS = new Set(["engineId", "maxTailKeys", "maxTailBytes"]);
const DEFAULT_MAX_TAIL_KEYS = 1024;
const DEFAULT_MAX_TAIL_BYTES = 8 * 1024 * 1024;
const SOURCE_GENERATION = 1;

interface ProjectionManifest {
  collection: string;
  schemaVersion: number;
  sourceGeneration: number;
  appliedPosition: string;
  manifestVersion: number;
  fields: readonly string[];
  file: string;
  /** Identity of the PostgreSQL database this snapshot was built from. */
  databaseId: string;
}

export interface BuiltProjection {
  representation: ReadRepresentation;
  /** Manifest version that was current before this build. Absent when this is the first. */
  previousVersion?: number;
}

export interface DuckDbProjectionOptions {
  /** Registered engine id written into each representation. */
  engineId?: string;
  maxTailKeys?: number;
  maxTailBytes?: number;
}

/**
 * Derived read over immutable Parquet files.
 * PostgreSQL remains the write authority. A read scans the files, then reconciles
 * keys changed after the manifest position from one PostgreSQL snapshot.
 */
export class DuckDbProjection {
  private readonly directory: string;

  private readonly authority: PostgresStore;

  private readonly instance: DuckDBInstance;

  private readonly writer: DuckDBConnection;

  private readonly reader: DuckDBConnection;

  private readonly engineId: string;

  private readonly databaseId: string;

  private readonly maxTailKeys: number;

  private readonly maxTailBytes: number;

  private writeGate: Promise<void> = Promise.resolve();

  private readGate: Promise<void> = Promise.resolve();

  private currentCache: Map<string, number> | undefined;

  private readonly manifestCache = new Map<string, ProjectionManifest>();

  private readonly readers = new Map<string, number>();

  private pendingRemovals: string[] = [];

  private constructor(
    directory: string,
    authority: PostgresStore,
    instance: DuckDBInstance,
    writer: DuckDBConnection,
    reader: DuckDBConnection,
    engineId: string,
    databaseId: string,
    maxTailKeys: number,
    maxTailBytes: number,
  ) {
    this.directory = directory;
    this.authority = authority;
    this.instance = instance;
    this.writer = writer;
    this.reader = reader;
    this.engineId = engineId;
    this.databaseId = databaseId;
    this.maxTailKeys = maxTailKeys;
    this.maxTailBytes = maxTailBytes;
  }

  static async open(
    directory: string,
    authority: PostgresStore,
    options: DuckDbProjectionOptions = {},
  ): Promise<DuckDbProjection> {
    if (typeof directory !== "string" || directory.trim() === "" || directory.includes("\0")) {
      throw new LamedError("invalid_argument", "Projection directory must be a non-empty string.", {
        parameter: "directory",
      });
    }

    if (!(authority instanceof PostgresStore)) {
      throw new LamedError("invalid_argument", "Projection authority must be a PostgresStore.");
    }

    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new LamedError("invalid_argument", "Projection options must be an object.", { parameter: "options" });
    }

    for (const key of Reflect.ownKeys(options)) {
      if (typeof key !== "string" || !PROJECTION_OPTIONS.has(key)) {
        throw new LamedError("invalid_argument", `Unknown projection option "${String(key)}".`);
      }
    }

    const engineId = parseEngineId(options.engineId ?? "duckdb");
    const maxTailKeys = options.maxTailKeys ?? DEFAULT_MAX_TAIL_KEYS;
    const maxTailBytes = options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES;

    if (!Number.isSafeInteger(maxTailKeys) || maxTailKeys < 1) {
      throw new LamedError("invalid_argument", "maxTailKeys must be a positive safe integer.", {
        parameter: "maxTailKeys",
      });
    }

    if (!Number.isSafeInteger(maxTailBytes) || maxTailBytes < 1) {
      throw new LamedError("invalid_argument", "maxTailBytes must be a positive safe integer.", {
        parameter: "maxTailBytes",
      });
    }

    await mkdir(directory, { recursive: true, mode: 0o700 });

    const databaseId = await authority.databaseId();
    const instance = await DuckDBInstance.create(":memory:");
    const writer = await instance.connect();
    const reader = await instance.connect();

    return new DuckDbProjection(
      resolve(directory),
      authority,
      instance,
      writer,
      reader,
      engineId,
      databaseId,
      maxTailKeys,
      maxTailBytes,
    );
  }

  /**
   * Write a new immutable file list for `collection` and make it current.
   * The caller publishes the returned representation. On a failed publish, call `restore`.
   */
  async build(collection: string, fields: readonly string[]): Promise<BuiltProjection> {
    const name = parseCollectionName(collection);
    const covered = parseCoveredFields(fields);
    const snapshot = await this.authority.readSnapshot(name);

    for (const field of covered) {
      if (!Object.hasOwn(snapshot.fields, field)) {
        throw new LamedError("invalid_argument", `Field "${field}" is not declared on "${name}".`, {
          parameter: "fields",
          field,
        });
      }
    }

    return this.withWrite(async () => {
      const previous = await this.currentVersion(name);
      const version = nextVersion(previous);
      const dir = this.manifestDir(name, version);
      const parquet = join(dir, "records.parquet");

      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.writeParquet(snapshot.records, parquet);

      const manifest: ProjectionManifest = {
        collection: name,
        schemaVersion: snapshot.revision,
        sourceGeneration: SOURCE_GENERATION,
        appliedPosition: String(snapshot.head),
        manifestVersion: version,
        fields: covered,
        file: "records.parquet",
        databaseId: this.databaseId,
      };

      await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
      await this.writeCurrent(name, version);

      const built: BuiltProjection = { representation: toRepresentation(this.engineId, manifest) };

      if (previous !== undefined) {
        built.previousVersion = previous;
      }

      return built;
    });
  }

  /** Point the collection back at `version`, or drop it from the current list when `version` is absent. */
  async restore(collection: string, version: number | undefined): Promise<void> {
    const name = parseCollectionName(collection);

    await this.withWrite(async () => {
      await this.writeCurrent(name, version);
    });
  }

  async retire(collection: string): Promise<void> {
    const name = parseCollectionName(collection);

    await this.withWrite(async () => {
      await this.writeCurrent(name, undefined);
      this.queueRemoval(resolve(this.directory, name));
    });
    await this.sweep();
  }

  /** Delete snapshot versions other than `keepVersion` once no read is using them. */
  async dropSuperseded(collection: string, keepVersion: number): Promise<void> {
    const name = parseCollectionName(collection);
    const root = resolve(this.directory, name);
    let entries: string[];

    try {
      entries = await readdir(root);
    } catch (error) {
      if (isNotFound(error)) {
        return;
      }

      throw error;
    }

    for (const entry of entries) {
      if (!/^[1-9][0-9]*$/.test(entry) || Number(entry) === keepVersion) {
        continue;
      }

      this.queueRemoval(resolve(root, entry));
    }

    await this.sweep();
  }

  /** Representations whose current manifest and Parquet file are readable. */
  async loadRepresentations(): Promise<ReadRepresentation[]> {
    const current = await this.readCurrent();
    const loaded: ReadRepresentation[] = [];

    for (const [collection, version] of current) {
      const manifest = await this.readManifest(collection, version);

      if (manifest === undefined) {
        continue;
      }

      loaded.push(toRepresentation(this.engineId, manifest));
    }

    return loaded;
  }

  async getCollection(name: string): Promise<CollectionState | null> {
    const collection = parseCollectionName(name);
    let manifest: ProjectionManifest | undefined;

    try {
      manifest = await this.currentManifest(collection);
    } catch (error) {
      if (error instanceof LamedError) {
        throw error;
      }

      throw new RouteFallback(true);
    }

    if (manifest === undefined || manifest.databaseId !== this.databaseId) {
      throw new RouteFallback(true);
    }

    const live = await this.authority.getCollection(collection);

    if (live === null || live.revision !== manifest.schemaVersion) {
      throw new RouteFallback(true);
    }

    return live;
  }

  async listRecords(input: ListRecordsInput): Promise<ListRecordsResult> {
    const prepared = await this.readContext(input.collection, input.collectionRevision);

    try {
      if (prepared.keys.length === 0 && input.after === undefined && Number.isSafeInteger(input.limit) && input.limit > 0) {
        const page = await this.withRead(() =>
          this.readFiltered(prepared.file, input.filters, [], {
            sort: input.sort,
            limit: input.limit + 1,
            fields: prepared.fields,
          }),
        );
        const matching = page.filter((record) => matchesFilters(record, input.filters));

        if (matching.length === page.length) {
          return {
            records: matching.slice(0, input.limit).map(cloneRecord),
            hasMore: matching.length > input.limit,
          };
        }
      }

      const records = await this.reconcilePrepared(prepared, input.filters);
      const matching = records.filter((record) => matchesFilters(record, input.filters));

      matching.sort((left, right) => compareRecords(left, right, input.sort));

      const after = input.after;
      const remaining = after === undefined ? matching : matching.filter((record) => isAfter(record, after, input.sort));

      return {
        records: remaining.slice(0, input.limit).map(cloneRecord),
        hasMore: remaining.length > input.limit,
      };
    } finally {
      await prepared.release();
    }
  }

  async aggregateRecords(input: AggregateRecordsInput): Promise<AggregateRecordsResult> {
    const prepared = await this.readContext(input.collection, input.collectionRevision);

    try {
      const tailRecords = prepared.keys.flatMap((key) => (key.record === null ? [] : [key.record]));
      const tail = computeAggregates(tailRecords, input.filters, input.aggregates);
      let scanned: SqlAggregate;

      try {
        scanned = await this.withRead(() =>
          this.readAggregate(
            prepared.file,
            input.filters,
            prepared.keys.map((key) => key.id),
            input.aggregates,
            prepared.fields,
          ),
        );
      } catch (error) {
        if (error instanceof RouteFallback) {
          throw error;
        }

        throw new RouteFallback(true);
      }

      return { groups: [mergeAggregateGroup(scanned, tail, input.aggregates, prepared.fields)] };
    } finally {
      await prepared.release();
    }
  }

  async close(): Promise<void> {
    await this.readGate;
    await this.withWrite(async () => {
      this.writer.closeSync();
      this.reader.closeSync();
      this.instance.closeSync();
    });
  }

  private async readContext(
    collection: string,
    collectionRevision: number,
  ): Promise<{
    file: string;
    fields: FieldMap;
    keys: { id: string; record: RecordEnvelope | null }[];
    release: () => Promise<void>;
  }> {
    const name = parseCollectionName(collection);

    if (!Number.isSafeInteger(collectionRevision) || collectionRevision < 0) {
      throw new LamedError("invalid_argument", "Collection revision must be a non-negative safe integer.");
    }

    let manifest: ProjectionManifest | undefined;

    try {
      manifest = await this.currentManifest(name);
    } catch (error) {
      if (error instanceof RouteFallback || error instanceof LamedError) {
        throw error;
      }

      throw new RouteFallback(true);
    }

    if (manifest === undefined || manifest.schemaVersion !== collectionRevision || manifest.databaseId !== this.databaseId) {
      throw new RouteFallback(true);
    }

    const applied = Number(manifest.appliedPosition);

    if (!Number.isSafeInteger(applied) || applied < 0) {
      throw new RouteFallback(true);
    }

    const file = this.parquetPath(manifest);

    this.hold(file);

    try {
      let tail;

      try {
        tail = await this.authority.readChangeTail(name, collectionRevision, applied, {
          maxKeys: this.maxTailKeys,
          maxBytes: this.maxTailBytes,
        });
      } catch (error) {
        if (error instanceof LamedError && (error.code === "position_expired" || error.code === "invalid_argument")) {
          throw new RouteFallback(true);
        }

        throw error;
      }

      if (tail.status === "over-budget") {
        throw new RouteFallback(true);
      }

      const live = await this.authority.getCollection(name);

      if (live === null || live.revision !== collectionRevision) {
        throw new RouteFallback(true);
      }

      return {
        file,
        fields: live.fields,
        keys: tail.keys,
        release: async () => {
          this.release(file);
          await this.sweep();
        },
      };
    } catch (error) {
      this.release(file);
      await this.sweep();

      throw error;
    }
  }

  private async reconcilePrepared(
    prepared: { file: string; keys: { id: string; record: RecordEnvelope | null }[] },
    filters: readonly RecordFilter[],
  ): Promise<RecordEnvelope[]> {
    const file = prepared.file;
    const tail = { keys: prepared.keys };
    const changedIds = tail.keys.map((key) => key.id);

    let scanned: RecordEnvelope[];

    try {
      scanned = await this.withRead(async () => this.readFiltered(file, filters, changedIds));
    } catch (error) {
      if (error instanceof RouteFallback) {
        throw error;
      }

      throw new RouteFallback(true);
    }

    const byId = new Map(scanned.filter((record) => !changedIds.includes(record.id)).map((record) => [record.id, record]));

    for (const key of tail.keys) {
      if (key.record === null) {
        byId.delete(key.id);
      } else {
        byId.set(key.id, key.record);
      }
    }

    return [...byId.values()];
  }

  private async currentManifest(collection: string): Promise<ProjectionManifest | undefined> {
    const version = await this.currentVersion(collection);

    if (version === undefined) {
      return undefined;
    }

    return this.readManifest(collection, version);
  }

  private async currentVersion(collection: string): Promise<number | undefined> {
    const current = await this.readCurrent();

    return current.get(collection);
  }

  private async readCurrent(): Promise<Map<string, number>> {
    if (this.currentCache !== undefined) {
      return new Map(this.currentCache);
    }

    const file = join(this.directory, "current.json");
    let text: string;

    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return new Map();
      }

      throw error;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      return new Map();
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Map();
    }

    const current = new Map<string, number>();

    for (const [key, value] of Object.entries(parsed)) {
      if (!isCollectionName(key) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        return new Map();
      }

      current.set(key, value);
    }

    this.currentCache = new Map(current);

    return new Map(current);
  }

  private async writeCurrent(collection: string, version: number | undefined): Promise<void> {
    const current = await this.readCurrent();

    if (version === undefined) {
      current.delete(collection);
    } else {
      current.set(collection, version);
    }

    const body: Record<string, number> = {};

    for (const [name, manifestVersion] of current) {
      body[name] = manifestVersion;
    }

    const file = join(this.directory, "current.json");
    const temporary = join(this.directory, `current.${process.pid}.json`);

    await writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    await rename(temporary, file);
    this.currentCache = new Map(current);
    this.manifestCache.clear();
  }

  private async readManifest(collection: string, version: number): Promise<ProjectionManifest | undefined> {
    const cached = this.manifestCache.get(`${collection}/${version}`);

    if (cached !== undefined) {
      return cached;
    }

    let text: string;

    try {
      text = await readFile(join(this.manifestDir(collection, version), "manifest.json"), "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }

      throw error;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }

    const manifest = parseManifest(parsed, collection, version, this.databaseId);

    if (manifest !== undefined) {
      this.manifestCache.set(`${collection}/${version}`, manifest);
    }

    return manifest;
  }

  private manifestDir(collection: string, version: number): string {
    const dir = resolve(this.directory, collection, String(version));
    const root = resolve(this.directory);

    if (dir !== root && !dir.startsWith(`${root}${sep}`)) {
      throw new LamedError("internal", "Projection path escaped its directory.");
    }

    return dir;
  }

  private parquetPath(manifest: ProjectionManifest): string {
    if (manifest.file !== "records.parquet") {
      throw new RouteFallback(true);
    }

    return join(this.manifestDir(manifest.collection, manifest.manifestVersion), manifest.file);
  }

  private async writeParquet(records: readonly RecordEnvelope[], file: string): Promise<void> {
    await this.writer.run("DROP TABLE IF EXISTS lamed_snapshot");
    await this.writer.run("CREATE TABLE lamed_snapshot (id VARCHAR, version BIGINT, data VARCHAR)");

    if (records.length > 0) {
      const jsonFile = `${file}.rows.json`;
      const lines = records
        .map((record) =>
          JSON.stringify({ id: record.id, version: String(record.version), data: JSON.stringify(record.data) }),
        )
        .join("\n");

      await writeFile(jsonFile, lines, { mode: 0o600 });

      try {
        await this.writer.run(
          `INSERT INTO lamed_snapshot SELECT id, CAST(version AS BIGINT), data FROM read_json_auto(${sqlLiteral(jsonFile)})`,
        );
      } finally {
        await rm(jsonFile, { force: true });
      }
    }

    await this.writer.run(`COPY lamed_snapshot TO ${sqlLiteral(file)} (FORMAT PARQUET)`);
    await this.writer.run("DROP TABLE lamed_snapshot");
  }

  private async readFiltered(
    file: string,
    filters: readonly RecordFilter[],
    excludeIds: readonly string[],
    page?: { sort: ListRecordsInput["sort"]; limit: number; fields: FieldMap },
  ): Promise<RecordEnvelope[]> {
    const params: (string | number)[] = [];
    const where = sqlWhere(filters, excludeIds, params);
    const order = page === undefined ? "" : ` ORDER BY ${sqlOrder(page.sort, page.fields)} LIMIT ${page.limit}`;
    const reader = await this.reader.runAndReadAll(
      `SELECT id, version, data FROM read_parquet(${sqlLiteral(file)}) WHERE ${where}${order}`,
      params,
    );
    return rowsToRecords(reader.getRowObjectsJson());
  }

  private async readAggregate(
    file: string,
    filters: readonly RecordFilter[],
    excludeIds: readonly string[],
    aggregates: readonly AggregateSpec[],
    fields: FieldMap,
  ): Promise<SqlAggregate> {
    const params: (string | number)[] = [];
    const where = sqlWhere(filters, excludeIds, params);
    const selected = aggregates
      .map((spec, index) => `${sqlAggregateValue(spec, fields)} AS a${index}`)
      .join(", ");
    const reader = await this.reader.runAndReadAll(
      `SELECT ${selected} FROM read_parquet(${sqlLiteral(file)}) WHERE ${where}`,
      params,
    );
    const row = reader.getRowObjectsJson()[0];

    if (row === undefined) {
      throw new RouteFallback(true);
    }

    const values = aggregates.map((spec, index) => readSqlAggregate(row[`a${index}`], spec));

    return { values };
  }

  private async withWrite<T>(run: () => Promise<T>): Promise<T> {
    return this.queue(this.writeGate, (next) => {
      this.writeGate = next;
    }, run);
  }

  private async withRead<T>(run: () => Promise<T>): Promise<T> {
    return this.queue(this.readGate, (next) => {
      this.readGate = next;
    }, run);
  }

  private async queue<T>(
    previous: Promise<void>,
    adopt: (next: Promise<void>) => void,
    run: () => Promise<T>,
  ): Promise<T> {
    let release: () => void = () => {};
    const next = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });

    adopt(next);
    await previous;

    try {
      return await run();
    } finally {
      release();
    }
  }

  private hold(file: string): void {
    this.readers.set(file, (this.readers.get(file) ?? 0) + 1);
  }

  private release(file: string): void {
    const left = (this.readers.get(file) ?? 1) - 1;

    if (left <= 0) {
      this.readers.delete(file);
    } else {
      this.readers.set(file, left);
    }
  }

  private queueRemoval(dir: string): void {
    if (!this.pendingRemovals.includes(dir)) {
      this.pendingRemovals.push(dir);
    }
  }

  private async sweep(): Promise<void> {
    const left: string[] = [];

    for (const dir of this.pendingRemovals) {
      if (this.directoryIsBusy(dir)) {
        left.push(dir);
        continue;
      }

      await rm(dir, { recursive: true, force: true });
    }

    this.pendingRemovals = left;
  }

  private directoryIsBusy(dir: string): boolean {
    const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;

    for (const file of this.readers.keys()) {
      if (file === dir || file.startsWith(prefix)) {
        return true;
      }
    }

    return false;
  }
}

function toRepresentation(engineId: string, manifest: ProjectionManifest): ReadRepresentation {
  return {
    engine: engineId,
    collection: manifest.collection,
    fields: [...manifest.fields],
    schemaVersion: manifest.schemaVersion,
    sourceGeneration: manifest.sourceGeneration,
    appliedPosition: manifest.appliedPosition,
    manifestVersion: manifest.manifestVersion,
  };
}

interface SqlAggregate {
  values: (string | number | null)[];
}

function rowsToRecords(rows: readonly Record<string, unknown>[]): RecordEnvelope[] {
  const records: RecordEnvelope[] = [];

  for (const row of rows) {
    const id = row.id;
    const version = readVersion(row.version);
    const data = readDocument(row.data);

    if (typeof id !== "string" || version === undefined || data === undefined) {
      throw new RouteFallback(true);
    }

    records.push({ id, version, data });
  }

  return records;
}

function sqlWhere(filters: readonly RecordFilter[], excludeIds: readonly string[], params: (string | number)[]): string {
  const parts = [sqlIdExclusion(excludeIds, params), ...filters.map((filter) => sqlPredicate(filter, params))];

  return parts.join(" AND ");
}

function sqlIdExclusion(ids: readonly string[], params: (string | number)[]): string {
  if (ids.length === 0) {
    return "TRUE";
  }

  const marks = ids.map((id) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
      throw new RouteFallback(true);
    }

    params.push(id);

    return "?";
  });

  return `id NOT IN (${marks.join(", ")})`;
}

function sqlPredicate(filter: RecordFilter, params: (string | number)[]): string {
  if (filter.field === "id") {
    return sqlIdPredicate(filter, params);
  }

  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(filter.field)) {
    throw new RouteFallback(true);
  }

  const path = `'$.${filter.field}'`;
  const extracted = `json_extract(data, ${path})`;
  const asText = `json_extract_string(data, ${path})`;
  const typeName = `json_type(${extracted})`;
  const isNull = `(${extracted} IS NULL OR ${typeName} = 'NULL')`;
  const isString = `${typeName} = 'VARCHAR'`;
  const isInt = `${typeName} IN ('BIGINT', 'UBIGINT', 'HUGEINT', 'UHUGEINT', 'INTEGER', 'UINTEGER', 'SMALLINT', 'USMALLINT')`;

  const equals = (value: unknown): string => {
    if (value === null) {
      return isNull;
    }

    if (typeof value === "string") {
      params.push(value);

      return `(${isString} AND ${asText} = ?)`;
    }

    if (typeof value === "number" && Number.isSafeInteger(value)) {
      params.push(value);

      return `(${isInt} AND TRY_CAST(${asText} AS BIGINT) = ?)`;
    }

    throw new RouteFallback(true);
  };

  const compare = (op: string, value: unknown): string => {
    if (typeof value === "string") {
      params.push(value);

      return `(${isString} AND ${asText} ${op} ?)`;
    }

    if (typeof value === "number" && Number.isSafeInteger(value)) {
      params.push(value);

      return `(${isInt} AND TRY_CAST(${asText} AS BIGINT) ${op} ?)`;
    }

    throw new RouteFallback(true);
  };

  switch (filter.op) {
    case "eq":
      return equals(filter.value);
    case "ne":
      return `NOT COALESCE(${equals(filter.value)}, FALSE)`;
    case "gt":
      return compare(">", filter.value);
    case "gte":
      return compare(">=", filter.value);
    case "lt":
      return compare("<", filter.value);
    case "lte":
      return compare("<=", filter.value);
    case "prefix":
      if (typeof filter.value !== "string") {
        throw new RouteFallback(true);
      }

      params.push(filter.value);

      return `(${isString} AND starts_with(${asText}, ?))`;
    case "in":
      if (!Array.isArray(filter.value)) {
        throw new RouteFallback(true);
      }

      if (filter.value.length === 0) {
        return "FALSE";
      }

      return `(${filter.value.map((value) => equals(value)).join(" OR ")})`;
    default:
      throw new RouteFallback(true);
  }
}

function sqlIdPredicate(filter: RecordFilter, params: (string | number)[]): string {
  if (filter.op === "eq" && typeof filter.value === "string") {
    params.push(filter.value);

    return "id = ?";
  }

  if (filter.op === "ne" && typeof filter.value === "string") {
    params.push(filter.value);

    return "id <> ?";
  }

  if (filter.op === "prefix" && typeof filter.value === "string") {
    params.push(filter.value);

    return "starts_with(id, ?)";
  }

  if (filter.op === "in" && Array.isArray(filter.value)) {
    const marks = filter.value.map((value) => {
      if (typeof value !== "string") {
        throw new RouteFallback(true);
      }

      params.push(value);

      return "?";
    });

    return marks.length === 0 ? "FALSE" : `id IN (${marks.join(", ")})`;
  }

  throw new RouteFallback(true);
}

function sqlOrder(sort: ListRecordsInput["sort"], fields: FieldMap): string {
  const direction = sort.direction === "desc" ? "DESC" : "ASC";
  const nulls = sort.direction === "desc" ? "NULLS LAST" : "NULLS FIRST";

  if (sort.field === "id") {
    return sort.direction === "desc" ? "id DESC" : "id ASC";
  }

  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(sort.field)) {
    throw new RouteFallback(true);
  }

  const value =
    fields[sort.field] === "integer"
      ? `TRY_CAST(json_extract_string(data, '$.${sort.field}') AS BIGINT)`
      : `json_extract_string(data, '$.${sort.field}')`;

  return `${value} ${direction} ${nulls}, id ASC`;
}

function sqlAggregateValue(spec: AggregateSpec, fields: FieldMap): string {
  if (spec.op === "count") {
    return "count(*)::VARCHAR";
  }

  const field = spec.field;

  if (field === "id") {
    if (spec.op !== "min" && spec.op !== "max") {
      throw new RouteFallback(true);
    }

    return `${spec.op}(id)::VARCHAR`;
  }

  if (field === undefined || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field)) {
    throw new RouteFallback(true);
  }

  const kind: FieldType | "integer" = fields[field] ?? "string";
  const path = `'$.${field}'`;
  const asText = `json_extract_string(data, ${path})`;
  const typeName = `json_type(json_extract(data, ${path}))`;
  const isInt = `${typeName} IN ('BIGINT', 'UBIGINT', 'HUGEINT', 'UHUGEINT', 'INTEGER', 'UINTEGER', 'SMALLINT', 'USMALLINT')`;
  const isString = `${typeName} = 'VARCHAR'`;

  if (spec.op === "sum") {
    return `sum(CASE WHEN ${isInt} THEN TRY_CAST(${asText} AS BIGINT) END)::VARCHAR`;
  }

  const value = kind === "integer" ? `CASE WHEN ${isInt} THEN TRY_CAST(${asText} AS BIGINT) END` : `CASE WHEN ${isString} THEN ${asText} END`;

  return `${spec.op}(${value})::VARCHAR`;
}

function readSqlAggregate(value: unknown, spec: AggregateSpec): string | number | null {
  if (value === null || value === undefined) {
    return spec.op === "count" ? "0" : null;
  }

  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return typeof value === "bigint" ? value.toString() : value;
  }

  throw new RouteFallback(true);
}

function mergeAggregateGroup(
  scanned: SqlAggregate,
  tail: AggregateGroup,
  specs: readonly AggregateSpec[],
  fields: FieldMap,
): AggregateGroup {
  const group = Object.create(null) as AggregateGroup;

  Object.defineProperty(group, "key", {
    value: {},
    enumerable: true,
    writable: true,
    configurable: true,
  });

  specs.forEach((spec, index) => {
    const sqlValue = scanned.values[index] ?? null;
    const tailProperty = Object.getOwnPropertyDescriptor(tail, spec.name);
    const tailValue = tailProperty !== undefined && "value" in tailProperty ? tailProperty.value : undefined;
    const integer = spec.field !== undefined && spec.field !== "id" && fields[spec.field] === "integer";

    Object.defineProperty(group, spec.name, {
      value: mergeAggregateValue(spec.op, sqlValue, tailValue, integer),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });

  return group;
}

function mergeAggregateValue(
  op: AggregateSpec["op"],
  sqlValue: string | number | null,
  tailValue: unknown,
  integer: boolean,
): JsonValue {
  if (op === "count" || op === "sum") {
    const left = textValue(sqlValue);
    const right = textValue(tailValue);

    if (op === "sum" && left === undefined && right === undefined) {
      return null;
    }

    const total = BigInt(left ?? "0") + BigInt(right ?? "0");
    const min = BigInt(Number.MIN_SAFE_INTEGER);
    const max = BigInt(Number.MAX_SAFE_INTEGER);

    if (total < min || total > max) {
      throw new LamedError("invalid_argument", "Aggregate is outside the safe integer range.");
    }

    return total.toString();
  }

  const left = coerceOrdered(sqlValue, integer);
  const right = coerceOrdered(tailValue === undefined ? null : tailValue, integer);

  if (left === null) {
    return right;
  }

  if (right === null) {
    return left;
  }

  const leftWins = op === "min" ? orderedLess(left, right) : !orderedLess(left, right);

  return leftWins ? left : right;
}

function coerceOrdered(value: unknown, integer: boolean): string | number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (integer) {
    const text = textValue(value);

    if (text === undefined) {
      return null;
    }

    const parsed = Number(text);

    return Number.isSafeInteger(parsed) ? parsed : null;
  }

  if (typeof value === "number" || typeof value === "string") {
    return value;
  }

  return null;
}

function orderedLess(left: string | number, right: string | number): boolean {
  if (typeof left === "number" && typeof right === "number") {
    return left <= right;
  }

  return String(left) <= String(right);
}

function textValue(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value === "string" && value !== "") {
    return value;
  }

  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  return undefined;
}

function sqlLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new LamedError("internal", "Projection path is not usable.");
  }

  return `'${value.replaceAll("'", "''")}'`;
}

function parseManifest(
  value: unknown,
  collection: string,
  version: number,
  databaseId: string,
): ProjectionManifest | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);

  for (const key of keys) {
    if (
      key !== "collection" &&
      key !== "schemaVersion" &&
      key !== "sourceGeneration" &&
      key !== "appliedPosition" &&
      key !== "manifestVersion" &&
      key !== "fields" &&
      key !== "file" &&
      key !== "databaseId"
    ) {
      return undefined;
    }
  }

  if (record.databaseId !== databaseId) {
    return undefined;
  }

  if (record.collection !== collection || record.manifestVersion !== version || record.file !== "records.parquet") {
    return undefined;
  }

  if (record.sourceGeneration !== SOURCE_GENERATION) {
    return undefined;
  }

  if (typeof record.schemaVersion !== "number" || !Number.isSafeInteger(record.schemaVersion) || record.schemaVersion < 1) {
    return undefined;
  }

  if (typeof record.appliedPosition !== "string" || !/^(0|[1-9][0-9]*)$/.test(record.appliedPosition)) {
    return undefined;
  }

  if (!Array.isArray(record.fields) || record.fields.length < 1) {
    return undefined;
  }

  const fields: string[] = [];

  for (const field of record.fields) {
    if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field) || fields.includes(field)) {
      return undefined;
    }

    fields.push(field);
  }

  return {
    collection,
    schemaVersion: record.schemaVersion,
    sourceGeneration: SOURCE_GENERATION,
    appliedPosition: record.appliedPosition,
    manifestVersion: version,
    fields,
    file: "records.parquet",
    databaseId,
  };
}

function parseCoveredFields(fields: readonly string[]): string[] {
  if (!Array.isArray(fields) || fields.length < 1) {
    throw new LamedError("invalid_argument", "A projection must name at least one field.", { parameter: "fields" });
  }

  const covered: string[] = [];

  for (const field of fields) {
    if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field)) {
      throw new LamedError("invalid_argument", "Projection field must be a declared field name.", {
        parameter: "fields",
      });
    }

    if (covered.includes(field)) {
      throw new LamedError("invalid_argument", `Field "${field}" is listed more than once.`, { parameter: "fields" });
    }

    covered.push(field);
  }

  return covered;
}

function nextVersion(previous: number | undefined): number {
  const current = previous ?? 0;

  if (current >= Number.MAX_SAFE_INTEGER) {
    throw new LamedError("invalid_argument", "Manifest version cannot increase past the safe integer range.");
  }

  return current + 1;
}

function readVersion(value: unknown): number | undefined {
  if (typeof value === "bigint") {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      return undefined;
    }

    return Number(value);
  }

  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }

  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);

    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

function readDocument(value: unknown): JsonObject | undefined {
  const parsed = typeof value === "string" ? parseJson(value) : value;

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }

  const prototype = Object.getPrototypeOf(parsed);

  if (prototype !== Object.prototype && prototype !== null) {
    return undefined;
  }

  return parsed as JsonObject;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function cloneRecord(record: RecordEnvelope): RecordEnvelope {
  return {
    id: record.id,
    version: record.version,
    data: structuredClone(record.data),
  };
}

function isCollectionName(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
