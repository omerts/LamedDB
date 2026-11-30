import { LamedError } from "../errors.js";
import {
  expiredChangePosition,
  invalidChangePosition,
  type CollectionState,
} from "../storage/store.js";
import { isPlainObject, LIMITS, preview } from "../validate.js";

const CHANGE_OPTIONS = ["after", "limit"] as const;
const POSITION_CHARS = /^[A-Za-z0-9_-]+$/;

export interface ParsedChangeQuery {
  limit: number;
  /** Numeric position strictly before the entries to return. Omitted means the retained window. */
  after?: number;
}

/**
 * Turn raw change options (the wire form) into a checked page request.
 * A position from another collection, or from a collection that was deleted
 * and created again, is `position_expired` rather than the start of this log.
 */
export function parseChangeQuery(options: unknown, collection: CollectionState): ParsedChangeQuery {
  if (options !== undefined && !isPlainObject(options)) {
    throw new LamedError("invalid_argument", "Change options must be an object.");
  }

  const raw = options ?? {};

  for (const key of Reflect.ownKeys(raw)) {
    if (!(CHANGE_OPTIONS as readonly (string | symbol)[]).includes(key)) {
      throw new LamedError(
        "invalid_argument",
        `Unknown change option "${typeof key === "string" ? preview(key) : "symbol"}". Expected ${CHANGE_OPTIONS.join(", ")}.`,
      );
    }
  }

  const limit = parseLimit(raw.limit);
  const after = parseAfter(raw.after, collection);

  return { limit, ...(after === undefined ? {} : { after }) };
}

/** Opaque resume token. Clients pass it back as `after` and do not read the counter. */
export function encodeChangePosition(collection: CollectionState, position: number): string {
  return Buffer.from(
    JSON.stringify({ v: 1, c: collection.name, r: collection.revision, p: position }),
    "utf8",
  ).toString("base64url");
}

function parseLimit(value: unknown): number {
  if (value === undefined) {
    return LIMITS.defaultChangeLimit;
  }

  const bad = new LamedError(
    "invalid_argument",
    `limit must be a whole number from 1 to ${LIMITS.maxChangeLimit}.`,
    { parameter: "limit" },
  );
  let limit: number;

  if (typeof value === "number") {
    limit = value;
  } else if (typeof value === "string" && /^[0-9]{1,9}$/.test(value)) {
    limit = Number(value);
  } else {
    throw bad;
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.maxChangeLimit) {
    throw bad;
  }

  return limit;
}

function parseAfter(value: unknown, collection: CollectionState): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > LIMITS.maxChangePositionLength ||
    !POSITION_CHARS.test(value)
  ) {
    throw invalidChangePosition();
  }

  const payload = decodePosition(value);
  const position = payload.p;
  const revision = payload.r;
  const name = payload.c;
  const wellFormed =
    payload.v === 1 &&
    typeof name === "string" &&
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0 &&
    typeof position === "number" &&
    Number.isSafeInteger(position) &&
    position >= 0;

  if (!wellFormed || typeof name !== "string" || typeof revision !== "number" || typeof position !== "number") {
    throw invalidChangePosition();
  }

  if (name !== collection.name || revision !== collection.revision) {
    throw expiredChangePosition();
  }

  return position;
}

function decodePosition(token: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));

    if (isPlainObject(parsed)) {
      return parsed;
    }
  } catch {
    // The error below is the one callers see.
  }

  throw invalidChangePosition();
}
