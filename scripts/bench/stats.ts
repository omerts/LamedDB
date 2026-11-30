export interface Sample {
  ok: boolean;
  latencyMs: number;
  status: number;
  code?: string;
}

export interface LatencySummary {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface ErrorCounts {
  byStatus: Record<string, number>;
  byCode: Record<string, number>;
}

export interface WorkloadStats {
  successfulOps: number;
  attemptedOps: number;
  elapsedMs: number;
  opsPerSec: number;
  latencyMs: LatencySummary;
  errors: ErrorCounts;
}

export type SpeedCall = "better" | "worse" | "within-noise";

/** Nearest rank on an ascending list. `p` is a fraction from 0 to 1. */
export function percentile(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) {
    return null;
  }

  const last = sortedAsc[sortedAsc.length - 1];

  if (last === undefined) {
    return null;
  }

  if (p <= 0) {
    return sortedAsc[0] ?? null;
  }

  if (p >= 1) {
    return last;
  }

  const rank = Math.ceil(p * sortedAsc.length);
  const index = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));

  return sortedAsc[index] ?? null;
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;

  return Math.round(value * factor) / factor;
}

export function countErrors(samples: readonly Sample[]): ErrorCounts {
  const byStatus: Record<string, number> = {};
  const byCode: Record<string, number> = {};

  for (const sample of samples) {
    if (sample.ok) {
      continue;
    }

    const status = String(sample.status);
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const code = sample.code ?? "unknown";
    byCode[code] = (byCode[code] ?? 0) + 1;
  }

  return { byStatus, byCode };
}

/** Successful ops/s over wall-clock `elapsedMs`. Latency percentiles are successful ops only. */
export function summarize(samples: readonly Sample[], elapsedMs: number): WorkloadStats {
  const latencies: number[] = [];
  let successfulOps = 0;

  for (const sample of samples) {
    if (!sample.ok) {
      continue;
    }

    successfulOps += 1;
    latencies.push(sample.latencyMs);
  }

  latencies.sort((left, right) => left - right);
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const opsPerSec = elapsed === 0 ? 0 : (successfulOps * 1000) / elapsed;

  return {
    successfulOps,
    attemptedOps: samples.length,
    elapsedMs: roundTo(elapsed, 3),
    opsPerSec: roundTo(opsPerSec, 2),
    latencyMs: {
      p50: roundLatency(percentile(latencies, 0.5)),
      p95: roundLatency(percentile(latencies, 0.95)),
      p99: roundLatency(percentile(latencies, 0.99)),
    },
    errors: countErrors(samples),
  };
}

/**
 * PostgreSQL versus memory by successful ops/s.
 * A relative difference within `noiseRatio` (inclusive) is `within-noise`.
 * The subject of better/worse is PostgreSQL.
 */
export function compareOps(memoryOps: number, postgresOps: number, noiseRatio: number): SpeedCall {
  if (memoryOps === 0) {
    return postgresOps === 0 ? "within-noise" : "better";
  }

  const delta = (postgresOps - memoryOps) / memoryOps;

  if (Math.abs(delta) <= noiseRatio) {
    return "within-noise";
  }

  return delta > 0 ? "better" : "worse";
}

/** A 2xx body that is not a page is an error sample, not a successful op. The code is generic. */
export function httpSample(status: number, parsed: boolean, errorCode?: string): { ok: boolean; code?: string } {
  if (status >= 200 && status < 300 && parsed) {
    return { ok: true };
  }

  if (status >= 200 && status < 300) {
    return { ok: false, code: "malformed_response" };
  }

  return { ok: false, code: errorCode ?? "unknown" };
}

/** Samples taken at or after `stopAt` belong to probe overshoot, not the measured window. */
export function countsTowardThroughput(now: number, measureStart: number, stopAt: number): boolean {
  return measureStart > 0 && now >= measureStart && now < stopAt;
}

/** The mixed row uses this window, not the time until correctness probes return. */
export function measurementWindowMs(measureStart: number, stopAt: number): number {
  return stopAt - measureStart;
}

function roundLatency(value: number | null): number | null {
  if (value === null) {
    return null;
  }

  return roundTo(value, 3);
}
