import { createServer } from "node:net";
import { mkdir } from "node:fs/promises";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

import { LamedError } from "../errors.js";

/**
 * A PostgreSQL that this process starts and owns.
 * The connection string is for this process only. Do not log it.
 */
export interface LocalPostgres {
  readonly connectionString: string;
  close(): Promise<void>;
}

/**
 * Start PostgreSQL in `dataDir` and listen on 127.0.0.1.
 * The directory is created when it is missing. A second start on the same
 * directory opens the database the first start left behind.
 */
export async function startLocalPostgres(dataDir: string): Promise<LocalPostgres> {
  if (typeof dataDir !== "string" || dataDir.trim() === "" || dataDir.includes("\0")) {
    throw new LamedError("invalid_argument", "Local database directory must be a non-empty string.", {
      parameter: "dataDir",
    });
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  let lastError: unknown;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await reserveLoopbackPort();
    const db = await PGlite.create(dataDir);
    const server = new PGLiteSocketServer({
      db,
      port,
      host: "127.0.0.1",
      maxConnections: 20,
    });

    try {
      await server.start();

      return {
        connectionString: `postgres://127.0.0.1:${port}/postgres`,
        async close() {
          await server.stop();
          await db.close();
        },
      };
    } catch (error) {
      lastError = error;

      try {
        await server.stop();
      } catch {
        // The next attempt opens the directory again.
      }

      try {
        await db.close();
      } catch {
        // The next attempt opens the directory again.
      }
    }
  }

  if (lastError instanceof Error && lastError.message.includes(dataDir)) {
    throw new LamedError("internal", "Could not start the local database.");
  }

  throw new LamedError("internal", "Could not start the local database.");
}

function reserveLoopbackPort(): Promise<number> {
  const probe = createServer();

  return new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;

      probe.close((error) => {
        if (error !== undefined) {
          reject(error);

          return;
        }

        if (port === 0) {
          reject(new LamedError("internal", "Could not start the local database."));

          return;
        }

        resolve(port);
      });
    });
  });
}
