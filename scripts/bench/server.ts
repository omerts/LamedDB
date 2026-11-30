import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "./config.js";
import { serverProcessPid } from "./proc.js";
import { installBenchmarkSignalHandlers, trackProcessGroup, trackServerStop, untrackProcessGroup } from "./signals.js";

const LISTEN = /LamedDB listening on (http:\/\/\S+)/;

export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export interface StartedServer {
  url: string;
  pid: number;
  stop(): Promise<void>;
}

/**
 * Start `src/cli.ts` the same way `npm run dev` does.
 * The listening URL is returned to the caller and is not logged here.
 */
export async function startBenchServer(options: {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  secrets: readonly (string | undefined)[];
}): Promise<StartedServer> {
  const root = repoRoot();
  const tsx = resolve(root, "node_modules/tsx/dist/cli.mjs");

  if (!existsSync(tsx)) {
    throw new Error("benchmark: tsx is not installed. Run npm install.");
  }

  installBenchmarkSignalHandlers();
  const child = spawn(process.execPath, [tsx, "src/cli.ts"], {
    cwd: root,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (child.pid !== undefined) {
    trackProcessGroup(child.pid, () => childHasExited(child));
  }
  let stdout = "";
  let stderr = "";

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < 16_384) {
      stdout += chunk;
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 16_384) {
      stderr += chunk;
    }
  });

  const url = await waitForListen(child, options.timeoutMs, () => redactSecrets(stderr, options.secrets).slice(0, 500), () => stdout);

  if (child.pid === undefined) {
    throw new Error("benchmark: server process did not start");
  }

  const groupPid = child.pid;
  const stop = (): Promise<void> =>
    finishServerStop(
      groupPid,
      () => stopChild(child),
      () => childHasExited(child),
    );
  const untrackStop = trackServerStop(stop);

  return {
    url,
    pid: serverProcessPid(groupPid),
    stop: async () => {
      untrackStop();
      await stop();
    },
  };
}

async function waitForListen(
  child: ChildProcess,
  timeoutMs: number,
  stderrText: () => string,
  stdoutText: () => string,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let closed = false;
    const timer = setTimeout(() => {
      finish(new Error("benchmark: server did not start listening"));
    }, timeoutMs);

    const onData = (): void => {
      const match = LISTEN.exec(stdoutText());

      if (match?.[1] !== undefined) {
        finish(undefined, match[1]);
      }
    };

    const onExit = (): void => {
      const detail = stderrText().trim();
      const message = detail === "" ? "benchmark: server exited before listening" : `benchmark: server exited before listening. ${detail}`;

      finish(new Error(message));
    };

    const onError = (): void => {
      finish(new Error("benchmark: server process failed to start"));
    };

    function finish(error: Error | undefined, url?: string): void {
      if (closed) {
        return;
      }

      closed = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);

      if (error !== undefined || url === undefined) {
        void abandonFailedListen(spawnedChild(child)).then(() => {
          reject(error ?? new Error("benchmark: server did not start listening"));
        });

        return;
      }

      resolvePromise(url);
    }

    child.stdout?.on("data", onData);
    child.on("exit", onExit);
    child.on("error", onError);
    onData();
  });
}

export interface SpawnedChild {
  pid: number | undefined;
  hasExited(): boolean;
  onExit(listener: () => void): void;
}

/**
 * Listen failed. SIGKILL the group only while this child is still alive, wait
 * briefly, and drop the pid once the child has exited. A child that is still
 * alive stays tracked, and is removed when it later exits.
 */
export async function abandonFailedListen(
  child: SpawnedChild,
  options?: { waitMs?: number; signalGroup?: (pid: number, signal: NodeJS.Signals) => void },
): Promise<void> {
  const pid = child.pid;

  if (pid === undefined) {
    return;
  }

  const signalGroup = options?.signalGroup ?? ((target: number, signal: NodeJS.Signals) => {
    process.kill(-target, signal);
  });

  if (!child.hasExited()) {
    try {
      signalGroup(pid, "SIGKILL");
    } catch {
      // Group signal failed. Do not signal the bare pid.
    }

    if (!child.hasExited()) {
      await Promise.race([
        new Promise<void>((resolve) => {
          child.onExit(() => {
            resolve();
          });
        }),
        delay(options?.waitMs ?? 200),
      ]);
    }
  }

  if (child.hasExited()) {
    untrackProcessGroup(pid);

    return;
  }

  child.onExit(() => {
    untrackProcessGroup(pid);
  });
}

function spawnedChild(child: ChildProcess): SpawnedChild {
  return {
    pid: child.pid,
    hasExited: () => childHasExited(child),
    onExit(listener: () => void) {
      child.once("exit", () => {
        listener();
      });
    },
  };
}

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Drop the process group only after the child has exited.
 * A stop that is still waiting must leave the group tracked so interrupt
 * cleanup and process exit can SIGKILL it.
 */
export async function finishServerStop(
  groupPid: number,
  stopChildWork: () => Promise<void>,
  childHasExited: () => boolean,
): Promise<void> {
  try {
    await stopChildWork();
  } finally {
    if (childHasExited()) {
      untrackProcessGroup(groupPid);
    }
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  signalSpawnedGroup(child, "SIGTERM");
  const exited = await Promise.race([
    once(child, "exit").then(
      () => true,
      () => true,
    ),
    delay(5_000).then(() => false),
  ]);

  if (!exited && child.exitCode === null && child.signalCode === null) {
    signalSpawnedGroup(child, "SIGKILL");
    await Promise.race([
      once(child, "exit").then(
        () => undefined,
        () => undefined,
      ),
      delay(2_000),
    ]);
  }
}

function signalSpawnedGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;

  if (pid === undefined || childHasExited(child)) {
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    // The group signal failed. Do not signal the bare pid.
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}
