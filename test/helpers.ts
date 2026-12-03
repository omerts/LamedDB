import { LamedDB, listen, type ListenOptions, type RunningServer } from "../src/index.js";
import { openRoutedEngines, type RoutedEngines } from "./routed-store.js";
import { conformancePlan } from "./test-engine.js";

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
 * A caller-supplied `store` or `service` is used as given. Otherwise the server
 * registers the engine from `LAMEDDB_TEST_ENGINE`. Unset or blank is memory, even
 * when `LAMEDDB_TEST_DATABASE_URL` is set. `postgres` requires that URL and does
 * not fall back to memory.
 * `LAMEDDB_TEST_LAYOUT=split` registers two instances that own disjoint collections.
 * A postgres schema is dropped when the server closes. The URL is not logged.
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

  if (options.adaptation !== undefined) {
    listenOptions.adaptation = options.adaptation;
  }

  const routed = await openDefaultEngines(options);

  if (routed !== undefined) {
    listenOptions.service = routed.service;
  }

  let server: RunningServer;

  try {
    server = await listen(listenOptions);
  } catch (error) {
    if (routed !== undefined) {
      await routed.close();
    }

    throw error;
  }

  const apiKey = apiKeys[0] ?? TEST_API_KEY;

  return {
    server: routed === undefined ? server : releaseOnClose(server, routed.close),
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

async function openDefaultEngines(options: {
  store?: ListenOptions["store"];
  service?: ListenOptions["service"];
}): Promise<RoutedEngines | undefined> {
  if (options.store !== undefined || options.service !== undefined) {
    return undefined;
  }

  const plan = conformancePlan(process.env);

  return openRoutedEngines({
    engine: plan.engine,
    layout: plan.layout,
    ...(plan.databaseUrl !== undefined ? { databaseUrl: plan.databaseUrl } : {}),
  });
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
