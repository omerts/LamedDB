import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

import { LamedError } from "../errors.js";

/** Linux rejects a unix socket path longer than this. */
const MAX_SOCKET_PATH = 100;

/**
 * A PostgreSQL that this process starts and owns.
 * The connection string is for this process only. Do not log it.
 */
export interface LocalPostgres {
  readonly connectionString: string;
  close(): Promise<void>;
}

/**
 * Start PostgreSQL in `dataDir`.
 * The directory is created when it is missing. A second start on the same
 * directory opens the database the first start left behind.
 * One process may hold the directory. Connections use a unix socket that
 * only this user can open, and only one connection is accepted at a time.
 */
export async function startLocalPostgres(dataDir: string): Promise<LocalPostgres> {
  if (typeof dataDir !== "string" || dataDir.trim() === "" || dataDir.includes("\0")) {
    throw new LamedError("invalid_argument", "Local database directory must be a non-empty string.", {
      parameter: "dataDir",
    });
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);

  const release = await acquireDirectory(join(dataDir, ".lameddb.lock"));
  const socketDir = join(dataDir, "sock");
  const socketPath = join(socketDir, ".s.PGSQL.5432");
  let db: PGlite | undefined;
  let server: PGLiteSocketServer | undefined;

  try {
    if (socketPath.length > MAX_SOCKET_PATH) {
      throw new LamedError(
        "invalid_argument",
        "Local database directory path is too long for a private socket. Set LAMEDDB_DATA_DIR to a shorter path.",
        { parameter: "dataDir" },
      );
    }

    await mkdir(socketDir, { recursive: true, mode: 0o700 });
    await rm(socketPath, { force: true });
    db = await PGlite.create(dataDir);
    server = new PGLiteSocketServer({
      db,
      path: socketPath,
      maxConnections: 1,
    });
    await server.start();
    await chmod(socketDir, 0o700);
    await chmod(socketPath, 0o600);
  } catch (error) {
    if (server !== undefined) {
      try {
        await server.stop();
      } catch {
        // The lock release below is what the next start needs.
      }
    }

    if (db !== undefined) {
      try {
        await db.close();
      } catch {
        // The lock release below is what the next start needs.
      }
    }

    release();

    if (error instanceof LamedError) {
      throw error;
    }

    throw new LamedError("internal", "Could not start the local database.");
  }

  const startedDb = db;
  const startedServer = server;
  let released = false;
  const onExit = (): void => {
    if (released) {
      return;
    }

    released = true;
    release();
  };

  process.on("exit", onExit);

  const close = async (): Promise<void> => {
    process.off("exit", onExit);

    try {
      await startedServer.stop();
    } finally {
      try {
        await startedDb.close();
      } finally {
        onExit();
      }
    }
  };

  return {
    connectionString: `postgres://postgres@/postgres?host=${encodeURIComponent(socketDir)}&port=5432`,
    close,
  };
}

/**
 * Exclusive claim on a data directory.
 * A lock whose process is gone is taken over. A live process keeps the directory.
 */
async function acquireDirectory(lockPath: string): Promise<() => void> {
  const staged = `${lockPath}.${process.pid}.${randomBytes(4).toString("hex")}.claim`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await writeFile(staged, String(process.pid), { mode: 0o600 });

    try {
      await link(staged, lockPath);
      await unlink(staged).catch(() => undefined);

      return () => {
        try {
          if (readFileSync(lockPath, "utf8").trim() === String(process.pid)) {
            unlinkSync(lockPath);
          }
        } catch {
          // A crash already removed it, or this process already closed.
        }
      };
    } catch (error) {
      await unlink(staged).catch(() => undefined);

      if (!isAlreadyExists(error)) {
        throw new LamedError("internal", "Could not start the local database.");
      }

      if (await lockIsLive(lockPath)) {
        throw new LamedError(
          "invalid_argument",
          "Another process is using this local database directory.",
          { parameter: "dataDir" },
        );
      }

      try {
        await unlink(lockPath);
      } catch {
        // The next attempt links the claim, or reports that the lock is still held.
      }
    }
  }

  throw new LamedError("invalid_argument", "Another process is using this local database directory.", {
    parameter: "dataDir",
  });
}

async function lockIsLive(lockPath: string): Promise<boolean> {
  let text: string;

  try {
    text = await readFile(lockPath, "utf8");
  } catch {
    return false;
  }

  const pid = Number(text.trim());

  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

    return code === "EPERM";
  }
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}
