import { LamedError } from "../errors.js";
import type { AggregateSpec } from "../storage/query.js";
import type { CollectionState } from "../storage/store.js";
import type { AggregateOp } from "../types.js";
import { isPlainObject, LIMITS, preview } from "../validate.js";
import { knownQueryFieldList, parseRecordFilters, resolveQueryField } from "./list-query.js";

const AGGREGATE_OPS: readonly AggregateOp[] = ["count", "sum", "min", "max"];
const BODY_FIELDS = ["where", "aggregates"] as const;
const SPEC_FIELDS = ["op", "field"] as const;
const AGGREGATE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

interface RawSpec {
  name: string;
  op: AggregateOp;
  field?: string;
}

interface AggregateBody {
  where?: unknown;
  specs: RawSpec[];
}

export interface ParsedAggregateQuery {
  filters: ReturnType<typeof parseRecordFilters>;
  aggregates: AggregateSpec[];
}

/**
 * Check the body shape before any storage call.
 * Field types are checked later, once the collection is known.
 */
export function parseAggregateBody(body: unknown): void {
  readAggregateBody(body);
}

/** Turn a query body into filters and aggregates for one collection. */
export function parseAggregateQuery(body: unknown, collection: CollectionState): ParsedAggregateQuery {
  const shape = readAggregateBody(body);
  const filters =
    shape.where === undefined ? [] : parseRecordFilters(normalizeWhere(shape.where), collection, "where");

  return {
    filters,
    aggregates: shape.specs.map((spec) => compileSpec(spec, collection)),
  };
}

function readAggregateBody(body: unknown): AggregateBody {
  if (!isPlainObject(body)) {
    throw invalid("Request body must be a JSON object.");
  }

  for (const key of Reflect.ownKeys(body)) {
    if (typeof key !== "string" || !(BODY_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`Unknown property "${keyName(key)}". Expected "where" and "aggregates".`);
    }
  }

  const where = body.where;

  if (where !== undefined && !isPlainObject(where)) {
    throw invalid("where must be an object of field to value or operators.", "where");
  }

  const aggregates = body.aggregates;

  if (!isPlainObject(aggregates)) {
    throw invalid("aggregates must be an object of name to aggregate.", "aggregates");
  }

  const names = Reflect.ownKeys(aggregates);

  if (names.length < 1 || names.length > LIMITS.maxAggregates) {
    throw invalid(
      `aggregates must contain 1 to ${LIMITS.maxAggregates} aggregates, got ${names.length}.`,
      "aggregates",
    );
  }

  const specs: RawSpec[] = [];

  for (const key of names) {
    if (typeof key !== "string" || !AGGREGATE_NAME.test(key) || key === "key") {
      throw invalid(
        `Aggregate name "${keyName(key)}" is not allowed. Use a letter or underscore, then letters, digits, or underscores, up to 64 characters, and not "key".`,
        "aggregates",
      );
    }

    specs.push(readSpec(key, aggregates[key]));
  }

  return where === undefined ? { specs } : { where, specs };
}

function readSpec(name: string, value: unknown): RawSpec {
  if (!isPlainObject(value)) {
    throw invalid(`Aggregate "${preview(name)}" must be an object with "op".`, "aggregates");
  }

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !(SPEC_FIELDS as readonly string[]).includes(key)) {
      throw invalid(
        `Unknown property "${keyName(key)}" on aggregate "${preview(name)}". Expected "op" and "field".`,
        "aggregates",
      );
    }
  }

  const op = value.op;

  if (typeof op !== "string" || !(AGGREGATE_OPS as readonly string[]).includes(op)) {
    const shown = typeof op === "string" ? `"${preview(op)}"` : `of type ${op === null ? "null" : typeof op}`;

    throw invalid(
      `Unknown aggregate operator ${shown} on "${preview(name)}". Operators: ${AGGREGATE_OPS.join(", ")}.`,
      "aggregates",
    );
  }

  const aggregateOp = op as AggregateOp;
  const field = value.field;

  if (aggregateOp === "count") {
    if (field !== undefined) {
      throw invalid(`Aggregate "${preview(name)}" counts records and does not take a field.`, "aggregates");
    }

    return { name, op: aggregateOp };
  }

  if (typeof field !== "string" || field.length === 0) {
    throw invalid(`Aggregate "${preview(name)}" needs a field.`, "aggregates");
  }

  return { name, op: aggregateOp, field };
}

function compileSpec(spec: RawSpec, collection: CollectionState): AggregateSpec {
  if (spec.op === "count" || spec.field === undefined) {
    return { name: spec.name, op: spec.op };
  }

  const resolved = resolveQueryField(spec.field, collection);

  if (resolved === undefined) {
    throw invalid(
      `Cannot aggregate unknown field "${preview(spec.field)}". Known fields: ${knownQueryFieldList(collection)}.`,
      "aggregates",
    );
  }

  if (spec.op === "sum" && resolved.type !== "integer") {
    throw invalid(
      `Sum only works on integer fields, but "${preview(spec.field)}" is ${resolved.type}.`,
      "aggregates",
    );
  }

  return { name: spec.name, op: spec.op, field: resolved.field };
}

/**
 * List filters are parsed from strings. A JSON `where` may use numbers, null, and arrays.
 * Convert those into the string form `parseRecordFilters` already checks.
 */
function normalizeWhere(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }

  const normalized: Record<string, unknown> = {};

  for (const name of Object.keys(value)) {
    const entry = value[name];

    if (isPlainObject(entry)) {
      const operators: Record<string, unknown> = {};

      for (const op of Object.keys(entry)) {
        defineOwn(operators, op, normalizeFilterInput(entry[op], op, `${name}[${op}]`));
      }

      defineOwn(normalized, name, operators);
    } else {
      defineOwn(normalized, name, normalizeFilterInput(entry, "eq", name));
    }
  }

  return normalized;
}

function normalizeFilterInput(value: unknown, op: string, shown: string): unknown {
  if (op === "in" && Array.isArray(value)) {
    return joinInList(value, shown);
  }

  if (value === null && op !== "prefix" && op !== "in") {
    return "null";
  }

  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }

  return value;
}

function joinInList(values: readonly unknown[], shown: string): string {
  if (values.length < 1 || values.length > LIMITS.maxInValues) {
    throw invalid(`Filter ${preview(shown)} needs 1 to ${LIMITS.maxInValues} values.`, "where");
  }

  const parts: string[] = [];

  for (const item of values) {
    if (item === null) {
      parts.push("null");
      continue;
    }

    if (typeof item === "number" && Number.isSafeInteger(item)) {
      parts.push(String(item));
      continue;
    }

    if (typeof item !== "string") {
      throw invalid(`Filter ${preview(shown)} needs a string, a safe integer, or null.`, "where");
    }

    if (item.includes(",")) {
      throw invalid(`Filter ${preview(shown)} cannot contain a comma.`, "where");
    }

    parts.push(item);
  }

  return parts.join(",");
}

function invalid(message: string, parameter?: string): LamedError {
  return new LamedError("invalid_argument", message, parameter === undefined ? undefined : { parameter });
}

function keyName(key: string | symbol): string {
  if (typeof key === "string") {
    return preview(key);
  }

  return preview(key.description ?? "symbol");
}

function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
