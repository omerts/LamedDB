/**
 * Interrupt cleanup for a benchmark process.
 * Handlers are installed only when the CLI or a spawned server starts, so unit tests
 * can drive the same registry without exiting the test runner.
 */

type AsyncCleanup = () => Promise<void>;

interface InFlightCreate {
  /** Resolves when the create request has returned or thrown. */
  settled: Promise<void>;
  /** DELETE attempted only after `settled`. Errors stay inside the callback. */
  deleteAfter: () => Promise<void>;
}

const collectionDeletes = new Set<AsyncCleanup>();
const inflightCreates = new Set<InFlightCreate>();
const serverStops = new Set<AsyncCleanup>();
const processGroups = new Set<number>();

const CLEANUP_TIMEOUT_MS = 5_000;

let aborting = false;
let pendingExitCode = 0;
let handlersInstalled = false;

export function benchmarkAborted(): boolean {
  return aborting;
}

/** False once SIGINT or SIGTERM has been handled. Callers must not start new work. */
export function shouldStartCollection(): boolean {
  return !aborting;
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

/**
 * Register a create that is already in flight.
 * Interrupt cleanup waits for `settled`, then calls `deleteAfter`.
 */
export function trackInFlightCreate(create: InFlightCreate): () => void {
  inflightCreates.add(create);

  return () => {
    inflightCreates.delete(create);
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

/** Groups still registered. Interrupt exit SIGKILLs these. */
export function trackedProcessGroups(): number[] {
  return [...processGroups];
}

/**
 * Delete throwaway collections, then stop spawned servers.
 * In-flight creates are deleted only after the create request settles.
 * An unresponsive create or delete does not wait past `timeoutMs`.
 * Errors stay internal and are not logged.
 */
export async function cleanupBenchmarkProcess(options?: { timeoutMs?: number }): Promise<void> {
  const deadline = Date.now() + (options?.timeoutMs ?? CLEANUP_TIMEOUT_MS);

  const deletes = [...collectionDeletes];
  collectionDeletes.clear();

  for (const remove of deletes) {
    await runWithin(remove, remaining(deadline));
  }

  while (inflightCreates.size > 0 && Date.now() < deadline) {
    const batch = [...inflightCreates];

    for (const create of batch) {
      inflightCreates.delete(create);
    }

    for (const create of batch) {
      await waitAtMost(create.settled, remaining(deadline));
      await runWithin(create.deleteAfter, remaining(deadline));
    }
  }

  const stops = [...serverStops];
  serverStops.clear();

  for (const stop of stops) {
    // Graceful stop can outlive this function. Do not wait out its SIGTERM
    // timer, and do not treat that as the process being gone.
    void stop().then(
      () => undefined,
      () => undefined,
    );
  }

  killTrackedProcessGroups("SIGKILL");
}

function remaining(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

async function runWithin(start: () => Promise<void>, ms: number): Promise<void> {
  let work: Promise<void>;

  try {
    work = start();
  } catch {
    return;
  }

  if (ms <= 0) {
    void work.then(
      () => undefined,
      () => undefined,
    );

    return;
  }

  await waitAtMost(work, ms);
}

async function waitAtMost(work: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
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
      killTrackedProcessGroups("SIGKILL");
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
  inflightCreates.clear();
  serverStops.clear();
  processGroups.clear();
}
