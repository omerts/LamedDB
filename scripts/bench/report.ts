import type { DatabasePlacement, LayoutName, LayoutSpec } from "./config.js";
import type { CorrectnessFailure } from "./correctness.js";
import { compareOps, type ErrorCounts, type LatencySummary, type SpeedCall } from "./stats.js";

export interface ResourceNote {
  available: boolean;
  cpuMs: number | null;
  rssBytes: number | null;
}

export interface WorkloadReport {
  name: string;
  concurrency: number;
  successfulOps: number;
  attemptedOps: number;
  elapsedMs: number;
  opsPerSec: number;
  latencyMs: LatencySummary;
  errors: ErrorCounts;
  resources: ResourceNote;
  correctness: {
    ok: boolean;
    failures: CorrectnessFailure[];
  };
}

export interface LayoutReport {
  layout: LayoutName;
  engine: LayoutName;
  throughRouter: true;
  skipped: boolean;
  skipReason?: string;
  ok: boolean;
  databasePlacement: DatabasePlacement;
  databaseNote: string;
  resources: ResourceNote;
  workloads: WorkloadReport[];
  failures: CorrectnessFailure[];
}

export type ComparisonVerdict = SpeedCall | "failure" | "incomplete";

export interface ComparisonRow {
  workload: string;
  verdict: ComparisonVerdict;
  memoryOpsPerSec: number | null;
  postgresOpsPerSec: number | null;
  detail: string;
}

export interface BenchReport {
  tool: "lameddb-bench";
  mode: "spawn" | "external";
  seed: number;
  durationMs: number;
  warmupMs: number;
  concurrency: number;
  mixConcurrencies: number[];
  changeLogMax: number;
  noiseRatio: number;
  listRecords: number;
  recordShape: {
    status: "string";
    totalCents: "integer";
    createdAt: "timestamp";
  };
  layouts: LayoutReport[];
  comparison: ComparisonRow[];
  correctnessOk: boolean;
  generatedAt: string;
}

export interface ReportSettings {
  mode: "spawn" | "external";
  seed: number;
  durationMs: number;
  warmupMs: number;
  concurrency: number;
  mixConcurrencies: readonly number[];
  changeLogMax: number;
  noiseRatio: number;
  listRecords: number;
  workloads: readonly string[];
}

const UNAVAILABLE: ResourceNote = { available: false, cpuMs: null, rssBytes: null };

export function emptyResources(): ResourceNote {
  return { ...UNAVAILABLE };
}

export function skippedLayoutReport(spec: LayoutSpec): LayoutReport {
  return {
    layout: spec.name,
    engine: spec.name,
    throughRouter: true,
    skipped: true,
    ...(spec.skipReason !== undefined ? { skipReason: spec.skipReason } : {}),
    ok: true,
    databasePlacement: spec.placement,
    databaseNote: spec.placementNote,
    resources: emptyResources(),
    workloads: [],
    failures: [],
  };
}

export function failedLayoutReport(spec: LayoutSpec, message: string): LayoutReport {
  const failure = { check: "layout-failed", message };

  return {
    layout: spec.name,
    engine: spec.name,
    throughRouter: true,
    skipped: false,
    ok: false,
    databasePlacement: spec.placement,
    databaseNote: spec.placementNote,
    resources: emptyResources(),
    workloads: [],
    failures: [failure],
  };
}

export function layoutFromWorkloads(
  spec: LayoutSpec,
  workloads: readonly WorkloadReport[],
  resources: ResourceNote,
): LayoutReport {
  const ok = workloads.every((workload) => workload.correctness.ok);

  return {
    layout: spec.name,
    engine: spec.name,
    throughRouter: true,
    skipped: false,
    ok,
    databasePlacement: spec.placement,
    databaseNote: spec.placementNote,
    resources,
    workloads: [...workloads],
    failures: [],
  };
}

export function buildReport(settings: ReportSettings, layouts: readonly LayoutReport[], generatedAt: string): BenchReport {
  const comparison = buildComparison(settings.workloads, layouts, settings.noiseRatio);
  const correctnessOk = layouts.every((layout) => layout.skipped || layout.ok);

  return {
    tool: "lameddb-bench",
    mode: settings.mode,
    seed: settings.seed,
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    concurrency: settings.concurrency,
    mixConcurrencies: [...settings.mixConcurrencies],
    changeLogMax: settings.changeLogMax,
    noiseRatio: settings.noiseRatio,
    listRecords: settings.listRecords,
    recordShape: {
      status: "string",
      totalCents: "integer",
      createdAt: "timestamp",
    },
    layouts: [...layouts],
    comparison,
    correctnessOk,
    generatedAt,
  };
}

export function buildComparison(
  workloads: readonly string[],
  layouts: readonly LayoutReport[],
  noiseRatio: number,
): ComparisonRow[] {
  const memory = layouts.find((layout) => layout.layout === "memory");
  const postgres = layouts.find((layout) => layout.layout === "postgres");

  return workloads.map((name) => compareWorkload(name, memory, postgres, noiseRatio));
}

export function renderSummary(report: BenchReport): string {
  const lines: string[] = [];
  lines.push(`LamedDB benchmark (${report.mode})`);
  lines.push(
    `settings: seed=${report.seed} durationMs=${report.durationMs} warmupMs=${report.warmupMs} concurrency=${report.concurrency} mix=${report.mixConcurrencies.join(",")} changeLogMax=${report.changeLogMax} noise=${report.noiseRatio} listRecords=${report.listRecords}`,
  );
  lines.push("record: { status: string, totalCents: integer, createdAt: timestamp }");
  lines.push("verdict: PostgreSQL versus memory by successful ops/s from this run");
  lines.push("");

  for (const layout of report.layouts) {
    lines.push(layoutHeading(layout));

    if (layout.skipped) {
      const boundary = layout.layout === "postgres" ? " Memory results are not a PostgreSQL result." : "";
      lines.push(`  skipped: ${layout.skipReason ?? "not run"}.${boundary}`);
      lines.push("");

      continue;
    }

    if (layout.workloads.length === 0) {
      const failure = layout.failures[0];
      lines.push(`  no workload results. ${failure?.check ?? "layout-failed"}: ${failure?.message ?? "the layout failed"}`);
    }

    for (const workload of layout.workloads) {
      lines.push(`  ${workloadLine(workload)}`);
    }

    lines.push(`  layout resources: ${formatResources(layout.resources)}`);
    lines.push("");
  }

  lines.push(`comparison by successful ops/s (within ${formatPercent(report.noiseRatio)} is noise)`);

  for (const row of report.comparison) {
    lines.push(`  ${row.workload}: ${row.verdict} — ${row.detail}`);
  }

  lines.push("");
  lines.push(report.correctnessOk ? "correctness: pass" : "correctness: FAIL");

  for (const layout of report.layouts) {
    for (const failure of layout.failures) {
      lines.push(`- ${layout.layout} ${failure.check}: ${failure.message}`);
    }

    for (const workload of layout.workloads) {
      for (const failure of workload.correctness.failures) {
        lines.push(`- ${layout.layout} ${workload.name} ${failure.check}: ${failure.message}`);
      }
    }
  }

  return lines.join("\n");
}

export function reportJson(report: BenchReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function compareWorkload(
  name: string,
  memory: LayoutReport | undefined,
  postgres: LayoutReport | undefined,
  noiseRatio: number,
): ComparisonRow {
  if (postgres === undefined || postgres.skipped) {
    return {
      workload: name,
      verdict: "incomplete",
      memoryOpsPerSec: findWorkload(memory, name)?.opsPerSec ?? null,
      postgresOpsPerSec: null,
      detail: `${postgres?.skipReason ?? "PostgreSQL was not run"}. Memory results are not a PostgreSQL result.`,
    };
  }

  if (memory === undefined || memory.skipped) {
    return {
      workload: name,
      verdict: "incomplete",
      memoryOpsPerSec: null,
      postgresOpsPerSec: findWorkload(postgres, name)?.opsPerSec ?? null,
      detail: memory?.skipReason ?? "Memory was not run. This row is not a memory-versus-PostgreSQL comparison.",
    };
  }

  if (!memory.ok && memory.workloads.length === 0) {
    return {
      workload: name,
      verdict: "failure",
      memoryOpsPerSec: null,
      postgresOpsPerSec: findWorkload(postgres, name)?.opsPerSec ?? null,
      detail: memory.failures[0]?.message ?? "memory layout failed before producing workload numbers",
    };
  }

  if (!postgres.ok && postgres.workloads.length === 0) {
    return {
      workload: name,
      verdict: "failure",
      memoryOpsPerSec: findWorkload(memory, name)?.opsPerSec ?? null,
      postgresOpsPerSec: null,
      detail: postgres.failures[0]?.message ?? "PostgreSQL layout failed before producing workload numbers",
    };
  }

  const memoryWorkload = findWorkload(memory, name);
  const postgresWorkload = findWorkload(postgres, name);

  if (memoryWorkload === undefined || postgresWorkload === undefined) {
    return {
      workload: name,
      verdict: "incomplete",
      memoryOpsPerSec: memoryWorkload?.opsPerSec ?? null,
      postgresOpsPerSec: postgresWorkload?.opsPerSec ?? null,
      detail: "one layout did not report this workload",
    };
  }

  const broken = !memoryWorkload.correctness.ok || !postgresWorkload.correctness.ok;

  if (broken) {
    const names = [
      ...memoryWorkload.correctness.failures.map((failure) => `memory ${failure.check}`),
      ...postgresWorkload.correctness.failures.map((failure) => `postgres ${failure.check}`),
    ];

    return {
      workload: name,
      verdict: "failure",
      memoryOpsPerSec: memoryWorkload.opsPerSec,
      postgresOpsPerSec: postgresWorkload.opsPerSec,
      detail: `${formatOpsPair(memoryWorkload.opsPerSec, postgresWorkload.opsPerSec)}. Failed ${names.join(", ") || "a correctness check"}. A broken guarantee is a failure, not a win.`,
    };
  }

  const verdict = compareOps(memoryWorkload.opsPerSec, postgresWorkload.opsPerSec, noiseRatio);

  return {
    workload: name,
    verdict,
    memoryOpsPerSec: memoryWorkload.opsPerSec,
    postgresOpsPerSec: postgresWorkload.opsPerSec,
    detail: formatOpsPair(memoryWorkload.opsPerSec, postgresWorkload.opsPerSec),
  };
}

function findWorkload(layout: LayoutReport | undefined, name: string): WorkloadReport | undefined {
  return layout?.workloads.find((workload) => workload.name === name);
}

function layoutHeading(layout: LayoutReport): string {
  return `${layout.layout} — ${layout.databaseNote}`;
}

function workloadLine(workload: WorkloadReport): string {
  const latency = formatLatency(workload.latencyMs);
  const errors = formatErrors(workload.errors);
  const resources = formatResources(workload.resources);
  const correctness = workload.correctness.ok ? "correctness pass" : `correctness FAIL ${workload.correctness.failures.map((failure) => failure.check).join(",")}`;

  return `${workload.name} (c=${workload.concurrency}): ${workload.opsPerSec.toFixed(2)} ops/s ${latency} ${errors} ${resources} ${correctness}`;
}

export function formatLatency(latency: LatencySummary): string {
  return `p50=${formatMs(latency.p50)} p95=${formatMs(latency.p95)} p99=${formatMs(latency.p99)}`;
}

export function formatErrors(errors: ErrorCounts): string {
  const statuses = Object.entries(errors.byStatus);

  if (statuses.length === 0) {
    return "errors: none";
  }

  const statusText = statuses.map(([status, count]) => `HTTP ${status}=${count}`).join(", ");
  const codeText = Object.entries(errors.byCode)
    .map(([code, count]) => `${code}=${count}`)
    .join(", ");

  return `errors: ${statusText}; codes: ${codeText}`;
}

export function formatResources(resources: ResourceNote): string {
  if (!resources.available || resources.cpuMs === null || resources.rssBytes === null) {
    return "resources: unavailable";
  }

  return `cpu=${resources.cpuMs.toFixed(1)}ms rss=${(resources.rssBytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatMs(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(3)}ms`;
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(0)}%`;
}

function formatOpsPair(memoryOps: number, postgresOps: number): string {
  if (memoryOps === 0) {
    return `PostgreSQL ${postgresOps.toFixed(2)} ops/s, memory ${memoryOps.toFixed(2)} ops/s`;
  }

  const pct = ((postgresOps - memoryOps) / memoryOps) * 100;
  const sign = pct > 0 ? "+" : "";

  return `PostgreSQL ${postgresOps.toFixed(2)} ops/s, memory ${memoryOps.toFixed(2)} ops/s (${sign}${pct.toFixed(1)}%)`;
}
