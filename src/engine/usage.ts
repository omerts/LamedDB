import type { FilterOperator } from "../types.js";

/** One observed request. The planner uses query shapes. It does not see documents. */
export interface UsageEvent {
  kind: "list" | "aggregate" | "write" | "deleteCollection" | "fallback";
  collection: string;
  filters?: readonly UsageFilter[];
  /** Declared fields named by the aggregates. A count names none. */
  aggregateFields?: readonly string[];
  sortField?: string;
}

export interface UsageFilter {
  field: string;
  op: FilterOperator;
  /** `scalar` is a string, integer, or timestamp. Null and lists are not index keys. */
  scalar: boolean;
}
