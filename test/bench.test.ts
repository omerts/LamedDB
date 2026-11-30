import { afterEach, describe, expect, it } from "vitest";

import {
  BenchConfigError,
  assertLayoutEnv,
  classifyDatabaseUrl,
  parseBenchConfig,
  postgresSkipLine,
  redactSecrets,
  serverEnvironment,
  spawnLayouts,
  textContainsSecret,
} from "../scripts/bench/config.js";
import {
  checkAggregate,
  changeLogWriterShouldWait,
  checkChangeWalk,
  checkDeleteVisible,
  checkIdempotentReplay,
  checkNoExtraChangeForRecord,
  checkListDuplicates,
  checkListWalk,
  checkPositionContinuity,
  checkPutVisible,
  checkResumeCursor,
  checkStaleIfMatch,
  listWalkRequiredFailure,
  decodeChangeCounter,
  encodeChangeCounter,
  requireChecks,
  type ChangeEntryView,
} from "../scripts/bench/correctness.js";
import { BenchRequestError, failureCode, readBody } from "../scripts/bench/http.js";
import { main, withCollection, type BenchIo } from "../scripts/bench/main.js";
import { cpuMsFromTicks, parseChildPids, parseProcStat, parseVmRss } from "../scripts/bench/proc.js";
import {
  buildReport,
  failedLayoutReport,
  formatErrors,
  formatLatency,
  layoutFromWorkloads,
  renderSummary,
  reportJson,
  skippedLayoutReport,
  type LayoutReport,
  type WorkloadReport,
} from "../scripts/bench/report.js";
import { buildSeed, expectedPaidAggregate, paidIds } from "../scripts/bench/seed.js";
import {
  benchmarkExitCode,
  cleanupBenchmarkProcess,
  handleBenchmarkSignal,
  killTrackedProcessGroups,
  resetBenchmarkSignalsForTests,
  shouldStartCollection,
  trackCollectionDelete,
  trackInFlightCreate,
  trackProcessGroup,
  trackServerStop,
  trackedProcessGroups,
} from "../scripts/bench/signals.js";
import { compareOps, countsTowardThroughput, httpSample, measurementWindowMs, percentile, summarize, type Sample } from "../scripts/bench/stats.js";
import { abandonFailedListen, finishServerStop, type SpawnedChild } from "../scripts/bench/server.js";
import { workerFailures } from "../scripts/bench/workloads.js";

const LOCAL_URL = "postgres://lamed:lamed@127.0.0.1:5432/lamed";
const SECRET_URL = "http://secret-host.example:9999";
const SECRET_KEY = "super-secret-key";

function entry(position: number, id: string, type = "put", version = 1): ChangeEntryView {
  return { position: encodeChangeCounter(position), type, id, version };
}

function workload(name: string, ops: number, failures: WorkloadReport["correctness"]["failures"] = []): WorkloadReport {
  return {
    name,
    concurrency: 4,
    successfulOps: ops,
    attemptedOps: ops,
    elapsedMs: 1000,
    opsPerSec: ops,
    latencyMs: { p50: 1.5, p95: 4.25, p99: 9 },
    errors: failures.length === 0 ? { byStatus: { "500": 2 }, byCode: { internal: 2 } } : { byStatus: {}, byCode: {} },
    resources: { available: true, cpuMs: 12.5, rssBytes: 42 * 1024 * 1024 },
    correctness: { ok: failures.length === 0, failures },
  };
}

function layout(name: "memory" | "postgres", workloads: WorkloadReport[], skipped = false): LayoutReport {
  const spec = spawnLayouts(LOCAL_URL).find((item) => item.name === name);

  if (spec === undefined) {
    throw new Error("missing layout");
  }

  if (skipped) {
    return skippedLayoutReport({ ...spec, run: false, skipReason: "LAMEDDB_DATABASE_URL is not set" });
  }

  return layoutFromWorkloads(spec, workloads, { available: true, cpuMs: 40, rssBytes: 50 * 1024 * 1024 });
}

function captureIo(): BenchIo & { out: string[]; err: string[]; file: string } {
  const io = {
    out: [] as string[],
    err: [] as string[],
    file: "",
    stdout(text: string) {
      io.out.push(text);
    },
    stderr(text: string) {
      io.err.push(text);
    },
    writeReport(_path: string, contents: string) {
      io.file = contents;
    },
  };

  return io;
}

describe("benchmark stats", () => {
  it("uses nearest-rank percentiles and treats an empty sample as no latency", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5], 0.99)).toBe(5);
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(20);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
  });

  it("counts successful ops over wall time and groups errors by status and code", () => {
    const samples: Sample[] = [
      { ok: true, latencyMs: 10, status: 200 },
      { ok: true, latencyMs: 30, status: 201 },
      { ok: false, latencyMs: 5, status: 500, code: "internal" },
      { ok: false, latencyMs: 5, status: 0, code: "timeout" },
    ];
    const stats = summarize(samples, 1000);

    expect(stats.successfulOps).toBe(2);
    expect(stats.attemptedOps).toBe(4);
    expect(stats.opsPerSec).toBe(2);
    expect(stats.latencyMs).toEqual({ p50: 10, p95: 30, p99: 30 });
    expect(stats.errors).toEqual({
      byStatus: { "500": 1, "0": 1 },
      byCode: { internal: 1, timeout: 1 },
    });
    expect(summarize([], 0).opsPerSec).toBe(0);
  });

  it("calls PostgreSQL better, worse, or within noise from ops/s, with the boundary included", () => {
    expect(compareOps(100, 110, 0.1)).toBe("within-noise");
    expect(compareOps(100, 90, 0.1)).toBe("within-noise");
    expect(compareOps(100, 110.01, 0.1)).toBe("better");
    expect(compareOps(100, 89.99, 0.1)).toBe("worse");
    expect(compareOps(0, 0, 0.1)).toBe("within-noise");
    expect(compareOps(0, 5, 0.1)).toBe("better");
  });
});

describe("benchmark correctness", () => {
  it("accepts a change walk that matches commits and rejects a skip, a repeat, and a gap", () => {
    const committed = [
      { type: "put", id: "a", version: 1 },
      { type: "put", id: "b", version: 1 },
    ];
    const entries = [entry(1, "a"), entry(2, "b")];

    expect(checkChangeWalk({ entries, committed, exact: true })).toEqual([]);
    expect(checkPositionContinuity(entries)).toEqual([]);
    expect(decodeChangeCounter(encodeChangeCounter(7))).toBe(7);
    expect(checkResumeCursor(entries, entries[1]?.position ?? "")).toEqual([]);
    expect(checkResumeCursor(entries, "other")).toEqual([
      expect.objectContaining({ check: "change-log-skip" }),
    ]);

    expect(checkChangeWalk({ entries: [entry(1, "a")], committed, exact: true })[0]?.check).toBe("change-log-skip");
    expect(
      checkChangeWalk({
        entries: [entry(1, "a"), entry(2, "b"), entry(3, "c")],
        committed,
        exact: true,
      })[0]?.check,
    ).toBe("change-log-repeat");
    expect(
      checkChangeWalk({
        entries: [entry(1, "a"), entry(1, "a")],
        committed: [{ type: "put", id: "a", version: 1 }],
        exact: true,
      }).some((failure) => failure.check === "change-log-repeat"),
    ).toBe(true);
    expect(checkPositionContinuity([entry(1, "a"), entry(2, "b"), entry(4, "d")])[0]?.check).toBe("change-log-gap");
    expect(checkPositionContinuity([{ ...entry(1, "a"), position: "not-a-token" }])[0]?.check).toBe("change-log-gap");
  });

  it("allows other writers in a mixed walk and still catches a missing or repeated commit", () => {
    const committed = [{ type: "put", id: "probe", version: 1 }];
    const mixed = [entry(1, "other"), entry(2, "probe"), entry(3, "later")];

    expect(checkChangeWalk({ entries: mixed, committed, exact: false })).toEqual([]);
    expect(checkChangeWalk({ entries: [entry(1, "other")], committed, exact: false })[0]?.check).toBe("change-log-skip");
    expect(
      checkChangeWalk({
        entries: [entry(1, "probe"), entry(2, "probe")],
        committed,
        exact: false,
      })[0]?.check,
    ).toBe("change-log-repeat");
  });

  it("checks list walks, visibility, stale If-Match, idempotent replay, and aggregates", () => {
    expect(checkListWalk(["a", "b"], ["b", "a"])).toEqual([]);
    expect(checkListDuplicates(["a", "a"])[0]?.check).toBe("list-walk-repeat");
    expect(checkListWalk(["a"], ["a", "b"])[0]?.check).toBe("list-walk-skip");
    expect(checkListWalk(["a", "c"], ["a"])[0]?.check).toBe("list-walk-unexpected");

    const data = { status: "probe", totalCents: 1, createdAt: "2026-01-01T00:00:00.000Z" };

    expect(checkPutVisible({ wrote: { id: "a", version: 1, data }, readStatus: 200, read: { id: "a", version: 1, data } })).toEqual([]);
    expect(checkPutVisible({ wrote: { id: "a", version: 1, data }, readStatus: 404 })[0]?.check).toBe("put-visible");
    expect(checkDeleteVisible({ deleteStatus: 204, getStatus: 404 })).toEqual([]);
    expect(checkDeleteVisible({ deleteStatus: 204, getStatus: 200 })[0]?.check).toBe("delete-visible");
    expect(
      checkStaleIfMatch({
        status: 412,
        code: "precondition_failed",
        before: { version: 2, data },
        afterStatus: 200,
        after: { version: 2, data },
      }),
    ).toEqual([]);
    expect(
      checkStaleIfMatch({
        status: 200,
        before: { version: 2, data },
        afterStatus: 200,
        after: { version: 3, data },
      })[0]?.message,
    ).toContain("not rejected");
    expect(
      checkStaleIfMatch({
        status: 412,
        code: "precondition_failed",
        before: { version: 2, data },
        afterStatus: 200,
        after: { version: 3, data: { ...data, totalCents: 9 } },
      })[0]?.message,
    ).toContain("changed the stored record");
    expect(
      checkIdempotentReplay({
        first: { status: 201, version: 1, data },
        replay: { status: 201, version: 1, data },
        getStatus: 200,
        get: { version: 1, data },
      }),
    ).toEqual([]);
    expect(
      checkIdempotentReplay({
        first: { status: 201, version: 1, data },
        replay: { status: 200, version: 2, data },
        getStatus: 200,
        get: { version: 2, data },
      })[0]?.check,
    ).toBe("idempotency-replay");
    expect(checkAggregate({ count: "2", sum: "5", min: 1, max: 4 }, { count: "2", sum: "5", min: 1, max: 4 })).toEqual([]);
    expect(checkAggregate({ count: "2", sum: "6", min: 1, max: 4 }, { count: "2", sum: "5", min: 1, max: 4 })[0]?.check).toBe(
      "aggregate-mismatch",
    );
    expect(requireChecks(["put-visible"], ["put-visible", "delete-visible"])).toEqual([
      { check: "delete-visible", message: "delete-visible did not run" },
    ]);
  });

  it("derives the paid aggregate from the seeded record shape", () => {
    const records = buildSeed(4);
    const expected = expectedPaidAggregate(records);

    expect(records.map((record) => record.data.status)).toEqual(["paid", "paid", "open", "open"]);
    expect(expected).toEqual({ count: "2", sum: String(1000 + 1001), min: 1000, max: 1001 });
    expect(paidIds(records)).toEqual(["s0", "s1"]);
    expect(records[0]?.data.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("benchmark env", () => {
  it("skips PostgreSQL when the database URL is unset and does not call memory a PostgreSQL result", () => {
    const config = parseBenchConfig({});

    expect(config.mode).toBe("spawn");
    expect(config.layouts.map((layout) => [layout.name, layout.run])).toEqual([
      ["memory", true],
      ["postgres", false],
    ]);
    expect(postgresSkipLine("LAMEDDB_DATABASE_URL is not set")).toContain("LAMEDDB_DATABASE_URL is not set");
    expect(postgresSkipLine("LAMEDDB_DATABASE_URL is not set")).toContain("not a PostgreSQL result");
    expect(config.databaseUrl).toBeUndefined();
  });

  it("plans both layouts when the database URL is set, and labels loopback as local/docker", () => {
    const config = parseBenchConfig({ LAMEDDB_DATABASE_URL: LOCAL_URL });
    const postgres = config.layouts.find((layout) => layout.name === "postgres");

    expect(config.layouts.map((layout) => layout.run)).toEqual([true, true]);
    expect(postgres?.placement).toBe("local-docker");
    expect(postgres?.placementNote).toContain("local/docker");
    expect(postgres?.placementNote).toContain("not a managed instance");
    expect(postgres?.placementNote).not.toContain("lamed");
  });

  it("rejects a partial target without echoing the value that was set", () => {
    expect(() => parseBenchConfig({ LAMEDDB_URL: SECRET_URL })).toThrow(BenchConfigError);

    try {
      parseBenchConfig({ LAMEDDB_URL: SECRET_URL });
    } catch (error) {
      expect(error).toBeInstanceOf(BenchConfigError);
      expect((error as Error).message).toContain("LAMEDDB_API_KEY is required");
      expect((error as Error).message).not.toContain("secret-host");
    }

    try {
      parseBenchConfig({ LAMEDDB_API_KEY: SECRET_KEY });
    } catch (error) {
      expect((error as Error).message).toContain("LAMEDDB_URL is required");
      expect((error as Error).message).not.toContain(SECRET_KEY);
    }

    try {
      parseBenchConfig({ LAMEDDB_DATABASE_URL: "  " });
    } catch (error) {
      expect((error as Error).message).toContain("LAMEDDB_DATABASE_URL is set but empty");
    }

    try {
      parseBenchConfig({ LAMEDDB_URL: SECRET_URL, LAMEDDB_API_KEY: SECRET_KEY });
    } catch (error) {
      expect((error as Error).message).toContain("LAMEDDB_BENCH_LAYOUT is required");
      expect((error as Error).message).not.toContain("secret-host");
      expect((error as Error).message).not.toContain(SECRET_KEY);
    }
  });

  it("treats blank target variables as unset and classifies hosts without copying them into the note", () => {
    expect(parseBenchConfig({ LAMEDDB_URL: "  ", LAMEDDB_API_KEY: " " }).mode).toBe("spawn");
    expect(classifyDatabaseUrl("postgres://lamed:lamed@localhost/lamed").placement).toBe("local-docker");
    expect(classifyDatabaseUrl("postgresql://lamed:lamed@[::1]:5432/lamed").placement).toBe("local-docker");
    expect(classifyDatabaseUrl("postgres://lamed:lamed@host.docker.internal:5432/lamed").placement).toBe("local-docker");

    const managed = classifyDatabaseUrl("postgres://longuser:longpassword@db.example.com:5432/app");

    expect(managed.placement).toBe("managed");
    expect(managed.note).toContain("not local/docker");
    expect(managed.note).not.toContain("longpassword");
    expect(managed.note).not.toContain("db.example.com");

    const unreadable = classifyDatabaseUrl("not a url longpassword");

    expect(unreadable.placement).toBe("unspecified");
    expect(unreadable.note).not.toContain("longpassword");
  });

  it("does not give the memory server a database URL", () => {
    const parent = { LAMEDDB_DATABASE_URL: LOCAL_URL, PATH: "/usr/bin", LAMEDDB_URL: SECRET_URL };
    const memory = serverEnvironment(parent, "memory", { apiKey: SECRET_KEY, changeLogMax: 32, port: 0 });

    expect(memory.LAMEDDB_DATABASE_URL).toBeUndefined();
    expect(memory.LAMEDDB_ENGINE).toBe("memory");
    expect(memory.LAMEDDB_URL).toBeUndefined();
    expect(memory.LAMEDDB_API_KEYS).toBe(SECRET_KEY);
    expect(memory.LAMEDDB_CHANGE_LOG_MAX).toBe("32");
    expect(memory.PORT).toBe("0");
    expect(JSON.stringify(memory)).not.toContain("127.0.0.1:5432");

    const postgres = serverEnvironment(parent, "postgres", {
      apiKey: SECRET_KEY,
      databaseUrl: LOCAL_URL,
      changeLogMax: 32,
      port: 0,
    });

    expect(postgres.LAMEDDB_DATABASE_URL).toBe(LOCAL_URL);
    expect(postgres.LAMEDDB_ENGINE).toBe("postgres");
    expect(() => serverEnvironment(parent, "postgres", { apiKey: SECRET_KEY, changeLogMax: 32, port: 0 })).toThrow(
      /without LAMEDDB_DATABASE_URL/,
    );

    try {
      serverEnvironment(parent, "postgres", { apiKey: SECRET_KEY, changeLogMax: 32, port: 0 });
    } catch (error) {
      expect((error as Error).message).not.toContain("127.0.0.1");
    }

    expect(() => assertLayoutEnv("memory", { LAMEDDB_DATABASE_URL: LOCAL_URL })).toThrow(/refusing to report a memory run/);
    expect(() => assertLayoutEnv("postgres", {})).toThrow(/without LAMEDDB_DATABASE_URL/);
  });

  it("redacts the URL and the key and ignores transport error text", () => {
    const url = "postgres://longuser:longpassword@db.example.com:5432/app";
    const redacted = redactSecrets(`down ${SECRET_URL} key ${SECRET_KEY} ${url}`, [SECRET_URL, SECRET_KEY, url]);

    expect(redacted).not.toContain("secret-host");
    expect(redacted).not.toContain(SECRET_KEY);
    expect(redacted).not.toContain("longpassword");
    expect(textContainsSecret(redacted, [SECRET_URL, SECRET_KEY, url])).toBe(false);

    const error = new TypeError(`connect ECONNREFUSED ${SECRET_URL}`);
    expect(failureCode(error)).toBe("request_failed");
    expect(failureCode(error)).not.toContain("secret-host");

    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    expect(failureCode(timeout)).toBe("timeout");
  });
});

describe("benchmark report", () => {
  it("prints ops/s, percentiles, and error counts, and skips PostgreSQL without a speed call", () => {
    const report = buildReport(
      {
        mode: "spawn",
        seed: 1,
        durationMs: 1000,
        warmupMs: 200,
        concurrency: 4,
        mixConcurrencies: [1],
        changeLogMax: 1024,
        noiseRatio: 0.1,
        listRecords: 80,
        workloads: ["point-put-get"],
      },
      [layout("memory", [workload("point-put-get", 1000)]), layout("postgres", [], true)],
      "2026-11-30T00:00:00.000Z",
    );
    const summary = renderSummary(report);
    const json = reportJson(report);

    expect(summary).toContain("1000.00 ops/s");
    expect(summary).toContain(formatLatency(report.layouts[0]?.workloads[0]?.latencyMs ?? { p50: null, p95: null, p99: null }));
    expect(summary).toContain("p50=1.500ms");
    expect(summary).toContain("p95=4.250ms");
    expect(summary).toContain("p99=9.000ms");
    expect(summary).toContain(formatErrors({ byStatus: { "500": 2 }, byCode: { internal: 2 } }));
    expect(summary).toContain("errors: HTTP 500=2; codes: internal=2");
    expect(summary).toContain("incomplete");
    expect(summary).toContain("not a PostgreSQL result");
    expect(summary).not.toContain(": better");
    expect(summary).not.toContain(": worse");
    expect(json).toContain('"layout": "memory"');
    expect(json).toContain('"skipped": true');
    expect(json).not.toContain(LOCAL_URL);
  });

  it("does not call a faster layout a win when a guarantee failed", () => {
    const report = buildReport(
      {
        mode: "spawn",
        seed: 1,
        durationMs: 1000,
        warmupMs: 0,
        concurrency: 4,
        mixConcurrencies: [],
        changeLogMax: 1024,
        noiseRatio: 0.1,
        listRecords: 80,
        workloads: ["mixed-4"],
      },
      [
        layout("memory", [workload("mixed-4", 100)]),
        layout("postgres", [workload("mixed-4", 900, [{ check: "stale-if-match", message: "stale If-Match changed the stored record" }])]),
      ],
      "2026-11-30T00:00:00.000Z",
    );
    const summary = renderSummary(report);

    expect(report.comparison[0]?.verdict).toBe("failure");
    expect(report.correctnessOk).toBe(false);
    expect(summary).toContain("mixed-4: failure");
    expect(summary).toContain("stale-if-match");
    expect(summary).toContain("not a win");
    expect(summary).not.toContain("mixed-4: better");
    expect(summary).toContain("correctness: FAIL");
  });

  it("matches the better, worse, and within-noise call to the ops/s in the summary", () => {
    const names = ["point-put-get", "replace-if-match", "list"] as const;
    const memoryOps = [100, 100, 100];
    const postgresOps = [150, 80, 105];
    const report = buildReport(
      {
        mode: "spawn",
        seed: 3,
        durationMs: 1000,
        warmupMs: 200,
        concurrency: 4,
        mixConcurrencies: [],
        changeLogMax: 1024,
        noiseRatio: 0.1,
        listRecords: 80,
        workloads: [...names],
      },
      [
        layout("memory", names.map((name, index) => workload(name, memoryOps[index] ?? 0))),
        layout("postgres", names.map((name, index) => workload(name, postgresOps[index] ?? 0))),
      ],
      "2026-11-30T00:00:00.000Z",
    );

    expect(report.comparison.map((row) => row.verdict)).toEqual(["better", "worse", "within-noise"]);
    expect(report.layouts[1]?.databaseNote).toContain("local/docker, not a managed instance");

    const summary = renderSummary(report);

    expect(summary).toContain("point-put-get: better — PostgreSQL 150.00 ops/s, memory 100.00 ops/s");
    expect(summary).toContain("replace-if-match: worse — PostgreSQL 80.00 ops/s, memory 100.00 ops/s");
    expect(summary).toContain("list: within-noise — PostgreSQL 105.00 ops/s, memory 100.00 ops/s");
    expect(report.correctnessOk).toBe(true);
  });
});

describe("benchmark command", () => {
  it("prints the PostgreSQL skip and writes a report that is not labeled as PostgreSQL for memory", async () => {
    const io = captureIo();
    const seen: string[] = [];
    const code = await main({}, [], io, async (_config, spec) => {
      seen.push(spec.name);

      return layoutFromWorkloads(spec, [workload("point-put-get", 10, [])], {
        available: false,
        cpuMs: null,
        rssBytes: null,
      });
    });

    expect(code).toBe(0);
    expect(seen).toEqual(["memory"]);
    expect(io.err.join("\n")).toContain("skipping PostgreSQL layout: LAMEDDB_DATABASE_URL is not set");
    expect(io.err.join("\n")).toContain("not a PostgreSQL result");
    expect(io.file).toContain('"layout": "memory"');
    expect(io.file).toContain('"layout": "postgres"');
    expect(io.file).toContain('"skipped": true');
    expect(io.out.join("\n")).not.toContain(": better");
    expect(io.out.join("\n")).not.toContain(": worse");
  });

  it("runs memory and PostgreSQL when the URL is set, and fails the process when a check fails", async () => {
    const io = captureIo();
    const seen: string[] = [];
    const code = await main({ LAMEDDB_DATABASE_URL: LOCAL_URL }, [], io, async (_config, spec) => {
      seen.push(spec.name);

      if (spec.name === "postgres") {
        return failedLayoutReport(spec, "stale If-Match changed the stored record");
      }

      return layoutFromWorkloads(spec, [], { available: false, cpuMs: null, rssBytes: null });
    });

    expect(seen).toEqual(["memory", "postgres"]);
    expect(code).toBe(1);
    expect(io.out.join("\n")).toContain("correctness: FAIL");
    expect(io.out.join("\n")).toContain("layout-failed");
    expect(io.out.join("\n")).toContain("stale If-Match changed the stored record");
    expect(io.file).not.toContain(LOCAL_URL);
    expect(io.out.join("\n")).not.toContain(LOCAL_URL);
  });

  it("exits 2 when a target variable is missing and refuses a report that still contains a secret", async () => {
    const missing = captureIo();
    const missingCode = await main({ LAMEDDB_URL: SECRET_URL }, [], missing, async () => {
      throw new Error("runner should not be called");
    });

    expect(missingCode).toBe(2);
    expect(missing.err.join("\n")).toContain("LAMEDDB_API_KEY is required");
    expect(missing.err.join("\n")).not.toContain("secret-host");
    expect(missing.file).toBe("");

    const leaked = captureIo();
    const leakedCode = await main(
      { LAMEDDB_URL: SECRET_URL, LAMEDDB_API_KEY: SECRET_KEY, LAMEDDB_BENCH_LAYOUT: "memory" },
      [],
      leaked,
      async () => {
        throw new Error(`connect ${SECRET_URL} with ${SECRET_KEY}`);
      },
    );

    expect(leakedCode).toBe(1);
    expect(leaked.err.join("\n")).toContain("[redacted]");
    expect(leaked.err.join("\n")).not.toContain("secret-host");
    expect(leaked.err.join("\n")).not.toContain(SECRET_KEY);
    expect(leaked.file).not.toContain("secret-host");
    expect(leaked.file).not.toContain(SECRET_KEY);
  });
});

describe("benchmark review fixes", () => {
  afterEach(() => {
    resetBenchmarkSignalsForTests();
  });

  it("deletes a collection when create throws, and treats 404 as not created", async () => {
    const calls: string[] = [];
    const outcome = await withCollection(
      {
        async request(method: string, path: string) {
          calls.push(`${method} ${path}`);

          if (method === "POST") {
            throw new BenchRequestError("timeout");
          }

          return { status: 404 };
        },
      },
      "benchcol",
      async () => ({ samples: [], elapsedMs: 0, failures: [] }),
    );

    expect(calls).toEqual(["POST /v1/collections", "DELETE /v1/collections/benchcol"]);
    expect(outcome.failures.some((failure) => failure.check === "cleanup")).toBe(false);
    expect(outcome.failures.map((failure) => failure.message).join(" ")).not.toContain("http");
  });

  it("fails cleanup on any delete status other than 204 or 404, without echoing a target", async () => {
    const outcome = await withCollection(
      {
        async request(method: string) {
          if (method === "DELETE") {
            return { status: 500 };
          }

          return { status: 201 };
        },
      },
      "benchcol",
      async () => ({ samples: [{ ok: true, latencyMs: 1, status: 200 }], elapsedMs: 1, failures: [] }),
    );

    expect(outcome.failures).toEqual([{ check: "cleanup", message: "delete collection returned HTTP 500" }]);
    expect(outcome.failures[0]?.message).not.toContain(SECRET_URL);
  });

  it("names a failed final list walk and stays quiet for an in-progress one", () => {
    expect(listWalkRequiredFailure(false)).toEqual([]);
    expect(listWalkRequiredFailure(true)).toEqual([
      { check: "list-walk-skip", message: "paged list walk did not finish" },
    ]);
  });

  it("turns a body-read timeout into BenchRequestError and does not keep the target", async () => {
    const error = new Error(`reset ${SECRET_URL}`);
    error.name = "TimeoutError";

    await expect(readBody(async () => {
      throw error;
    })).rejects.toMatchObject({ name: "BenchRequestError", code: "timeout" });

    try {
      await readBody(async () => {
        throw error;
      });
    } catch (caught) {
      expect(caught).toBeInstanceOf(BenchRequestError);
      expect(String(caught)).not.toContain("secret-host");
    }
  });

  it("records a rejected mixed worker without rejecting the settlement", () => {
    const failures = workerFailures([
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: new Error(`down ${SECRET_URL}`) },
    ]);

    expect(failures).toEqual([{ check: "workload", message: "request failed" }]);
    expect(failures[0]?.message).not.toContain("secret-host");
  });

  it("does not count ops after the mixed window, and the window ignores probe overshoot", () => {
    const started = 1_000;
    const stopAt = 2_000;
    const probeEnd = 3_500;

    expect(measurementWindowMs(started, stopAt)).toBe(1_000);
    expect(measurementWindowMs(started, stopAt)).not.toBe(probeEnd - started);
    expect(countsTowardThroughput(1_500, started, stopAt)).toBe(true);
    expect(countsTowardThroughput(stopAt, started, stopAt)).toBe(false);
    expect(countsTowardThroughput(probeEnd, started, stopAt)).toBe(false);
    expect(countsTowardThroughput(1_500, 0, stopAt)).toBe(false);
  });

  it("holds a one-entry change log until the reader catches up, then allows the fill to continue", () => {
    const cap = 1;
    let committed = 0;
    let observed = 0;

    const write = (): boolean => {
      if (changeLogWriterShouldWait(committed, observed, cap)) {
        return false;
      }

      committed += 1;

      return true;
    };

    expect(write()).toBe(true);
    expect(write()).toBe(false);
    observed = committed;
    expect(write()).toBe(true);
    expect(committed).toBeGreaterThan(cap);
  });

  it("ignores other record ids and fails when a replay or stale write appends its own entry", () => {
    const message = "idempotent replay appended a change-log entry";

    expect(checkNoExtraChangeForRecord([{ id: "hot0" }, { id: "hot1" }], "idem1", "idempotency-replay", message)).toEqual([]);
    expect(checkNoExtraChangeForRecord([{ id: "hot0" }, { id: "idem1" }], "idem1", "idempotency-replay", message)).toEqual([
      { check: "idempotency-replay", message },
    ]);
    expect(
      checkNoExtraChangeForRecord([{ id: "stale3" }], "stale3", "stale-if-match", "stale If-Match appended a change-log entry"),
    ).toEqual([{ check: "stale-if-match", message: "stale If-Match appended a change-log entry" }]);
  });

  it("does not treat a 200 with an unreadable page as a successful op", () => {
    expect(httpSample(200, false)).toEqual({ ok: false, code: "malformed_response" });
    expect(httpSample(200, true)).toEqual({ ok: true });
    expect(httpSample(500, true, "internal")).toEqual({ ok: false, code: "internal" });
    expect(JSON.stringify(httpSample(200, false))).not.toContain(SECRET_URL);
    expect(httpSample(200, false).code).toBe("malformed_response");
  });

  it("deletes a collection whose create commits after the interrupt, and does not start the next one", async () => {
    resetBenchmarkSignalsForTests();
    const calls: string[] = [];
    let releaseCreate: () => void = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const first = withCollection(
      {
        async request(method: string, path: string) {
          calls.push(`${method} ${path}`);

          if (method === "POST") {
            await createGate;

            return { status: 201 };
          }

          return { status: 204 };
        },
      },
      "benchinflight",
      async () => ({ samples: [{ ok: true, latencyMs: 1, status: 200 }], elapsedMs: 1, failures: [] }),
    );

    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(calls).toEqual(["POST /v1/collections"]);

    handleBenchmarkSignal("SIGINT");
    expect(shouldStartCollection()).toBe(false);
    const cleanup = cleanupBenchmarkProcess({ timeoutMs: 2_000 });
    const second = await withCollection(
      {
        async request(method: string, path: string) {
          calls.push(`next ${method} ${path}`);

          return { status: 201 };
        },
      },
      "benchnext",
      async () => ({ samples: [], elapsedMs: 0, failures: [] }),
    );

    expect(second.failures).toEqual([{ check: "workload", message: "benchmark interrupted" }]);
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
    expect(calls.some((call) => call.includes("benchnext"))).toBe(false);

    releaseCreate();
    await first;
    await cleanup;

    expect(calls.some((call) => call === "DELETE /v1/collections/benchinflight")).toBe(true);
    expect(calls.some((call) => call.includes(SECRET_URL))).toBe(false);
  });

  it("stops spawned servers when an in-flight create does not settle in time", async () => {
    resetBenchmarkSignalsForTests();
    const stopped: string[] = [];
    trackInFlightCreate({
      settled: new Promise(() => {}),
      deleteAfter: async () => {},
    });
    trackServerStop(async () => {
      stopped.push("server");
    });

    const started = Date.now();
    await cleanupBenchmarkProcess({ timeoutMs: 40 });

    expect(Date.now() - started).toBeLessThan(500);
    expect(stopped).toEqual(["server"]);
  });

  it("drops an already exited listen failure and does not signal that pid again", async () => {
    resetBenchmarkSignalsForTests();
    const pid = 4_200_000_091;
    const signals: number[] = [];
    trackProcessGroup(pid, () => true);

    await abandonFailedListen(fakeChild(pid, true), {
      waitMs: 20,
      signalGroup: (target) => {
        signals.push(target);
      },
    });
    killTrackedProcessGroups("SIGKILL", (target) => {
      signals.push(target);
    });

    expect(signals).toEqual([]);
    expect(trackedProcessGroups()).not.toContain(pid);
  });

  it("keeps a still-running listen failure tracked until that child exits", async () => {
    resetBenchmarkSignalsForTests();
    const pid = 4_200_000_092;
    const child = fakeChild(pid, false);
    const signals: number[] = [];
    trackProcessGroup(pid, () => child.hasExited());

    await abandonFailedListen(child, {
      waitMs: 20,
      signalGroup: (target) => {
        signals.push(target);

        throw new Error("ESRCH");
      },
    });

    expect(signals).toEqual([pid]);
    expect(trackedProcessGroups()).toContain(pid);

    child.die();

    expect(trackedProcessGroups()).not.toContain(pid);
    killTrackedProcessGroups("SIGKILL", (target) => {
      signals.push(target);
    });
    expect(signals).toEqual([pid]);
  });

  it("does not SIGKILL a bare pid after the original child has exited", () => {
    resetBenchmarkSignalsForTests();
    const pid = 4_200_000_093;
    const sent: number[] = [];
    trackProcessGroup(pid, () => true);

    killTrackedProcessGroups("SIGKILL", (target) => {
      sent.push(target);

      throw new Error("ESRCH");
    });

    expect(sent).toEqual([]);
    expect(trackedProcessGroups()).not.toContain(pid);
  });

  it("keeps a slow server's process group tracked so exit can still SIGKILL it", async () => {
    resetBenchmarkSignalsForTests();
    const groupPid = 4_200_000_077;
    let releaseStop: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let exited = false;
    let pending: Promise<void> = Promise.resolve();
    trackProcessGroup(groupPid);
    trackServerStop(() => {
      pending = finishServerStop(
        groupPid,
        () => gate,
        () => exited,
      );

      return pending;
    });

    await cleanupBenchmarkProcess({ timeoutMs: 20 });

    expect(trackedProcessGroups()).toContain(groupPid);

    exited = true;
    releaseStop();
    await pending;

    expect(trackedProcessGroups()).not.toContain(groupPid);
  });

  it("deletes tracked collections and stops spawned servers on interrupt cleanup", async () => {
    const deleted: string[] = [];
    const stopped: string[] = [];
    trackCollectionDelete(async () => {
      deleted.push("benchcol");
    });
    trackServerStop(async () => {
      stopped.push("server");
    });

    await cleanupBenchmarkProcess();

    expect(deleted).toEqual(["benchcol"]);
    expect(stopped).toEqual(["server"]);
    expect(handleBenchmarkSignal("SIGINT")).toEqual({ exitCode: 130, force: false });
    expect(benchmarkExitCode()).toBe(130);
    expect(handleBenchmarkSignal("SIGTERM")).toEqual({ exitCode: 143, force: true });
  });
});

function fakeChild(pid: number, initiallyExited: boolean): SpawnedChild & { die(): void; hasExited(): boolean } {
  let exited = initiallyExited;
  const listeners: Array<() => void> = [];

  return {
    pid,
    hasExited: () => exited,
    onExit(listener: () => void) {
      listeners.push(listener);
    },
    die() {
      exited = true;

      for (const listener of listeners) {
        listener();
      }
    },
  };
}

describe("process samples", () => {
  it("reads utime, stime, and RSS from proc text", () => {
    const stat = "12 (node proc) S 1 1 1 0 -1 0 0 0 0 0 10 20 0 0\n";

    expect(parseProcStat(stat)).toEqual({ utime: 10, stime: 20 });
    expect(parseVmRss("Name:\tnode\nVmRSS:\t   4096 kB\n")).toBe(4096 * 1024);
    expect(cpuMsFromTicks(100, 100)).toBe(1000);
    expect(parseProcStat("no comm")).toBeNull();
    expect(parseChildPids("  12 34\n")).toEqual([12, 34]);
    expect(parseChildPids("")).toEqual([]);
    expect(parseChildPids("nope")).toEqual([]);
  });
});
