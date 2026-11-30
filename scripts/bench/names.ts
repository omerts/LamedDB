/** Workloads that always run, in report order. Mixed rows are added per concurrency. */
export const CORE_WORKLOADS = [
  "point-put-get",
  "replace-if-match",
  "list",
  "aggregate",
  "change-log",
] as const;

export type CoreWorkload = (typeof CORE_WORKLOADS)[number];

export function mixedWorkloadName(concurrency: number): string {
  return `mixed-${concurrency}`;
}

/** Stable workload order for a run. Re-running with the same mix keeps this list. */
export function workloadNames(mixConcurrencies: readonly number[]): string[] {
  return [...CORE_WORKLOADS, ...mixConcurrencies.map((concurrency) => mixedWorkloadName(concurrency))];
}

export function isCoreWorkload(name: string): name is CoreWorkload {
  return (CORE_WORKLOADS as readonly string[]).includes(name);
}
