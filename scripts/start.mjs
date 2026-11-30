import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const distCli = join(root, "dist", "cli.js");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

if (needsBuild(root, distCli)) {
  const built = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
    cwd: root,
    stdio: "inherit",
  });

  if (built.status !== 0) {
    process.exit(built.status ?? 1);
  }
}

const started = spawnSync(process.execPath, [distCli], {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});

process.exit(started.status ?? 1);

function needsBuild(rootDir, output) {
  if (!existsSync(output)) {
    return true;
  }

  const builtAt = statSync(output).mtimeMs;

  return newestSource(join(rootDir, "src")) > builtAt;
}

function newestSource(dir) {
  let newest = 0;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSource(path));
    } else if (entry.name.endsWith(".ts")) {
      newest = Math.max(newest, statSync(path).mtimeMs);
    }
  }

  return newest;
}
