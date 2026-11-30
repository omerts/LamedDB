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

/** One committed put or delete. `position` increases by 1 in commit order. The document is not copied. */
export interface StoredChange {
  position: number;
  type: "put" | "delete";
  id: string;
  version: number;
  /** Store clock in milliseconds at commit. */
  time: number;
}

export interface ListChangesInput {
  collection: string;
  /** The `revision` from the `getCollection` result. The read fails when that collection was replaced. */
  collectionRevision: number;
  /** Return entries with a position strictly greater than this. Omit to start at the oldest retained entry. */
  after?: number;
  /** Maximum entries to return. */
  limit: number;
}

export interface ListChangesResult {
  changes: StoredChange[];
  /** Position to pass as `after` so the next read is strictly newer. */
  nextPosition: number;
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
 * its idempotency keys, and its change log, and only those. A missing collection returns false.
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
 * A committed put appends one change in that same call, after the record is
 * stored. A committed delete appends one change in that same call, after the
 * record is removed. The entry is `{ position, type, id, version, time }` and
 * does not copy the document. `position` starts at 1 and increases by 1 in
 * commit order. An idempotent replay returns the stored result and appends
 * nothing. A failed write throws and appends nothing, and it does not drop a
 * retained entry. The log keeps at most the configured number of entries
 * (default 10000). The oldest positions are dropped in that same call.
 * `listChanges` returns entries strictly after `after`, oldest first, at most
 * `limit`, from one snapshot. `limit` must be a whole number from 1 to 2147483647.
 * A larger limit is `invalid_argument` on every engine. It does not yield between the retention check
 * and the page. When `after` is omitted, the page starts at the oldest
 * retained entry. When `after` is set and at least one dropped position is
 * strictly greater than it, the call throws position_expired and returns
 * nothing. A position ahead of the committed tail throws invalid_argument.
 * `nextPosition` is the last returned position, or `after` when the page is
 * empty, or the tail when `after` is omitted and nothing is retained.
 * A missing collection, or one whose revision is not `collectionRevision`,
 * throws not_found.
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

  listChanges(input: ListChangesInput): Promise<ListChangesResult>;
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

export function expiredChangePosition(): LamedError {
  return new LamedError(
    "position_expired",
    "Change position is no longer available for this collection. Take a snapshot and read the changes again.",
    { parameter: "after" },
  );
}

export function invalidChangePosition(): LamedError {
  return new LamedError(
    "invalid_argument",
    "after is not a valid change position. Use nextPosition from a previous response.",
    { parameter: "after" },
  );
}

/**
 * Reject a resume position that would skip a dropped entry or that this
 * collection has not committed. An omitted `after` starts at the retained window.
 */
export function assertChangeWindow(after: number | undefined, oldest: number | undefined, tail: number): void {
  if (after === undefined) {
    return;
  }

  if (!Number.isSafeInteger(after) || after < 0 || after > tail) {
    throw invalidChangePosition();
  }

  if (oldest !== undefined && after < oldest - 1) {
    throw expiredChangePosition();
  }
}

/** The position a caller passes next. An empty page does not move backward. */
export function resumePosition(after: number | undefined, changes: readonly StoredChange[], tail: number): number {
  const last = changes[changes.length - 1];

  if (last !== undefined) {
    return last.position;
  }

  if (after !== undefined) {
    return after;
  }

  return tail;
}

/** Largest page `listChanges` accepts. PostgreSQL `LIMIT` is a 32-bit integer. */
export const MAX_CHANGE_READ_LIMIT = 2_147_483_647;

export function prepareChangeRead(input: ListChangesInput): { after?: number; limit: number } {
  if (!Number.isSafeInteger(input.collectionRevision) || input.collectionRevision < 0) {
    throw new LamedError("invalid_argument", "Collection revision must be a non-negative safe integer.");
  }

  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_CHANGE_READ_LIMIT) {
    throw new LamedError(
      "invalid_argument",
      `limit must be a whole number from 1 to ${MAX_CHANGE_READ_LIMIT}.`,
    );
  }

  if (input.after !== undefined && (!Number.isSafeInteger(input.after) || input.after < 0)) {
    throw invalidChangePosition();
  }

  return {
    limit: input.limit,
    ...(input.after !== undefined ? { after: input.after } : {}),
  };
}
