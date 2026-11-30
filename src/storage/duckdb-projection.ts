import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  ListRecordsInput,
  ListRecordsResult,
} from "./store.js";
import type { JsonObject, RecordEnvelope } from "../types.js";
import { parseCollectionName } from "../validate.js";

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

  private readonly connection: DuckDBConnection;

  private readonly engineId: string;

  private readonly maxTailKeys: number;

  private readonly maxTailBytes: number;

  private gate: Promise<void> = Promise.resolve();

  private constructor(
    directory: string,
    authority: PostgresStore,
    instance: DuckDBInstance,
    connection: DuckDBConnection,
    engineId: string,
    maxTailKeys: number,
    maxTailBytes: number,
  ) {
    this.directory = directory;
    this.authority = authority;
    this.instance = instance;
    this.connection = connection;
    this.engineId = engineId;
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

    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();

    return new DuckDbProjection(
      resolve(directory),
      authority,
      instance,
      connection,
      engineId,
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

    return this.exclusive(async () => {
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

    await this.exclusive(async () => {
      await this.writeCurrent(name, version);
    });
  }

  async retire(collection: string): Promise<void> {
    await this.restore(collection, undefined);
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

  async listRecords(input: ListRecordsInput): Promise<ListRecordsResult> {
    const records = await this.reconcile(input.collection, input.collectionRevision);
    const matching = records.filter((record) => matchesFilters(record, input.filters));

    matching.sort((left, right) => compareRecords(left, right, input.sort));

    const after = input.after;
    const remaining = after === undefined ? matching : matching.filter((record) => isAfter(record, after, input.sort));

    return {
      records: remaining.slice(0, input.limit).map(cloneRecord),
      hasMore: remaining.length > input.limit,
    };
  }

  async aggregateRecords(input: AggregateRecordsInput): Promise<AggregateRecordsResult> {
    const records = await this.reconcile(input.collection, input.collectionRevision);

    return { groups: [computeAggregates(records, input.filters, input.aggregates)] };
  }

  async close(): Promise<void> {
    await this.exclusive(async () => {
      this.connection.closeSync();
      this.instance.closeSync();
    });
  }

  private async reconcile(collection: string, collectionRevision: number): Promise<RecordEnvelope[]> {
    const name = parseCollectionName(collection);

    if (!Number.isSafeInteger(collectionRevision) || collectionRevision < 0) {
      throw new LamedError("invalid_argument", "Collection revision must be a non-negative safe integer.");
    }

    const manifest = await this.currentManifest(name);

    if (manifest === undefined || manifest.schemaVersion !== collectionRevision) {
      throw new RouteFallback();
    }

    const applied = Number(manifest.appliedPosition);

    if (!Number.isSafeInteger(applied) || applied < 0) {
      throw new RouteFallback();
    }

    let tail;

    try {
      tail = await this.authority.readChangeTail(name, collectionRevision, applied, {
        maxKeys: this.maxTailKeys,
        maxBytes: this.maxTailBytes,
      });
    } catch (error) {
      if (error instanceof LamedError && (error.code === "position_expired" || error.code === "invalid_argument")) {
        throw new RouteFallback();
      }

      throw error;
    }

    if (tail.status === "over-budget") {
      throw new RouteFallback();
    }

    let scanned: RecordEnvelope[];

    try {
      scanned = await this.exclusive(async () => this.readParquet(this.parquetPath(manifest)));
    } catch (error) {
      if (error instanceof RouteFallback) {
        throw error;
      }

      throw new RouteFallback();
    }

    const byId = new Map(scanned.map((record) => [record.id, record]));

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

    return current;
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
  }

  private async readManifest(collection: string, version: number): Promise<ProjectionManifest | undefined> {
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

    return parseManifest(parsed, collection, version);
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
      throw new RouteFallback();
    }

    return join(this.manifestDir(manifest.collection, manifest.manifestVersion), manifest.file);
  }

  private async writeParquet(records: readonly RecordEnvelope[], file: string): Promise<void> {
    if (file.includes("'")) {
      throw new LamedError("internal", "Projection path is not usable.");
    }

    await this.connection.run("DROP TABLE IF EXISTS lamed_snapshot");
    await this.connection.run("CREATE TABLE lamed_snapshot (id VARCHAR, version BIGINT, data VARCHAR)");

    for (const record of records) {
      await this.connection.run("INSERT INTO lamed_snapshot VALUES (?, ?, ?)", [
        record.id,
        BigInt(record.version),
        JSON.stringify(record.data),
      ]);
    }

    await this.connection.run(`COPY lamed_snapshot TO '${file}' (FORMAT PARQUET)`);
    await this.connection.run("DROP TABLE lamed_snapshot");
  }

  private async readParquet(file: string): Promise<RecordEnvelope[]> {
    if (file.includes("'")) {
      throw new RouteFallback();
    }

    const reader = await this.connection.runAndReadAll(
      `SELECT id, version, data FROM read_parquet('${file}')`,
    );
    const rows = reader.getRowObjectsJson();
    const records: RecordEnvelope[] = [];

    for (const row of rows) {
      const id = row.id;
      const version = readVersion(row.version);
      const data = readDocument(row.data);

      if (typeof id !== "string" || version === undefined || data === undefined) {
        throw new RouteFallback();
      }

      records.push({ id, version, data });
    }

    return records;
  }

  private async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release: () => void = () => {};

    this.gate = new Promise((resolveGate) => {
      release = resolveGate;
    });

    await previous;

    try {
      return await run();
    } finally {
      release();
    }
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

function parseManifest(value: unknown, collection: string, version: number): ProjectionManifest | undefined {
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
      key !== "file"
    ) {
      return undefined;
    }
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
