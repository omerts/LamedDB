/**
 * Interrupt cleanup for a benchmark process.
 * Handlers are installed only when the CLI or a spawned server starts, so unit tests
 * can drive the same registry without exiting the test runner.
 */

type AsyncCleanup = () => Promise<void>;

const collectionDeletes = new Set<AsyncCleanup>();
const serverStops = new Set<AsyncCleanup>();
const processGroups = new Set<number>();

let aborting = false;
let pendingExitCode = 0;
let handlersInstalled = false;

export function benchmarkAborted(): boolean {
  return aborting;
}

/** 130 for SIGINT and 143 for SIGTERM, once a signal has been handled. */
export function benchmarkExitCode(): number | null {
  if (!aborting) {
    return null;
  }

  return pendingExitCode;
}

export function handleBenchmarkSignal(signal: "SIGINT" | "SIGTERM"): { exitCode: number; force: boolean } {
  const exitCode = signal === "SIGINT" ? 130 : 143;

  if (aborting) {
    return { exitCode, force: true };
  }

  aborting = true;
  pendingExitCode = exitCode;

  return { exitCode, force: false };
}

export function trackCollectionDelete(remove: AsyncCleanup): () => void {
  collectionDeletes.add(remove);

  return () => {
    collectionDeletes.delete(remove);
  };
}

export function trackServerStop(stop: AsyncCleanup): () => void {
  serverStops.add(stop);

  return () => {
    serverStops.delete(stop);
  };
}

export function trackProcessGroup(pid: number): void {
  processGroups.add(pid);
}

export function untrackProcessGroup(pid: number): void {
  processGroups.delete(pid);
}

/** Delete throwaway collections, then stop spawned servers. Errors stay internal. */
export async function cleanupBenchmarkProcess(): Promise<void> {
  const deletes = [...collectionDeletes];
  collectionDeletes.clear();

  for (const remove of deletes) {
    try {
      await remove();
    } catch {
      // Best effort. The message is not logged; it can contain a target.
    }
  }

  const stops = [...serverStops];
  serverStops.clear();

  for (const stop of stops) {
    try {
      await stop();
    } catch {
      // The exit handler still signals any group that is left.
    }
  }
}

export function killTrackedProcessGroups(signal: NodeJS.Signals): void {
  for (const pid of processGroups) {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  }
}

export function installBenchmarkSignalHandlers(): void {
  if (handlersInstalled) {
    return;
  }

  handlersInstalled = true;

  const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    const plan = handleBenchmarkSignal(signal);

    if (plan.force) {
      killTrackedProcessGroups("SIGKILL");
      process.exit(plan.exitCode);
    }

    void cleanupBenchmarkProcess().finally(() => {
      process.exit(plan.exitCode);
    });
  };

  process.once("SIGINT", () => {
    onSignal("SIGINT");
  });
  process.once("SIGTERM", () => {
    onSignal("SIGTERM");
  });
  process.on("exit", () => {
    killTrackedProcessGroups("SIGKILL");
  });
}

/** Test hook. Does not remove process handlers that were already installed. */
export function resetBenchmarkSignalsForTests(): void {
  aborting = false;
  pendingExitCode = 0;
  collectionDeletes.clear();
  serverStops.clear();
  processGroups.clear();
}
