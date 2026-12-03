/** One query shape the planner has observed, reported per kind. */
export interface AdaptationShape {
  collection: string;
  kind: "list" | "aggregate";
  plan: "index" | "scan";
  fields: string[];
  ops: string[];
  /** Observations in the open window, then in each closed window (oldest first). */
  windows: { open: number; closed: number[] };
  /** Engine the current catalog generation would serve this shape from. A hint, not a promise. */
  catalogEngine: string;
  /** Engine that answered the most recent observed request of this shape and kind. */
  lastServedBy?: string;
}

export interface AdaptationIndex {
  collection: string;
  field: string;
}

export interface AdaptationRepresentation {
  collection: string;
  fields: string[];
  engine: string;
}

/** What the planner has learned. Read-only. */
export interface AdaptationSnapshot {
  active: boolean;
  shapes: AdaptationShape[];
  indexes: AdaptationIndex[];
  representations: AdaptationRepresentation[];
}

export type AdaptationProvider = () => Promise<AdaptationSnapshot>;

/** Served when no planner runs (in-memory engine, or a store or service passed to `listen`). */
export const INACTIVE_ADAPTATION: AdaptationSnapshot = Object.freeze({
  active: false,
  shapes: Object.freeze([]) as unknown as AdaptationShape[],
  indexes: Object.freeze([]) as unknown as AdaptationIndex[],
  representations: Object.freeze([]) as unknown as AdaptationRepresentation[],
});
