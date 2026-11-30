export interface BenchDocument {
  status: string;
  totalCents: number;
  createdAt: string;
}

export interface SeedRecord {
  id: string;
  data: BenchDocument;
}

export const RECORD_FIELDS = {
  status: "string",
  totalCents: "integer",
  createdAt: "timestamp",
} as const;

/** UTC timestamp with millisecond precision, one second apart from the epoch start. */
export function timestampFor(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + index * 1000).toISOString();
}

export function document(status: string, totalCents: number, index: number): BenchDocument {
  return {
    status,
    totalCents,
    createdAt: timestampFor(index),
  };
}

/**
 * Records for the list and aggregate workloads.
 * The first half (rounded down) is `paid`. The rest is `open`.
 * `totalCents` is `1000 + index`, so the paid aggregate is a pure function of the count.
 */
export function buildSeed(count: number): SeedRecord[] {
  const paidCount = Math.floor(count / 2);
  const records: SeedRecord[] = [];

  for (let index = 0; index < count; index += 1) {
    const status = index < paidCount ? "paid" : "open";

    records.push({
      id: `s${index}`,
      data: document(status, 1000 + index, index),
    });
  }

  return records;
}

export interface PaidAggregate {
  count: string;
  sum: string;
  min: number;
  max: number;
}

/** Expected count, sum, min, and max of `totalCents` over `status=paid`. */
export function expectedPaidAggregate(records: readonly SeedRecord[]): PaidAggregate {
  const paid = records.filter((record) => record.data.status === "paid");
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (const record of paid) {
    sum += record.data.totalCents;

    if (record.data.totalCents < min) {
      min = record.data.totalCents;
    }

    if (record.data.totalCents > max) {
      max = record.data.totalCents;
    }
  }

  if (paid.length === 0) {
    return { count: "0", sum: "0", min: 0, max: 0 };
  }

  return {
    count: String(paid.length),
    sum: String(sum),
    min,
    max,
  };
}

export function paidIds(records: readonly SeedRecord[]): string[] {
  return records.filter((record) => record.data.status === "paid").map((record) => record.id);
}
