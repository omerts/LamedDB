import { randomBytes } from "node:crypto";

import { escapeIdentifier, Pool } from "pg";

import { LamedDB, listen, PostgresStore, type ListenOptions, type RunningServer } from "../src/index.js";

/** Key the shared test server and its clients send. */
export const TEST_API_KEY = "test-key";

export interface TestServer {
  server: RunningServer;
  db: LamedDB;
  /** `fetch` that already sends `Authorization: Bearer <test key>`. */
  fetch: typeof globalThis.fetch;
  apiKey: string;
}

/**
 * Start a server with a test key and return an SDK client and a fetch wrapper that send it.
 * Pass `apiKeys` to use a different list. The client and wrapper use the first key.
 * A caller-supplied `store` or `service` is used as given. Otherwise, when
 * `LAMEDDB_TEST_DATABASE_URL` is set, the server uses a new PostgreSQL schema and
 * drops that schema when the server closes.
 */
export async function startTestServer(
  options: Partial<Omit<ListenOptions, "apiKeys">> & { apiKeys?: readonly string[] } = {},
): Promise<TestServer> {
  const apiKeys = options.apiKeys ?? [TEST_API_KEY];
  const listenOptions: ListenOptions = { apiKeys };

  if (options.port !== undefined) {
    listenOptions.port = options.port;
  }

  if (options.host !== undefined) {
    listenOptions.host = options.host;
  }

  if (options.store !== undefined) {
    listenOptions.store = options.store;
  }

  if (options.service !== undefined) {
    listenOptions.service = options.service;
  }

  const postgres = await openPostgresTestStore(options);

  if (postgres !== undefined) {
    listenOptions.store = postgres.store;
  }

  let server: RunningServer;

  try {
    server = await listen(listenOptions);
  } catch (error) {
    if (postgres !== undefined) {
      await postgres.release();
    }

    throw error;
  }

  const apiKey = apiKeys[0] ?? TEST_API_KEY;

  return {
    server: postgres === undefined ? server : releaseOnClose(server, postgres.release),
    apiKey,
    db: new LamedDB({ baseUrl: server.url, apiKey }),
    fetch: fetchWithApiKey(apiKey),
  };
}

export function fetchWithApiKey(apiKey: string, baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);

    if (!headers.has("authorization")) {
      headers.set("authorization", `Bearer ${apiKey}`);
    }

    return baseFetch(input, { ...init, headers });
  };
}

const TEST_DATABASE_URL = configuredDatabaseUrl(process.env.LAMEDDB_TEST_DATABASE_URL);

interface PostgresTestStore {
  store: PostgresStore;
  release(): Promise<void>;
}

async function openPostgresTestStore(options: {
  store?: ListenOptions["store"];
  service?: ListenOptions["service"];
}): Promise<PostgresTestStore | undefined> {
  if (TEST_DATABASE_URL === undefined || options.store !== undefined || options.service !== undefined) {
    return undefined;
  }

  const databaseUrl = TEST_DATABASE_URL;
  const schema = `h_${randomBytes(8).toString("hex")}`;
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 10_000,
    application_name: "lameddb-test",
  });

  pool.on("error", () => {
    // An idle client can drop after PostgreSQL closes it. The next request reports that.
  });

  let released = false;

  const release = async (): Promise<void> => {
    if (released) {
      return;
    }

    released = true;

    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${escapeIdentifier(schema)} CASCADE`);
    } finally {
      await pool.end();
    }
  };

  try {
    const store = new PostgresStore({
      connectionString: databaseUrl,
      schema,
      pool,
    });

    await store.migrate();

    return { store, release };
  } catch (error) {
    await release();

    throw error;
  }
}

function releaseOnClose(server: RunningServer, release: () => Promise<void>): RunningServer {
  let closed = false;

  return {
    url: server.url,
    port: server.port,
    host: server.host,
    close: async () => {
      if (closed) {
        return;
      }

      closed = true;

      try {
        await server.close();
      } finally {
        await release();
      }
    },
  };
}

function configuredDatabaseUrl(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }

  return value.trim();
}
