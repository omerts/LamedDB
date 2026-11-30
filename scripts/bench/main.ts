import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import {
  BenchConfigError,
  parseBenchConfig,
  postgresSkipLine,
  serverEnvironment,
  textContainsSecret,
  redactSecrets,
  type BenchConfig,
  type LayoutSpec,
} from "./config.js";
import { BenchClient, BenchRequestError, type RequestOptions } from "./http.js";
import { clockTicksPerSecond, readProcSample, resourcesBetween, type ProcessResources } from "./proc.js";
import {
  buildReport,
  failedLayoutReport,
  layoutFromWorkloads,
  reportJson,
  renderSummary,
  skippedLayoutReport,
  type LayoutReport,
  type ResourceNote,
  type WorkloadReport,
} from "./report.js";
import { RECORD_FIELDS } from "./seed.js";
import { benchmarkExitCode, shouldStartCollection, trackInFlightCreate } from "./signals.js";
import { startBenchServer } from "./server.js";
import { summarize } from "./stats.js";
import { runWorkload, type WorkloadOutcome } from "./workloads.js";

export interface BenchIo {
  stdout(text: string): void;
  stderr(text: string): void;
  writeReport(path: string, contents: string): void;
}

export type LayoutRunner = (config: BenchConfig, layout: LayoutSpec) => Promise<LayoutReport>;

type Env = Record<string, string | undefined>;

/** Run the comparison. A fake `runner` keeps tests off the load path. */
export async function main(env: Env, args: readonly string[], io: BenchIo, runner: LayoutRunner = runLayout): Promise<number> {
  let config: BenchConfig;

  try {
    config = parseBenchConfig(env, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : "benchmark: configuration is invalid";
    io.stderr(message);

    return error instanceof BenchConfigError ? error.exitCode : 2;
  }

  const secrets = [config.apiKey, config.baseUrl, config.databaseUrl];
  const layouts: LayoutReport[] = [];

  for (const layout of config.layouts) {
    if (!shouldStartCollection()) {
      break;
    }

    if (!layout.run) {
      io.stderr(skipLine(layout));
      layouts.push(skippedLayoutReport(layout));

      continue;
    }

    try {
      layouts.push(await runner(config, layout));
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : "layout failed", secrets);
      io.stderr(`benchmark: ${layout.name} layout failed: ${message}`);
      layouts.push(failedLayoutReport(layout, message));
    }
  }

  const report = buildReport(
    {
      mode: config.mode,
      seed: config.settings.seed,
      durationMs: config.settings.durationMs,
      warmupMs: config.settings.warmupMs,
      concurrency: config.settings.concurrency,
      mixConcurrencies: config.settings.mixConcurrencies,
      changeLogMax: config.settings.changeLogMax,
      noiseRatio: config.settings.noiseRatio,
      listRecords: config.settings.listRecords,
      workloads: config.workloads,
    },
    layouts,
    new Date().toISOString(),
  );
  const summary = renderSummary(report);
  const json = reportJson(report);

  if (textContainsSecret(summary, secrets) || textContainsSecret(json, secrets)) {
    io.stderr("benchmark: refusing to write the report because it contained a secret");

    return 1;
  }

  try {
    io.writeReport(config.settings.reportPath, json);
  } catch {
    io.stderr("benchmark: could not write the report");

    return 1;
  }

  io.stdout(summary);
  io.stdout(`report: ${config.settings.reportPath}`);

  const signaled = benchmarkExitCode();

  if (signaled !== null) {
    return signaled;
  }

  return report.correctnessOk ? 0 : 1;
}

export function createDefaultIo(): BenchIo {
  return {
    stdout(text) {
      process.stdout.write(`${text}\n`);
    },
    stderr(text) {
      process.stderr.write(`${text}\n`);
    },
    writeReport(path, contents) {
      writeReportFile(path, contents);
    },
  };
}

/** One layout against a server this process starts, or against LAMEDDB_URL. */
export async function runLayout(config: BenchConfig, layout: LayoutSpec): Promise<LayoutReport> {
  if (!shouldStartCollection()) {
    return skippedLayoutReport({ ...layout, run: false, skipReason: "benchmark interrupted" });
  }

  if (config.mode === "external") {
    if (config.baseUrl === undefined) {
      throw new Error("benchmark: running server URL is missing");
    }

    return runAgainst(config, layout, config.baseUrl, null);
  }

  const databaseUrl = layout.name === "postgres" ? config.databaseUrl : undefined;
  const childEnv = serverEnvironment(process.env, layout.name, {
    apiKey: config.apiKey,
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    changeLogMax: config.settings.changeLogMax,
    port: 0,
  });
  const server = await startBenchServer({
    env: childEnv,
    timeoutMs: config.settings.startTimeoutMs,
    secrets: [config.apiKey, databaseUrl],
  });

  try {
    return await runAgainst(config, layout, server.url, server.pid);
  } finally {
    await server.stop();
  }
}

async function runAgainst(
  config: BenchConfig,
  layout: LayoutSpec,
  baseUrl: string,
  pid: number | null,
): Promise<LayoutReport> {
  const client = new BenchClient(baseUrl, config.apiKey, config.settings.timeoutMs);
  const health = await client.request("GET", "/health");

  if (health.status !== 200 || !isOkHealth(health.json)) {
    throw new Error("benchmark: health check failed");
  }

  const ticks = clockTicksPerSecond();
  const layoutBefore = pid === null ? null : readProcSample(pid);
  const workloads: WorkloadReport[] = [];

  for (const name of config.workloads) {
    if (!shouldStartCollection()) {
      break;
    }

    const concurrency = concurrencyFor(name, config.settings.concurrency);
    const collection = collectionName(name);
    const before = pid === null ? null : readProcSample(pid);
    const outcome = await withCollection(client, collection, () =>
      runWorkload(name, {
        client,
        collection,
        seed: config.settings.seed,
        durationMs: config.settings.durationMs,
        warmupMs: config.settings.warmupMs,
        concurrency,
        changeLogMax: config.settings.changeLogMax,
        listRecords: config.settings.listRecords,
      }),
    );
    const after = pid === null ? null : readProcSample(pid);

    workloads.push(toWorkloadReport(name, concurrency, outcome, resourcesBetween(before, after, ticks)));
  }

  const layoutAfter = pid === null ? null : readProcSample(pid);

  return layoutFromWorkloads(layout, workloads, resourcesBetween(layoutBefore, layoutAfter, ticks));
}

export interface CollectionClient {
  request(method: string, path: string, options?: RequestOptions): Promise<{ status: number }>;
}

export async function withCollection(
  client: CollectionClient,
  name: string,
  fn: () => Promise<WorkloadOutcome>,
): Promise<WorkloadOutcome> {
  if (!shouldStartCollection()) {
    return {
      samples: [],
      elapsedMs: 0,
      failures: [{ check: "workload", message: "benchmark interrupted" }],
    };
  }

  const collectionPath = `/v1/collections/${name}`;
  let attempted = false;
  let outcome: WorkloadOutcome = {
    samples: [],
    elapsedMs: 0,
    failures: [{ check: "collection-create", message: "request failed" }],
  };
  let resolveSettled = (): void => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const untrack = trackInFlightCreate({
    settled,
    deleteAfter: async () => {
      try {
        await client.request("DELETE", collectionPath);
      } catch {
        // Interrupt cleanup is best effort. Do not log the error.
      }
    },
  });

  try {
    attempted = true;
    const response = await client.request("POST", "/v1/collections", {
      body: { name, fields: RECORD_FIELDS },
    });

    if (response.status !== 201) {
      outcome = {
        samples: [],
        elapsedMs: 0,
        failures: [{ check: "collection-create", message: `create collection returned HTTP ${response.status}` }],
      };
    } else {
      try {
        outcome = await fn();
      } catch (error) {
        outcome = {
          samples: [],
          elapsedMs: 0,
          failures: [{ check: "workload", message: workloadFailure(error) }],
        };
      }
    }
  } catch (error) {
    outcome = {
      samples: [],
      elapsedMs: 0,
      failures: [{ check: "collection-create", message: workloadFailure(error) }],
    };
  } finally {
    resolveSettled();

    if (attempted) {
      try {
        const removed = await client.request("DELETE", collectionPath);

        if (removed.status !== 204 && removed.status !== 404) {
          outcome.failures.push({
            check: "cleanup",
            message: `delete collection returned HTTP ${removed.status}`,
          });
        }
      } catch {
        outcome.failures.push({ check: "cleanup", message: "request failed" });
      }
    }

    untrack();
  }

  return outcome;
}

function toWorkloadReport(
  name: string,
  concurrency: number,
  outcome: WorkloadOutcome,
  resources: ProcessResources,
): WorkloadReport {
  const stats = summarize(outcome.samples, outcome.elapsedMs);

  return {
    name,
    concurrency,
    successfulOps: stats.successfulOps,
    attemptedOps: stats.attemptedOps,
    elapsedMs: stats.elapsedMs,
    opsPerSec: stats.opsPerSec,
    latencyMs: stats.latencyMs,
    errors: stats.errors,
    resources: toResourceNote(resources),
    correctness: {
      ok: outcome.failures.length === 0,
      failures: outcome.failures,
    },
  };
}

function toResourceNote(resources: ProcessResources): ResourceNote {
  return {
    available: resources.available,
    cpuMs: resources.cpuMs,
    rssBytes: resources.rssBytes,
  };
}

function concurrencyFor(name: string, fallback: number): number {
  const mixed = /^mixed-(\d+)$/.exec(name);

  if (mixed?.[1] !== undefined) {
    return Number(mixed[1]);
  }

  // One writer and one reader. LAMEDDB_BENCH_CONCURRENCY applies to the other workloads.
  if (name === "change-log") {
    return 2;
  }

  return fallback;
}

function collectionName(workload: string): string {
  const slug = workload.replace(/[^A-Za-z0-9]/g, "").slice(0, 20);
  const stamp = Date.now().toString(36);
  const suffix = randomBytes(4).toString("hex");

  return `b${slug}${stamp}${suffix}`.slice(0, 63);
}

function skipLine(layout: LayoutSpec): string {
  const reason = layout.skipReason ?? "not run";

  if (layout.name === "postgres") {
    return postgresSkipLine(reason);
  }

  return `benchmark: skipping memory layout: ${reason}`;
}

function workloadFailure(error: unknown): string {
  if (error instanceof BenchRequestError) {
    return "request failed";
  }

  return "workload failed";
}

function isOkHealth(json: unknown): boolean {
  return json !== null && typeof json === "object" && !Array.isArray(json) && (json as { status?: unknown }).status === "ok";
}

function writeReportFile(path: string, contents: string): void {
  writeFileSync(path, contents);
}
