export interface CorrectnessFailure {
  check: string;
  message: string;
}

export interface ChangeEntryView {
  position: string;
  type: string;
  id: string;
  version: number;
}

export interface CommittedChange {
  type: string;
  id: string;
  version: number;
}

export function checkChangeWalk(input: {
  entries: readonly ChangeEntryView[];
  committed: readonly CommittedChange[];
  /** When true, the walk must be exactly the committed list, in order. */
  exact: boolean;
}): CorrectnessFailure[] {
  const failures: CorrectnessFailure[] = [];
  const seenPositions = new Set<string>();

  for (const entry of input.entries) {
    if (seenPositions.has(entry.position)) {
      failures.push({
        check: "change-log-repeat",
        message: "change-log walk returned the same position twice",
      });

      break;
    }

    seenPositions.add(entry.position);
  }

  const committedKeys = input.committed.map(changeKey);
  const entryKeys = input.entries.map(changeKey);

  if (input.exact) {
    if (!sameList(committedKeys, entryKeys)) {
      const extra = entryKeys.length > committedKeys.length;

      failures.push({
        check: extra ? "change-log-repeat" : "change-log-skip",
        message: extra
          ? "change-log walk repeated or added an entry that was not committed"
          : "change-log walk skipped a committed entry",
      });
    }

    return dedupeFailures(failures);
  }

  const positions = subsequencePositions(entryKeys, committedKeys);

  if (positions === null) {
    failures.push({
      check: "change-log-skip",
      message: "change-log walk skipped or reordered a committed entry",
    });

    return dedupeFailures(failures);
  }

  const used = new Set(positions);

  for (let index = 0; index < entryKeys.length; index += 1) {
    if (used.has(index)) {
      continue;
    }

    const key = entryKeys[index];

    if (key !== undefined && committedKeys.includes(key)) {
      failures.push({
        check: "change-log-repeat",
        message: "change-log walk returned a committed entry more than once",
      });

      break;
    }
  }

  return dedupeFailures(failures);
}

/** Position counters embedded in the resume token must increase by 1. A gap is a skipped entry. */
export function checkPositionContinuity(entries: readonly ChangeEntryView[]): CorrectnessFailure[] {
  let previous: number | null = null;

  for (const entry of entries) {
    const counter = decodeChangeCounter(entry.position);

    if (counter === null) {
      return [
        {
          check: "change-log-gap",
          message: "change position could not be read, so a skip cannot be ruled out",
        },
      ];
    }

    if (previous !== null && counter !== previous + 1) {
      return [
        {
          check: "change-log-gap",
          message: "change-log walk skipped or repeated a position between committed entries",
        },
      ];
    }

    previous = counter;
  }

  return [];
}

/** A non-empty page's resume token is the last entry's position. Anything else drops or repeats the tail. */
export function checkResumeCursor(entries: readonly ChangeEntryView[], nextPosition: string): CorrectnessFailure[] {
  if (entries.length === 0) {
    return [];
  }

  const last = entries[entries.length - 1];

  if (last === undefined || last.position !== nextPosition) {
    return [
      {
        check: "change-log-skip",
        message: "nextPosition does not match the last change on the page",
      },
    ];
  }

  return [];
}

export function decodeChangeCounter(token: string): number | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));

    if (parsed === null || typeof parsed !== "object") {
      return null;
    }

    const position = (parsed as Record<string, unknown>).p;

    if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 0) {
      return null;
    }

    return position;
  } catch {
    return null;
  }
}

/** Test helper and fixture builder. Matches the server's base64url counter token. */
export function encodeChangeCounter(position: number, collection = "bench", revision = 1): string {
  return Buffer.from(JSON.stringify({ v: 1, c: collection, r: revision, p: position }), "utf8").toString("base64url");
}

export function checkListDuplicates(ids: readonly string[]): CorrectnessFailure[] {
  const seen = new Set<string>();

  for (const id of ids) {
    if (seen.has(id)) {
      return [
        {
          check: "list-walk-repeat",
          message: "list walk returned a matching record twice",
        },
      ];
    }

    seen.add(id);
  }

  return [];
}

/** A stable matching set is returned once each. Duplicates, missing ids, and unexpected ids fail. */
export function checkListWalk(ids: readonly string[], expectedIds: readonly string[]): CorrectnessFailure[] {
  const duplicates = checkListDuplicates(ids);

  if (duplicates.length > 0) {
    return duplicates;
  }

  const seen = new Set(ids);
  const expected = new Set(expectedIds);

  for (const id of expected) {
    if (!seen.has(id)) {
      return [
        {
          check: "list-walk-skip",
          message: "list walk did not return a stable matching record",
        },
      ];
    }
  }

  for (const id of seen) {
    if (!expected.has(id)) {
      return [
        {
          check: "list-walk-unexpected",
          message: "list walk returned a record outside the stable matching set",
        },
      ];
    }
  }

  return [];
}

export function checkPutVisible(input: {
  wrote: { id: string; version: number; data: unknown };
  readStatus: number;
  read?: { id: string; version: number; data: unknown };
}): CorrectnessFailure[] {
  if (input.readStatus !== 200 || input.read === undefined) {
    return [{ check: "put-visible", message: "committed put was not visible to a following get" }];
  }

  if (input.read.id !== input.wrote.id || input.read.version !== input.wrote.version || !sameDocument(input.read.data, input.wrote.data)) {
    return [{ check: "put-visible", message: "get after a committed put did not return that write" }];
  }

  return [];
}

export function checkDeleteVisible(input: { deleteStatus: number; getStatus: number }): CorrectnessFailure[] {
  if (input.deleteStatus !== 204 || input.getStatus !== 404) {
    return [{ check: "delete-visible", message: "committed delete was still visible, or the delete did not commit" }];
  }

  return [];
}

export function checkStaleIfMatch(input: {
  status: number;
  code?: string;
  before: { version: number; data: unknown };
  afterStatus: number;
  after?: { version: number; data: unknown };
}): CorrectnessFailure[] {
  if (input.status !== 412 || input.code !== "precondition_failed") {
    return [{ check: "stale-if-match", message: "stale If-Match was not rejected with 412 precondition_failed" }];
  }

  if (input.afterStatus !== 200 || input.after === undefined) {
    return [{ check: "stale-if-match", message: "record was missing after a stale If-Match" }];
  }

  if (input.after.version !== input.before.version || !sameDocument(input.after.data, input.before.data)) {
    return [{ check: "stale-if-match", message: "stale If-Match changed the stored record" }];
  }

  return [];
}

export function checkIdempotentReplay(input: {
  first: { status: number; version: number; data: unknown };
  replay: { status: number; version: number; data: unknown };
  getStatus: number;
  get?: { version: number; data: unknown };
}): CorrectnessFailure[] {
  if (input.replay.status !== input.first.status || input.replay.version !== input.first.version || !sameDocument(input.replay.data, input.first.data)) {
    return [{ check: "idempotency-replay", message: "idempotent replay did not return the original put" }];
  }

  if (input.getStatus !== 200 || input.get === undefined) {
    return [{ check: "idempotency-replay", message: "record was missing after an idempotent replay" }];
  }

  if (input.get.version !== input.first.version || !sameDocument(input.get.data, input.first.data)) {
    return [{ check: "idempotency-replay", message: "idempotent replay wrote the record again" }];
  }

  return [];
}

export interface AggregateObservation {
  count: unknown;
  sum: unknown;
  min: unknown;
  max: unknown;
}

export function checkAggregate(actual: AggregateObservation, expected: { count: string; sum: string; min: number; max: number }): CorrectnessFailure[] {
  if (actual.count !== expected.count || actual.sum !== expected.sum || actual.min !== expected.min || actual.max !== expected.max) {
    return [{ check: "aggregate-mismatch", message: "aggregate count, sum, min, or max did not match the seeded records" }];
  }

  return [];
}

export function requireChecks(ran: readonly string[], required: readonly string[]): CorrectnessFailure[] {
  const done = new Set(ran);

  return required
    .filter((check) => !done.has(check))
    .map((check) => ({ check, message: `${check} did not run` }));
}

export function sameDocument(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }

  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();

  if (leftKeys.length !== rightKeys.length) {
    return false;
  }

  for (let index = 0; index < leftKeys.length; index += 1) {
    if (leftKeys[index] !== rightKeys[index]) {
      return false;
    }

    const key = leftKeys[index];

    if (key === undefined || left[key] !== right[key]) {
      return false;
    }
  }

  return true;
}

function changeKey(change: CommittedChange): string {
  return `${change.type}\u0000${change.id}\u0000${change.version}`;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
}

/** Indexes into `entries` where `committed` appears in order, each once. Null when one is missing. */
function subsequencePositions(entries: readonly string[], committed: readonly string[]): number[] | null {
  const positions: number[] = [];
  let cursor = 0;

  for (const key of committed) {
    let found = -1;

    for (let index = cursor; index < entries.length; index += 1) {
      if (entries[index] === key) {
        found = index;

        break;
      }
    }

    if (found === -1) {
      return null;
    }

    positions.push(found);
    cursor = found + 1;
  }

  return positions;
}

function dedupeFailures(failures: CorrectnessFailure[]): CorrectnessFailure[] {
  const seen = new Set<string>();
  const unique: CorrectnessFailure[] = [];

  for (const failure of failures) {
    const key = `${failure.check}\u0000${failure.message}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(failure);
  }

  return unique;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A required list walk (the final validation walk, or the mixed stable walk)
 * must name a failure when a page does not come back readable.
 * A timed walk that is still in progress does not.
 */
export function listWalkRequiredFailure(required: boolean): CorrectnessFailure[] {
  if (!required) {
    return [];
  }

  return [{ check: "list-walk-skip", message: "paged list walk did not finish" }];
}

/** Another commit would drop a position still needed by the reader's live cursor. */
export function changeLogWriterShouldWait(committed: number, observed: number, cap: number): boolean {
  return committed - observed >= cap;
}

/** Entries for other record ids are ignored. One entry for `id` is an extra write. */
export function checkNoExtraChangeForRecord(
  entries: readonly { id: string }[],
  id: string,
  check: string,
  message: string,
): CorrectnessFailure[] {
  if (entries.some((entry) => entry.id === id)) {
    return [{ check, message }];
  }

  return [];
}
