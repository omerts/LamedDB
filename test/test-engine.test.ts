import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { runSplitSuite } from "./split-suite-runner.js";
import {
  POSTGRES_CONFORMANCE_SKIP,
  POSTGRES_SPLIT_SKIP,
  POSTGRES_URL_REQUIRED,
  conformanceInclude,
  conformancePlan,
  parseTestEngine,
  parseTestLayout,
  unknownEngineMessage,
} from "./test-engine.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

describe("LAMEDDB_TEST_ENGINE", () => {
  it("defaults to memory even when a database URL is set", () => {
    expect(conformancePlan({})).toEqual({ engine: "memory", layout: "single" });
    expect(conformancePlan({ LAMEDDB_TEST_ENGINE: "  " })).toEqual({ engine: "memory", layout: "single" });
    expect(
      conformancePlan({ LAMEDDB_TEST_ENGINE: "memory", LAMEDDB_TEST_DATABASE_URL: "postgres://db/lamed" }),
    ).toEqual({
      engine: "memory",
      layout: "single",
      databaseUrl: "postgres://db/lamed",
    });
    expect(conformancePlan({ LAMEDDB_TEST_DATABASE_URL: "  postgres://db/lamed  " })).toEqual({
      engine: "memory",
      layout: "single",
      databaseUrl: "postgres://db/lamed",
    });
    expect(
      conformancePlan({ LAMEDDB_TEST_ENGINE: "postgres", LAMEDDB_TEST_DATABASE_URL: "postgres://db/lamed" }),
    ).toEqual({
      engine: "postgres",
      layout: "single",
      databaseUrl: "postgres://db/lamed",
    });
    expect(parseTestLayout("split")).toBe("split");
    expect(conformancePlan({ LAMEDDB_TEST_LAYOUT: " split " }).layout).toBe("split");
  });

  it("rejects an unknown engine instead of selecting memory", () => {
    expect(() => parseTestEngine("duckdb")).toThrow(unknownEngineMessage("duckdb"));
    expect(() => parseTestEngine("Memory")).toThrow(/does not fall back to memory/);
    expect(() => conformancePlan({ LAMEDDB_TEST_ENGINE: "duckdb" })).toThrow(unknownEngineMessage("duckdb"));
    expect(() => conformanceInclude({ LAMEDDB_TEST_ENGINE: "column" })).toThrow(/does not fall back to memory/);
  });

  it("rejects an unknown layout", () => {
    expect(() => parseTestLayout("hashed")).toThrow(/Unknown LAMEDDB_TEST_LAYOUT "hashed"/);
    expect(() => conformanceInclude({ LAMEDDB_TEST_LAYOUT: "both" })).toThrow(/LAMEDDB_TEST_LAYOUT/);
  });

  it("skips an explicit postgres run when the database URL is missing", () => {
    expect(conformanceInclude({ LAMEDDB_TEST_ENGINE: "postgres" })).toEqual({
      include: ["test/postgres-conformance-skip.test.ts"],
      exclude: ["**/node_modules/**", "**/.git/**"],
    });
    expect(conformanceInclude({ LAMEDDB_TEST_ENGINE: "postgres", LAMEDDB_TEST_DATABASE_URL: "   " }).include).toEqual([
      "test/postgres-conformance-skip.test.ts",
    ]);
    expect(conformanceInclude({}).include).toEqual(["test/**/*.test.ts"]);
    expect(conformanceInclude({}).exclude).toContain("test/postgres-conformance-skip.test.ts");
    expect(() => conformancePlan({ LAMEDDB_TEST_ENGINE: "postgres" })).toThrow(POSTGRES_URL_REQUIRED);
    expect(() => conformancePlan({ LAMEDDB_TEST_ENGINE: " postgres ", LAMEDDB_TEST_DATABASE_URL: "  " })).toThrow(
      /Refusing to use the in-memory engine/,
    );
  });

  it("does not include a database URL in the refusal", () => {
    const secret = "postgres://lamed:super-secret@127.0.0.1:1/lamed";
    const missing = errorFrom(() =>
      conformancePlan({ LAMEDDB_TEST_ENGINE: "postgres", LAMEDDB_TEST_DATABASE_URL: "   " }),
    );
    const unknown = errorFrom(() =>
      conformancePlan({ LAMEDDB_TEST_ENGINE: "duckdb", LAMEDDB_TEST_DATABASE_URL: secret }),
    );

    expect(missing.message).toBe(POSTGRES_URL_REQUIRED);
    expect(missing.message).not.toContain(secret);
    expect(missing.message).not.toContain("super-secret");
    expect(unknown.message).toBe(unknownEngineMessage("duckdb"));
    expect(unknown.message).not.toContain(secret);
    expect(unknown.message).not.toContain("super-secret");
  });

  it("fails a vitest run for an unknown engine and skips postgres when the URL is missing", async () => {
    const unknown = await runVitest({ LAMEDDB_TEST_ENGINE: "duckdb" });
    const skipped = await runVitest({ LAMEDDB_TEST_ENGINE: "postgres" });

    expect(unknown.code, unknown.output).not.toBe(0);
    expect(unknown.output).toContain(unknownEngineMessage("duckdb"));
    expect(skipped.code, skipped.output).toBe(0);
    expect(skipped.output).toContain(POSTGRES_CONFORMANCE_SKIP);
    expect(skipped.output).toMatch(/skipped/i);
    expect(skipped.output).not.toContain("collections API");
  }, 60_000);

  it("does not pass a targeted file when postgres was requested without a database URL", async () => {
    const targeted = await runVitest({ LAMEDDB_TEST_ENGINE: "postgres" }, ["test/collections.test.ts"]);

    expect(targeted.code, targeted.output).not.toBe(0);
    expect(targeted.output).toContain(POSTGRES_CONFORMANCE_SKIP);
    expect(targeted.output).not.toMatch(/Test Files\s+\d+ passed/);
  }, 60_000);

  it("skips the split-layout run when postgres was requested without a database URL", async () => {
    const info = captureInfo();

    try {
      const code = await runSplitSuite({ LAMEDDB_TEST_ENGINE: "postgres" });

      expect(code).toBe(0);
      expect(info.lines.join("\n")).toContain(POSTGRES_SPLIT_SKIP);
    } finally {
      info.restore();
    }

    expect(() => runSplitSuite({ LAMEDDB_TEST_ENGINE: "duckdb" })).toThrow(/does not fall back to memory/);
  });
});

function captureInfo(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const original = console.info;

  console.info = (...args: unknown[]) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };

  return {
    lines,
    restore() {
      console.info = original;
    },
  };
}

function errorFrom(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }

    throw error;
  }

  throw new Error("expected a thrown error");
}

function runVitest(
  overrides: NodeJS.ProcessEnv,
  args: readonly string[] = [],
): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };

  delete env.LAMEDDB_TEST_DATABASE_URL;
  delete env.LAMEDDB_TEST_LAYOUT;

  return collect(
    spawn(process.execPath, [vitest, "run", ...args], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

function collect(child: ChildProcess): Promise<{ code: number | null; output: string }> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
  });

  return once(child, "exit").then(([code]) => ({
    code: code as number | null,
    output: Buffer.concat([...stdout, ...stderr]).toString("utf8"),
  }));
}
