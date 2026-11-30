import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { startLocalPostgres } from "../src/index.js";
import { dataDirFromEnv, plannerSettingsFromEnv } from "../src/validate.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const SECRET_URL = "postgres://lamed:s3cret-password@127.0.0.1:1/lamed";

describe("startup without a database URL", () => {
  it("starts a durable database from LAMEDDB_API_KEYS alone and keeps a record across a restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lamed-cli-"));
    const env = cliEnv(dataDir);

    try {
      const first = await startCli(env);

      const created = await request(first.url, "POST", "/v1/collections", {
        name: "orders",
        fields: { status: "string" },
      });
      const written = await request(first.url, "PUT", "/v1/collections/orders/records/ord_1", { status: "paid" });

      expect(created.status).toBe(201);
      expect(written.status).toBe(201);
      expect(first.output()).not.toContain("postgres://");
      await first.stop();

      const second = await startCli(env);

      try {
        const read = await request(second.url, "GET", "/v1/collections/orders/records/ord_1");

        expect(read.status).toBe(200);
        expect(read.body).toEqual({ id: "ord_1", version: 1, data: { status: "paid" } });
        expect(second.output()).not.toContain("postgres://");
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps the explicit memory engine off disk", async () => {
    const dataDir = join(await mkdtemp(join(tmpdir(), "lamed-mem-")), "unused");
    const env = cliEnv(dataDir);

    env.LAMEDDB_ENGINE = "memory";

    const first = await startCli(env);

    await request(first.url, "POST", "/v1/collections", { name: "orders", fields: { status: "string" } });
    await request(first.url, "PUT", "/v1/collections/orders/records/ord_1", { status: "paid" });
    await expect(stat(dataDir)).rejects.toThrow();
    await first.stop();

    const second = await startCli(env);

    try {
      const read = await request(second.url, "GET", "/v1/collections/orders/records/ord_1");

      expect(read.status).toBe(404);
    } finally {
      await second.stop();
    }
  }, 30_000);

  it("rejects an unknown engine and a memory engine combined with a database URL", async () => {
    const unknown = await runCli({ ...cliEnv(join(tmpdir(), "unused")), LAMEDDB_ENGINE: "sqlite" });
    const mixed = await runCli({ ...cliEnv(join(tmpdir(), "unused")), LAMEDDB_ENGINE: "memory", LAMEDDB_DATABASE_URL: SECRET_URL });

    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('LAMEDDB_ENGINE must be "memory" or "postgres"');
    expect(unknown.stdout).not.toContain("LamedDB listening");
    expect(mixed.code).not.toBe(0);
    expect(mixed.stderr).toContain("cannot be used with LAMEDDB_DATABASE_URL");
    expect(mixed.stderr).not.toContain("s3cret-password");
    expect(mixed.stdout).not.toContain("LamedDB listening");
  });

  it("rejects a bad planner setting and a blank data directory before listening", async () => {
    const dataDir = join(tmpdir(), `lamed-invalid-${Date.now()}`);
    const window = await runCli({ ...cliEnv(dataDir), LAMEDDB_PLANNER_WINDOW_MS: "0" });
    const count = await runCli({ ...cliEnv(dataDir), LAMEDDB_PLANNER_MIN_COUNT: "abc" });
    const cooldown = await runCli({ ...cliEnv(dataDir), LAMEDDB_PLANNER_COOLDOWN_MS: "0" });
    const blank = await runCli({ ...cliEnv(dataDir), LAMEDDB_DATA_DIR: "   " });

    expect(window.code).not.toBe(0);
    expect(window.stderr).toContain("LAMEDDB_PLANNER_WINDOW_MS");
    expect(window.stdout).not.toContain("LamedDB listening");
    expect(count.stderr).toContain("LAMEDDB_PLANNER_MIN_COUNT");
    expect(cooldown.stderr).toContain("LAMEDDB_PLANNER_COOLDOWN_MS");
    expect(blank.code).not.toBe(0);
    expect(blank.stderr).toContain("LAMEDDB_DATA_DIR");
    await expect(stat(dataDir)).rejects.toThrow();
    expect(() => dataDirFromEnv({ LAMEDDB_DATA_DIR: "ok\0no" })).toThrow(/LAMEDDB_DATA_DIR/);
    expect(() => plannerSettingsFromEnv({ LAMEDDB_PLANNER_WINDOW_MS: "0" })).toThrow(/LAMEDDB_PLANNER_WINDOW_MS/);
  });

  it("releases the directory lock when the socket path cannot be created", async () => {
    const dataDir = join(tmpdir(), "lamed-long", "p".repeat(90));

    await expect(startLocalPostgres(dataDir)).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(stat(join(dataDir, ".lameddb.lock"))).rejects.toThrow();

    const blocked = await mkdtemp(join(tmpdir(), "lamed-sock-"));

    try {
      await writeFile(join(blocked, "sock"), "not a directory");
      await expect(startLocalPostgres(blocked)).rejects.toThrow();
      await rm(join(blocked, "sock"));

      const started = await startLocalPostgres(blocked);

      await started.close();
    } finally {
      await rm(blocked, { recursive: true, force: true });
    }
  });

  it("lets only one of two processes own the directory", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lamed-race-lock-"));
    const holder = fileURLToPath(new URL("./hold-local-postgres.ts", import.meta.url));
    const first = spawn(process.execPath, [tsx, holder, dataDir], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
    const second = spawn(process.execPath, [tsx, holder, dataDir], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });

    try {
      const results = await Promise.all([waitForHolder(first), waitForHolder(second)]);
      const ready = results.filter((result) => result.ready);

      expect(ready).toHaveLength(1);
      expect(results.some((result) => result.output.includes("Another process is using this local database directory"))).toBe(true);
    } finally {
      first.kill("SIGKILL");
      second.kill("SIGKILL");
      await Promise.all([exited(first), exited(second)]);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

function cliEnv(dataDir: string): NodeJS.ProcessEnv {
  const env = { ...process.env };

  delete env.LAMEDDB_DATABASE_URL;
  delete env.LAMEDDB_ENGINE;

  env.LAMEDDB_API_KEYS = "dev-key";
  env.LAMEDDB_DATA_DIR = dataDir;
  env.HOST = "127.0.0.1";
  env.PORT = "0";

  return env;
}

interface RunningCli {
  url: string;
  output(): string;
  stop(): Promise<void>;
}

function waitForHolder(child: ChildProcess): Promise<{ ready: boolean; output: string }> {
  return new Promise((resolve) => {
    let output = "";

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
    });

    const finish = (): void => {
      resolve({ ready: output.includes("ready"), output });
    };

    const timer = setTimeout(finish, 20_000);

    child.once("exit", () => {
      clearTimeout(timer);
      finish();
    });
    child.stdout?.on("data", () => {
      if (output.includes("ready")) {
        clearTimeout(timer);
        finish();
      }
    });
  });
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    child.once("exit", () => resolve());
  });
}

function startCli(env: NodeJS.ProcessEnv): Promise<RunningCli> {
  const child = spawn(process.execPath, [tsx, "src/cli.ts"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    output += chunk;
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`server did not listen\n${output}`));
    }, 30_000);

    const onData = (): void => {
      const match = /LamedDB listening on (http:\/\/\S+)/.exec(output);

      if (match?.[1] === undefined) {
        return;
      }

      clearTimeout(timer);
      resolve({
        url: match[1],
        output: () => output,
        stop: () => stopChild(child),
      });
    };

    child.stdout?.on("data", onData);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`server exited before listening\n${output}`));
    });
  });
}

function runCli(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [tsx, "src/cli.ts"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 15_000);

    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }

  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 10_000);

    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function request(url: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const headers = new Headers({ authorization: "Bearer dev-key" });

  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(`${url}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();

  return { status: response.status, body: text === "" ? null : JSON.parse(text) as unknown };
}
