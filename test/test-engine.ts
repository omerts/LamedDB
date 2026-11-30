/** Engines the conformance suite can register. Anything else fails the run. */
export const TEST_ENGINES = ["memory", "postgres"] as const;

export type TestEngineName = (typeof TEST_ENGINES)[number];

export type TestLayout = "single" | "split";

export interface ConformanceFiles {
  include: string[];
  exclude: string[];
}

export interface ConformancePlan {
  engine: TestEngineName;
  layout: TestLayout;
  databaseUrl?: string;
}

const DEFAULT_EXCLUDE = ["**/node_modules/**", "**/.git/**"];

const SKIP_FILE = "test/postgres-conformance-skip.test.ts";

export const POSTGRES_CONFORMANCE_SKIP =
  "Skipping PostgreSQL conformance through the router: LAMEDDB_TEST_DATABASE_URL is not set.";

export const POSTGRES_SPLIT_SKIP =
  "Skipping split-layout PostgreSQL conformance: LAMEDDB_TEST_DATABASE_URL is not set.";

export const POSTGRES_ROUTED_CONTRACT_SKIP =
  "Skipping routed PostgreSQL store contract: LAMEDDB_TEST_DATABASE_URL is not set.";

export const POSTGRES_URL_REQUIRED =
  "LAMEDDB_TEST_ENGINE is postgres, but LAMEDDB_TEST_DATABASE_URL is not set. Refusing to use the in-memory engine.";

export function unknownEngineMessage(value: string): string {
  return `Unknown LAMEDDB_TEST_ENGINE "${value}". Expected "memory" or "postgres". The run does not fall back to memory.`;
}

/**
 * The engine named by `LAMEDDB_TEST_ENGINE`.
 * Unset or blank means the caller picks the default. Any other value throws.
 */
export function parseTestEngine(value: string | undefined): TestEngineName | undefined {
  if (value === undefined) {
    return undefined;
  }

  const engine = value.trim();

  if (engine === "") {
    return undefined;
  }

  if (engine === "memory" || engine === "postgres") {
    return engine;
  }

  throw new Error(unknownEngineMessage(engine));
}

/** `single` is the default. `split` uses two instances. Anything else throws. */
export function parseTestLayout(value: string | undefined): TestLayout {
  if (value === undefined) {
    return "single";
  }

  const layout = value.trim();

  if (layout === "" || layout === "single") {
    return "single";
  }

  if (layout === "split") {
    return "split";
  }

  throw new Error(`Unknown LAMEDDB_TEST_LAYOUT "${layout}". Expected "single" or "split".`);
}

export function configuredDatabaseUrl(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();

  if (trimmed === "") {
    return undefined;
  }

  return trimmed;
}

/** True when this run asked for PostgreSQL and there is no test database URL. */
export function postgresRequestedWithoutDatabase(env: NodeJS.ProcessEnv): boolean {
  return parseTestEngine(env.LAMEDDB_TEST_ENGINE) === "postgres" && databaseUrl(env) === undefined;
}

/**
 * Files vitest should load.
 * An explicit postgres run without a URL loads only the skip file, so the run
 * cannot pass by executing the in-memory suite.
 */
export function conformanceInclude(env: NodeJS.ProcessEnv): ConformanceFiles {
  parseTestEngine(env.LAMEDDB_TEST_ENGINE);
  parseTestLayout(env.LAMEDDB_TEST_LAYOUT);

  if (postgresRequestedWithoutDatabase(env)) {
    return {
      include: [SKIP_FILE],
      exclude: [...DEFAULT_EXCLUDE],
    };
  }

  return {
    include: ["test/**/*.test.ts"],
    exclude: [...DEFAULT_EXCLUDE, SKIP_FILE],
  };
}

/**
 * Engine and layout for one suite process.
 * Unset `LAMEDDB_TEST_ENGINE` uses memory, or PostgreSQL when the test URL is set.
 * An explicit `postgres` without that URL throws instead of selecting memory.
 */
export function conformancePlan(env: NodeJS.ProcessEnv): ConformancePlan {
  const requested = parseTestEngine(env.LAMEDDB_TEST_ENGINE);
  const layout = parseTestLayout(env.LAMEDDB_TEST_LAYOUT);
  const url = databaseUrl(env);
  const engine = selectedEngine(requested, url);
  const plan: ConformancePlan = { engine, layout };

  if (url !== undefined) {
    plan.databaseUrl = url;
  }

  return plan;
}

function selectedEngine(requested: TestEngineName | undefined, url: string | undefined): TestEngineName {
  if (requested === "memory") {
    return "memory";
  }

  if (requested === "postgres") {
    if (url === undefined) {
      throw new Error(POSTGRES_URL_REQUIRED);
    }

    return "postgres";
  }

  if (url !== undefined) {
    return "postgres";
  }

  return "memory";
}

function databaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  return configuredDatabaseUrl(env.LAMEDDB_TEST_DATABASE_URL);
}
