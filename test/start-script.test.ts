import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { needsBuild, startPlan } from "../scripts/start.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

describe("npm start build check", () => {
  it("rebuilds when a source is newer than its own output or the compiled file is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "lamed-start-"));
    const source = join(root, "src", "cli.ts");
    const other = join(root, "src", "storage", "store.ts");
    const output = join(root, "dist", "cli.js");
    const otherOutput = join(root, "dist", "storage", "store.js");
    const tsconfig = join(root, "tsconfig.json");

    await mkdir(join(root, "src", "storage"), { recursive: true });
    await mkdir(join(root, "dist", "storage"), { recursive: true });
    await writeFile(source, "export const value = 1;\n");
    await writeFile(other, "export const value = 2;\n");
    await writeFile(output, "export const value = 1;\n");
    await writeFile(otherOutput, "export const value = 2;\n");
    await writeFile(tsconfig, "{}\n");

    const older = new Date(Date.now() - 60_000);

    await utimes(source, older, older);
    await utimes(other, older, older);
    await utimes(output, older, older);
    await utimes(otherOutput, older, older);
    await utimes(tsconfig, older, older);
    expect(needsBuild(root)).toBe(false);

    const newer = new Date();

    await utimes(other, newer, newer);
    expect(needsBuild(root)).toBe(true);
    await utimes(otherOutput, newer, newer);
    expect(needsBuild(root)).toBe(false);
    await utimes(tsconfig, newer, newer);
    expect(needsBuild(root)).toBe(true);
    await utimes(output, newer, newer);
    await utimes(otherOutput, newer, newer);
    expect(needsBuild(root)).toBe(false);
    await writeFile(join(root, "src", "missing.ts"), "export const value = 3;\n");
    expect(needsBuild(root)).toBe(true);
  });

  it("runs an existing dist when TypeScript is not installed", async () => {
    const root = await mkdtemp(join(tmpdir(), "lamed-start-plan-"));
    const source = join(root, "src", "cli.ts");
    const output = join(root, "dist", "cli.js");

    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(source, "export const value = 1;\n");
    await writeFile(output, "export const value = 1;\n");

    const older = new Date(Date.now() - 60_000);
    const newer = new Date();

    await utimes(output, older, older);
    await utimes(source, newer, newer);
    expect(needsBuild(root)).toBe(true);
    expect(startPlan(root)).toBe("run");
    await rm(output);
    expect(startPlan(root)).toBe("missing");
  });

  it("stops the compiled server when npm start is stopped", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "lamed-start-stop-"));
    const child = spawn(process.execPath, ["scripts/start.mjs"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        LAMEDDB_API_KEYS: "dev-key",
        LAMEDDB_ENGINE: "memory",
        LAMEDDB_DATA_DIR: dataDir,
        HOST: "127.0.0.1",
        PORT: "0",
      },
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

    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`server did not listen\n${output}`));
      }, 60_000);
      const onData = (): void => {
        const match = /LamedDB listening on (http:\/\/\S+)/.exec(output);

        if (match?.[1] === undefined) {
          return;
        }

        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      };
      const onExit = (): void => {
        clearTimeout(timer);
        reject(new Error(`server exited before listening\n${output}`));
      };

      child.stdout?.on("data", onData);
      child.once("exit", onExit);
    });

    child.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 10_000);

      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });

    expect(code, output).toBe(0);
    await expect(fetch(url)).rejects.toThrow();
  }, 70_000);
});