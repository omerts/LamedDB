import { randomBytes } from "node:crypto";

import { workloadNames } from "./names.js";

export type LayoutName = "memory" | "postgres";
export type BenchMode = "spawn" | "external";
export type DatabasePlacement = "none" | "local-docker" | "managed" | "unspecified";

export class BenchConfigError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = "BenchConfigError";
  }
}

export interface LayoutSpec {
  name: LayoutName;
  run: boolean;
  skipReason?: string;
  placement: DatabasePlacement;
  placementNote: string;
}

export interface BenchSettings {
  durationMs: number;
  warmupMs: number;
  concurrency: number;
  mixConcurrencies: number[];
  seed: number;
  noiseRatio: number;
  changeLogMax: number;
  listRecords: number;
  timeoutMs: number;
  startTimeoutMs: number;
  reportPath: string;
}

export interface BenchConfig {
  mode: BenchMode;
  settings: BenchSettings;
  /** Set only when targeting a server that is already running. Never print this. */
  baseUrl?: string;
  /** Never print this. */
  apiKey: string;
  /** Set only for a PostgreSQL layout the benchmarker starts. Never print this. */
  databaseUrl?: string;
  layouts: LayoutSpec[];
  workloads: string[];
}

const DEFAULTS = {
  durationMs: 1000,
  warmupMs: 200,
  concurrency: 4,
  mix: "1,4,8",
  seed: 1,
  noiseRatio: 0.1,
  changeLogMax: 1024,
  listRecords: 80,
  timeoutMs: 10_000,
  startTimeoutMs: 20_000,
  reportPath: "lameddb-bench.json",
} as const;

type Env = Record<string, string | undefined>;

/** Read the CLI environment. Messages name the variable and never include its value. */
export function parseBenchConfig(env: Env, args: readonly string[] = []): BenchConfig {
  const reportPath = readReportPath(env, args);
  const settings: BenchSettings = {
    durationMs: readInt(env, "LAMEDDB_BENCH_DURATION_MS", DEFAULTS.durationMs, 1, 3_600_000),
    warmupMs: readInt(env, "LAMEDDB_BENCH_WARMUP_MS", DEFAULTS.warmupMs, 0, 600_000),
    concurrency: readInt(env, "LAMEDDB_BENCH_CONCURRENCY", DEFAULTS.concurrency, 1, 256),
    mixConcurrencies: readMix(env.LAMEDDB_BENCH_MIX),
    seed: readInt(env, "LAMEDDB_BENCH_SEED", DEFAULTS.seed, 0, Number.MAX_SAFE_INTEGER),
    noiseRatio: readNoise(env.LAMEDDB_BENCH_NOISE),
    changeLogMax: readInt(env, "LAMEDDB_BENCH_CHANGE_LOG_MAX", DEFAULTS.changeLogMax, 1, 100_000),
    listRecords: readInt(env, "LAMEDDB_BENCH_LIST_RECORDS", DEFAULTS.listRecords, 2, 2_000),
    timeoutMs: readInt(env, "LAMEDDB_BENCH_TIMEOUT_MS", DEFAULTS.timeoutMs, 1, 120_000),
    startTimeoutMs: DEFAULTS.startTimeoutMs,
    reportPath,
  };
  const target = readTarget(env);
  const databaseUrl = readDatabaseUrl(env);

  if (target.mode === "external") {
    const layout = readExternalLayout(env.LAMEDDB_BENCH_LAYOUT);
    const placement = layout === "postgres" ? classifyDatabaseUrl(databaseUrl) : nonePlacement();

    return {
      mode: "external",
      settings,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
      layouts: externalLayouts(layout, placement),
      workloads: workloadNames(settings.mixConcurrencies),
    };
  }

  return {
    mode: "spawn",
    settings,
    apiKey: randomBytes(24).toString("hex"),
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    layouts: spawnLayouts(databaseUrl),
    workloads: workloadNames(settings.mixConcurrencies),
  };
}

export function spawnLayouts(databaseUrl: string | undefined): LayoutSpec[] {
  return [
    {
      name: "memory",
      run: true,
      placement: "none",
      placementNote:
        "In-memory store through the router. This server is started with LAMEDDB_ENGINE=memory and without LAMEDDB_DATABASE_URL.",
    },
    databaseUrl === undefined ? skippedPostgres("LAMEDDB_DATABASE_URL is not set") : runningPostgres(databaseUrl),
  ];
}

export function skippedPostgres(reason: string): LayoutSpec {
  return {
    name: "postgres",
    run: false,
    skipReason: reason,
    placement: "none",
    placementNote: "PostgreSQL was not run. Memory results are not a PostgreSQL result.",
  };
}

export function postgresSkipLine(reason: string): string {
  return `benchmark: skipping PostgreSQL layout: ${reason}. Memory results are not a PostgreSQL result.`;
}

/**
 * Environment for one server the benchmarker starts.
 * The memory child never receives a database URL, even when the parent has one.
 */
export function serverEnvironment(
  parent: Env,
  layout: LayoutName,
  options: { apiKey: string; databaseUrl?: string; changeLogMax: number; port: number },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  delete env.LAMEDDB_DATABASE_URL;
  delete env.LAMEDDB_URL;
  delete env.LAMEDDB_API_KEY;
  delete env.LAMEDDB_ENGINE;
  env.LAMEDDB_API_KEYS = options.apiKey;
  env.HOST = "127.0.0.1";
  env.PORT = String(options.port);
  env.LAMEDDB_CHANGE_LOG_MAX = String(options.changeLogMax);

  if (layout === "postgres") {
    if (options.databaseUrl === undefined || options.databaseUrl.trim() === "") {
      throw new BenchConfigError("benchmark: refusing to start the PostgreSQL layout without LAMEDDB_DATABASE_URL");
    }

    env.LAMEDDB_ENGINE = "postgres";
    env.LAMEDDB_DATABASE_URL = options.databaseUrl;
  } else {
    env.LAMEDDB_ENGINE = "memory";
  }

  assertLayoutEnv(layout, env);

  return env;
}

/** Memory with a database URL, or PostgreSQL without one, must not be reported. */
export function assertLayoutEnv(layout: LayoutName, env: Env): void {
  const hasDatabase = typeof env.LAMEDDB_DATABASE_URL === "string" && env.LAMEDDB_DATABASE_URL.trim() !== "";

  if (layout === "memory" && hasDatabase) {
    throw new BenchConfigError("benchmark: refusing to report a memory run that has LAMEDDB_DATABASE_URL set");
  }

  if (layout === "memory" && env.LAMEDDB_ENGINE !== "memory") {
    throw new BenchConfigError("benchmark: refusing to report a memory run that is not LAMEDDB_ENGINE=memory");
  }

  if (layout === "postgres" && !hasDatabase) {
    throw new BenchConfigError("benchmark: refusing to report a PostgreSQL run without LAMEDDB_DATABASE_URL");
  }
}

export function classifyDatabaseUrl(url: string | undefined): { placement: DatabasePlacement; note: string } {
  if (url === undefined) {
    return {
      placement: "unspecified",
      note: "PostgreSQL placement was not classified because LAMEDDB_DATABASE_URL is unset. This run does not claim local/docker or a managed instance.",
    };
  }

  let hostname = "";

  try {
    const parsed = new URL(url);
    hostname = parsed.hostname || parsed.searchParams.get("host") || "";
  } catch {
    return {
      placement: "unspecified",
      note: "PostgreSQL placement could not be classified from LAMEDDB_DATABASE_URL. This run does not claim local/docker or a managed instance.",
    };
  }

  if (isLocalHost(hostname)) {
    return {
      placement: "local-docker",
      note: "PostgreSQL is local/docker, not a managed instance.",
    };
  }

  return {
    placement: "managed",
    note: "PostgreSQL is a remote or managed instance, not local/docker.",
  };
}

/** Replace known secret strings. Values shorter than 4 characters are left alone. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  const pieces = secretPieces(secrets);
  let redacted = text;

  for (const secret of pieces) {
    redacted = redacted.split(secret).join("[redacted]");
  }

  return redacted;
}

export function textContainsSecret(text: string, secrets: readonly (string | undefined)[]): boolean {
  return secretPieces(secrets).some((secret) => text.includes(secret));
}

export function secretPieces(secrets: readonly (string | undefined)[]): string[] {
  const found: string[] = [];

  for (const secret of secrets) {
    if (secret === undefined || secret.length < 4) {
      continue;
    }

    found.push(secret);

    try {
      const parsed = new URL(secret);

      if (parsed.password.length >= 8) {
        found.push(decodeURIComponent(parsed.password));
      }

      if (parsed.username.length >= 8) {
        found.push(decodeURIComponent(parsed.username));
      }
    } catch {
      // Not a URL. The raw value is already included.
    }
  }

  return [...new Set(found)].sort((left, right) => right.length - left.length);
}

function externalLayouts(layout: LayoutName, placement: { placement: DatabasePlacement; note: string }): LayoutSpec[] {
  if (layout === "memory") {
    return [
      {
        name: "memory",
        run: true,
        placement: "none",
        placementNote: "In-memory label from LAMEDDB_BENCH_LAYOUT. The benchmarker did not start this server.",
      },
      skippedPostgres("this run targets one server with LAMEDDB_BENCH_LAYOUT=memory and does not start PostgreSQL"),
    ];
  }

  return [
    {
      name: "memory",
      run: false,
      skipReason: "this run targets one server with LAMEDDB_BENCH_LAYOUT=postgres and does not start the in-memory store",
      placement: "none",
      placementNote: "Memory was not run.",
    },
    {
      name: "postgres",
      run: true,
      placement: placement.placement,
      placementNote: `${placement.note} The benchmarker did not start this server.`,
    },
  ];
}

function runningPostgres(databaseUrl: string): LayoutSpec {
  const placement = classifyDatabaseUrl(databaseUrl);

  return {
    name: "postgres",
    run: true,
    placement: placement.placement,
    placementNote: `${placement.note} Store is PostgreSQL through the router.`,
  };
}

function nonePlacement(): { placement: DatabasePlacement; note: string } {
  return { placement: "none", note: "" };
}

function readTarget(env: Env): { mode: "spawn" } | { mode: "external"; baseUrl: string; apiKey: string } {
  const url = blankToUnset(env.LAMEDDB_URL);
  const key = blankToUnset(env.LAMEDDB_API_KEY);

  if (url === undefined && key === undefined) {
    return { mode: "spawn" };
  }

  if (url === undefined) {
    throw new BenchConfigError("benchmark: LAMEDDB_URL is required");
  }

  if (key === undefined) {
    throw new BenchConfigError("benchmark: LAMEDDB_API_KEY is required");
  }

  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new BenchConfigError("benchmark: LAMEDDB_API_KEY must be a non-empty printable ASCII string");
  }

  return { mode: "external", baseUrl: validateBaseUrl(url), apiKey: key };
}

function validateBaseUrl(value: string): string {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    throw new BenchConfigError("benchmark: LAMEDDB_URL must be an http or https URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BenchConfigError("benchmark: LAMEDDB_URL must be an http or https URL");
  }

  return value.replace(/\/+$/, "");
}

function readDatabaseUrl(env: Env): string | undefined {
  if (env.LAMEDDB_DATABASE_URL === undefined) {
    return undefined;
  }

  if (typeof env.LAMEDDB_DATABASE_URL !== "string" || env.LAMEDDB_DATABASE_URL.trim() === "") {
    throw new BenchConfigError(
      "benchmark: LAMEDDB_DATABASE_URL is set but empty. Unset it to measure memory only, or set a PostgreSQL URL.",
    );
  }

  return env.LAMEDDB_DATABASE_URL.trim();
}

function readExternalLayout(value: string | undefined): LayoutName {
  const layout = blankToUnset(value);

  if (layout === "memory" || layout === "postgres") {
    return layout;
  }

  throw new BenchConfigError(
    "benchmark: LAMEDDB_BENCH_LAYOUT is required when LAMEDDB_URL is set. Expected memory or postgres.",
  );
}

function readReportPath(env: Env, args: readonly string[]): string {
  let fromArg: string | undefined;
  let sawReport = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--report") {
      const next = args[index + 1];

      if (next === undefined || next.startsWith("--")) {
        throw new BenchConfigError("benchmark: --report requires a path");
      }

      if (sawReport) {
        throw new BenchConfigError("benchmark: --report was provided more than once");
      }

      sawReport = true;
      fromArg = next;
      index += 1;

      continue;
    }

    if (arg !== undefined && arg.startsWith("--")) {
      throw new BenchConfigError("benchmark: unknown argument");
    }

    if (arg !== undefined) {
      throw new BenchConfigError("benchmark: unknown argument");
    }
  }

  const fromEnv = blankToUnset(env.LAMEDDB_BENCH_REPORT);

  return fromArg ?? fromEnv ?? DEFAULTS.reportPath;
}

function readMix(value: string | undefined): number[] {
  const raw = blankToUnset(value) ?? DEFAULTS.mix;
  const parts = raw.split(",");
  const concurrencies: number[] = [];

  for (const part of parts) {
    const trimmed = part.trim();

    if (!/^\d+$/.test(trimmed)) {
      throw new BenchConfigError("benchmark: LAMEDDB_BENCH_MIX must be a comma-separated list of concurrencies");
    }

    const parsed = Number(trimmed);

    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 256) {
      throw new BenchConfigError("benchmark: LAMEDDB_BENCH_MIX must be a comma-separated list of concurrencies");
    }

    if (concurrencies.includes(parsed)) {
      throw new BenchConfigError("benchmark: LAMEDDB_BENCH_MIX repeats a concurrency");
    }

    concurrencies.push(parsed);
  }

  if (concurrencies.length === 0) {
    throw new BenchConfigError("benchmark: LAMEDDB_BENCH_MIX must list at least one concurrency");
  }

  return concurrencies;
}

function readNoise(value: string | undefined): number {
  const raw = blankToUnset(value);

  if (raw === undefined) {
    return DEFAULTS.noiseRatio;
  }

  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new BenchConfigError("benchmark: LAMEDDB_BENCH_NOISE must be a number from 0 to 1");
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new BenchConfigError("benchmark: LAMEDDB_BENCH_NOISE must be a number from 0 to 1");
  }

  return parsed;
}

function readInt(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];

  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  if (!/^\d+$/.test(raw.trim())) {
    throw new BenchConfigError(`benchmark: ${name} must be an integer from ${min} to ${max}`);
  }

  const parsed = Number(raw.trim());

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new BenchConfigError(`benchmark: ${name} must be an integer from ${min} to ${max}`);
  }

  return parsed;
}

function blankToUnset(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();

  return trimmed === "" ? undefined : trimmed;
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (host === "" || host === "localhost" || host === "host.docker.internal") {
    return true;
  }

  if (host.endsWith(".localhost")) {
    return true;
  }

  return host === "127.0.0.1" || host === "::1" || host === "0.0.0.0" || host === "::";
}
