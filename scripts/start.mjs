import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

export function startPlan(rootDir = root) {
  const cli = join(rootDir, "dist", "cli.js");
  const compiler = join(rootDir, "node_modules", "typescript", "bin", "tsc");

  if (!needsBuild(rootDir)) {
    return "run";
  }

  if (!existsSync(compiler)) {
    return existsSync(cli) ? "run" : "missing";
  }

  return "build";
}

export function needsBuild(rootDir = root) {
  const sourceRoot = join(rootDir, "src");
  const outputRoot = join(rootDir, "dist");
  const tsconfig = join(rootDir, "tsconfig.json");
  const sources = listTypeScript(sourceRoot);

  if (sources.length === 0) {
    return !existsSync(join(outputRoot, "cli.js"));
  }

  const configTime = existsSync(tsconfig) ? statSync(tsconfig).mtimeMs : 0;

  for (const source of sources) {
    const output = join(outputRoot, relative(sourceRoot, source).replace(/\.ts$/, ".js"));

    if (!existsSync(output)) {
      return true;
    }

    const outputTime = statSync(output).mtimeMs;

    if (statSync(source).mtimeMs > outputTime || configTime > outputTime) {
      return true;
    }
  }

  return false;
}

export function launchCompiled(rootDir = root) {
  const cli = join(rootDir, "dist", "cli.js");
  const compiler = join(rootDir, "node_modules", "typescript", "bin", "tsc");

  if (startPlan(rootDir) === "missing") {
    console.error("Cannot start LamedDB. dist/ is missing and TypeScript is not installed.");
    process.exit(1);
  }

  if (startPlan(rootDir) === "build") {
    const built = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], {
      cwd: rootDir,
      stdio: "inherit",
    });

    if (built.status !== 0) {
      process.exit(built.status ?? 1);
    }
  }

  if (!existsSync(cli)) {
    console.error("Cannot start LamedDB. dist/cli.js is missing.");
    process.exit(1);
  }

  const child = spawn(process.execPath, [cli], {
    cwd: rootDir,
    stdio: "inherit",
    env: process.env,
  });

  const forward = (signal) => {
    child.kill(signal);
  };

  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
}

function listTypeScript(dir) {
  if (!existsSync(dir)) {
    return [];
  }

  const files = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...listTypeScript(path));
    } else if (entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }

  return files;
}

const invoked = process.argv[1] ? fileURLToPath(pathToFileURL(process.argv[1])) : "";

if (invoked === fileURLToPath(import.meta.url)) {
  launchCompiled(root);
}
