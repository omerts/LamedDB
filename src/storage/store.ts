import { LamedError } from "../errors.js";
import type { AggregateGroup, AliasMap, CollectionInfo, FieldMap, JsonObject, RecordEnvelope } from "../types.js";
import type { AggregateSpec, ListPosition, RecordFilter, RecordSort } from "./query.js";

/** One recorded attempt of a record put. The fingerprint identifies the request. */
export interface IdempotentPut {
  key: string;
  fingerprint: string;
}

/** A collection plus the identity of this particular time it was created. */
export interface CollectionState extends CollectionInfo {
  revision: number;
}

export interface PutRecordInput {
  collection: string;
  id: string;
  data: JsonObject;
  createOnly: boolean;
  /**
   * The `revision` from the `getCollection` result the document was checked against.
   * The write fails when that collection has since been replaced.
   */
  collectionRevision: number;
  /** When set, the write proceeds only if the stored version equals this value. */
  ifVersion?: number;
  /**
   * When set, the store either replays the stored result, rejects a different
   * request, or writes and records the result. Those steps are atomic.
   * A failed write is not recorded.
   */
  idempotency?: IdempotentPut;
}

export interface ListRecordsInput {
  collection: string;
  /** The `revision` from the `getCollection` result. The list fails when that collection was replaced. */
  collectionRevision: number;
  /** Every clause must match. */
  filters: readonly RecordFilter[];
  sort: RecordSort;
  /** Return only records strictly after this position in the sort order. */
  after?: ListPosition;
  /** Maximum records to return. */
  limit: number;
}

export interface ListRecordsResult {
  records: RecordEnvelope[];
  /** True when at least one more matching record follows the returned ones. */
  hasMore: boolean;
}

export interface AggregateRecordsInput {
  collection: string;
  /** The `revision` from the `getCollection` result. The aggregate fails when that collection was replaced. */
  collectionRevision: number;
  /** Every clause must match. */
  filters: readonly RecordFilter[];
  /** Already checked. `field` is a declared field or `id`, never an alias. */
  aggregates: readonly AggregateSpec[];
}

export interface AggregateRecordsResult {
  groups: AggregateGroup[];
}

export interface PutRecordResult {
  created: boolean;
  record: RecordEnvelope;
}

/** Options for one record delete. Unknown fields are rejected by the store parser. */
export interface DeleteRecordOptions {
  /** When set, delete only if the stored version equals this value. */
  ifVersion?: number;
  /**
   * The `revision` from the `getCollection` result this delete was checked against.
   * When set, the delete fails if that name now refers to a different collection.
   * Direct store callers may omit it.
   */
  collectionRevision?: number;
}

/**
 * Persistence port for collection metadata and records.
 * A later engine can replace the in-memory adapter without changing the HTTP API.
 * `putRecord` must apply the write, the createOnly check, the ifVersion check,
 * the idempotency expiry check, and any key record in that one call. The version
 * compare and the write must not be split by a yield. The service must not read
 * the version, or decide that a key is live, and then write.
 * `putRecord` must reject the write when `collectionRevision` is not the revision
 * currently stored for that name, so a document checked against one collection
 * cannot land in a later collection created with the same name.
 * The key is stored per collection with the request fingerprint and the original result.
 * A live key with the same fingerprint returns that result and does not write.
 * A live key with a different fingerprint throws idempotency_conflict and does not write.
 * An expired or evicted key is absent, so the request is processed again.
 * A failed write is not stored and does not evict a live key.
 * When a successful record would exceed the collection's key cap, the oldest stored
 * key is dropped. Replaying a key does not make it newer.
 * `deleteRecord` must remove the record and keep the last version for that id.
 * An optional `ifVersion` is checked in that same call. The compare and the
 * delete must not be split by a yield. A matching version removes the record.
 * A stale version, or `ifVersion` when the id is missing, throws
 * precondition_failed and deletes nothing. Without `ifVersion`, a missing id
 * returns false. When `collectionRevision` is set, that same call rejects the
 * delete if it is not the revision currently stored for the name, before the
 * record is removed. A caller that omits `collectionRevision` skips that check.
 * It must not drop idempotency keys. A retry of the original put still returns
 * that result and does not recreate the record. A missing collection throws
 * not_found. The next put of a deleted id continues at last version + 1.
 * `deleteCollection` removes the collection, its records, its version counters,
 * and its idempotency keys, and only those. A missing collection returns false.
 * `listRecords` returns the matching records in the sort order (the sort field,
 * then ascending id), strictly after `after`, at most `limit`, and says whether more
 * follow. It reads one consistent snapshot per call and holds no state between calls,
 * so a record that exists throughout a walk is returned exactly once. A missing
 * collection, or one whose revision is not `collectionRevision`, throws not_found.
 * `getCollection` returns the current revision. `createCollection` does not
 * include that revision in the collection payload.
 * `aggregateRecords` returns one group for the records that match `filters`.
 * It reads one consistent snapshot per call and does not yield between that
 * scan and the totals. A missing collection, or one whose revision is not
 * `collectionRevision`, throws not_found. It does not write.
 */
export interface Store {
  createCollection(name: string, fields: FieldMap, aliases?: AliasMap): Promise<CollectionInfo>;

  getCollection(name: string): Promise<CollectionState | null>;

  deleteCollection(name: string): Promise<boolean>;

  putRecord(input: PutRecordInput): Promise<PutRecordResult>;

  getRecord(collection: string, id: string): Promise<RecordEnvelope | null>;

  deleteRecord(collection: string, id: string, options?: DeleteRecordOptions): Promise<boolean>;

  listRecords(input: ListRecordsInput): Promise<ListRecordsResult>;

  aggregateRecords(input: AggregateRecordsInput): Promise<AggregateRecordsResult>;
}

/**
 * The record a delete may remove.
 * Without `ifVersion`, a missing record is `undefined` and the caller returns false.
 * With `ifVersion`, a missing record or a different version throws `precondition_failed`
 * and the caller must not delete. The caller then removes that record before another
 * writer can commit: `MemoryStore` does not yield, and `PostgresStore` holds the
 * collection row lock until commit.
 */
export function recordForDelete(
  collection: string,
  id: string,
  existing: RecordEnvelope | undefined,
  ifVersion: number | undefined,
): RecordEnvelope | undefined {
  if (existing === undefined) {
    if (ifVersion !== undefined) {
      throw new LamedError(
        "precondition_failed",
        `Record "${id}" was not found in collection "${collection}".`,
      );
    }

    return undefined;
  }

  if (ifVersion !== undefined && existing.version !== ifVersion) {
    throw new LamedError(
      "precondition_failed",
      `Record "${id}" in collection "${collection}" is version ${existing.version}, not ${ifVersion}.`,
    );
  }

  return existing;
}
