import { LamedError } from "../errors.js";
import type { AggregateGroup, AggregateOp, FilterOperator, JsonObject, JsonValue, RecordEnvelope } from "../types.js";

/** A clause after the service has resolved aliases and parsed the value by the field's type. */
export interface RecordFilter {
  /** A declared field name, or `id`. Never an alias. */
  field: string;
  op: FilterOperator;
  /** An array for `in`. `null` means "null or missing". */
  value: JsonValue | readonly JsonValue[];
}

export interface RecordSort {
  /** `id`, or a declared integer or timestamp field. */
  field: string;
  direction: "asc" | "desc";
}

/** The last record of the previous page. `value` is its sort value, `null` when missing. */
export interface ListPosition {
  id: string;
  value: JsonValue;
}

export function fieldValue(record: { id: string; data: JsonObject }, field: string): JsonValue | undefined {
  if (field === "id") {
    return record.id;
  }

  // Own properties only: a field named `constructor` or `toString` must not read Object.prototype.
  return Object.prototype.hasOwnProperty.call(record.data, field) ? record.data[field] : undefined;
}

export function matchesFilters(record: RecordEnvelope, filters: readonly RecordFilter[]): boolean {
  return filters.every((filter) => matchesFilter(fieldValue(record, filter.field), filter));
}

function matchesFilter(raw: JsonValue | undefined, filter: RecordFilter): boolean {
  const actual = raw === undefined ? null : raw;
  const wanted = filter.value;

  switch (filter.op) {
    case "eq":
      return actual === wanted;
    case "ne":
      return actual !== wanted;
    case "in":
      return (wanted as readonly JsonValue[]).includes(actual);
    case "prefix":
      return typeof actual === "string" && typeof wanted === "string" && actual.startsWith(wanted);
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (actual === null || typeof actual !== typeof wanted) {
        return false;
      }

      const order = compareScalar(actual, wanted as JsonValue);

      if (filter.op === "gt") {
        return order > 0;
      }

      if (filter.op === "gte") {
        return order >= 0;
      }

      return filter.op === "lt" ? order < 0 : order <= 0;
    }
  }
}

/** Null (or missing) sorts before every other value. Numbers and strings compare naturally. */
export function compareScalar(a: JsonValue | undefined, b: JsonValue | undefined): number {
  const left = a === undefined ? null : a;
  const right = b === undefined ? null : b;

  if (left === right) {
    return 0;
  }

  if (left === null) {
    return -1;
  }

  if (right === null) {
    return 1;
  }

  return (left as string | number) < (right as string | number) ? -1 : 1;
}

/** Sort order: the sort field in its direction, then ascending id. */
export function compareRecords(a: RecordEnvelope, b: RecordEnvelope, sort: RecordSort): number {
  const sign = sort.direction === "asc" ? 1 : -1;
  const byValue = compareScalar(fieldValue(a, sort.field), fieldValue(b, sort.field)) * sign;

  if (byValue !== 0) {
    return byValue;
  }

  return compareScalar(a.id, b.id);
}

/** A named aggregate after aliases are resolved. `field` is a declared field or `id`. */
export interface AggregateSpec {
  name: string;
  op: AggregateOp;
  field?: string;
}

/**
 * Totals for the records that match every filter.
 * `count` counts matches. `sum`, `min`, and `max` skip missing and null values
 * and are null when none remain. Counts and sums are decimal strings.
 * A sum or count that would leave the safe-integer range throws `invalid_argument`.
 * The function does not yield: the caller has already taken its snapshot.
 */
export function computeAggregates(
  records: readonly RecordEnvelope[],
  filters: readonly RecordFilter[],
  aggregates: readonly AggregateSpec[],
): AggregateGroup {
  const states = aggregates.map(accumulator);

  for (const record of records) {
    if (!matchesFilters(record, filters)) {
      continue;
    }

    for (const state of states) {
      state.add(record);
    }
  }

  const group: AggregateGroup = { key: {} };

  for (const state of states) {
    defineOwn(group, state.name, state.finish());
  }

  return group;
}

interface Accumulator {
  name: string;
  add(record: RecordEnvelope): void;
  finish(): JsonValue;
}

function accumulator(spec: AggregateSpec): Accumulator {
  if (spec.op === "count") {
    let count = 0;

    return {
      name: spec.name,
      add() {
        count = addSafeInteger(count, 1, `Count "${spec.name}"`);
      },
      finish() {
        return String(count);
      },
    };
  }

  const field = spec.field;

  if (field === undefined) {
    throw new LamedError("internal", "Aggregate is missing a field.");
  }

  if (spec.op === "sum") {
    let sum = 0n;
    let seen = false;

    return {
      name: spec.name,
      add(record) {
        const value = integerValue(record, field);

        if (value === undefined) {
          return;
        }

        seen = true;
        sum += BigInt(value);
      },
      finish() {
        if (!seen) {
          return null;
        }

        const min = BigInt(Number.MIN_SAFE_INTEGER);
        const max = BigInt(Number.MAX_SAFE_INTEGER);

        if (sum < min || sum > max) {
          throw new LamedError("invalid_argument", `Sum "${spec.name}" is outside the safe integer range.`);
        }

        return sum.toString();
      },
    };
  }

  let best: string | number | undefined;

  return {
    name: spec.name,
    add(record) {
      const value = orderedValue(record, field);

      if (value === undefined) {
        return;
      }

      if (best === undefined || (spec.op === "min" ? compareScalar(value, best) < 0 : compareScalar(value, best) > 0)) {
        best = value;
      }
    },
    finish() {
      return best === undefined ? null : best;
    },
  };
}

function integerValue(record: RecordEnvelope, field: string): number | undefined {
  const raw = fieldValue(record, field);

  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    return raw;
  }

  return undefined;
}

function orderedValue(record: RecordEnvelope, field: string): string | number | undefined {
  const raw = fieldValue(record, field);

  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    return raw;
  }

  if (typeof raw === "string") {
    return raw;
  }

  return undefined;
}

function addSafeInteger(left: number, right: number, label: string): number {
  const overflows =
    (right > 0 && left > Number.MAX_SAFE_INTEGER - right) ||
    (right < 0 && left < Number.MIN_SAFE_INTEGER - right);

  if (overflows) {
    throw new LamedError("invalid_argument", `${label} is outside the safe integer range.`);
  }

  return left + right;
}

function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** True when the record comes strictly after the position in the sort order. */
export function isAfter(record: RecordEnvelope, position: ListPosition, sort: RecordSort): boolean {
  const sign = sort.direction === "asc" ? 1 : -1;
  const byValue = compareScalar(fieldValue(record, sort.field), position.value) * sign;

  if (byValue !== 0) {
    return byValue > 0;
  }

  return compareScalar(record.id, position.id) > 0;
}
