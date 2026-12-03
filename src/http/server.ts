import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { CollectionService } from "../collections/service.js";
import { INACTIVE_ADAPTATION, type AdaptationProvider } from "../engine/adaptation.js";
import { LamedError } from "../errors.js";
import { MemoryStore } from "../storage/memory-store.js";
import type { Store } from "../storage/store.js";
import { isPlainObject, parseApiKeys, parseIdempotencyKey } from "../validate.js";
import { OversizedBodyError, readJsonBody, readLimitedBody } from "./body.js";

const HEALTH_PATH = "/health";
const ADAPTATION_PATH = "/v1/adaptation";
const RECORD_PATH = /^\/v1\/collections\/([^/]+)\/records\/([^/]+)$/;
const LIST_PATH = /^\/v1\/collections\/([^/]+)\/records$/;
const QUERY_PATH = /^\/v1\/collections\/([^/]+)\/query$/;
const CHANGES_PATH = /^\/v1\/collections\/([^/]+)\/changes$/;
const FILTER_KEY = /^filter\[([^[\]]+)\](?:\[([^[\]]+)\])?$/;
const COLLECTION_PATH = /^\/v1\/collections\/([^/]+)$/;

export interface ListenOptions {
  port?: number;
  host?: string;
  store?: Store;
  service?: CollectionService;
  /** Read-only report of what the planner learned. Without it, the route reports `active: false`. */
  adaptation?: AdaptationProvider;
  /**
   * At least one API key. The server refuses to start when this is missing or empty.
   * There is no switch that turns authentication off.
   */
  apiKeys: readonly string[];
}

export interface RunningServer {
  url: string;
  port: number;
  host: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export async function listen(options: ListenOptions): Promise<RunningServer> {
  const settings = requireListenOptions(options);
  const apiKeys = parseApiKeys(settings.apiKeys);
  const service = settings.service ?? new CollectionService(settings.store ?? new MemoryStore());
  const adaptation = settings.adaptation;
  const server = createServer((req, res) => {
    void handleRequest(req, res, service, apiKeys, adaptation);
  });
  const host = settings.host ?? "127.0.0.1";
  const port = settings.port ?? 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };

    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("Expected the server to bind a TCP port.");
  }

  return {
    url: `http://${formatHost(address.address)}:${address.port}`,
    host: address.address,
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);

            return;
          }

          resolve();
        });
        // Drop idle keep-alive sockets so shutdown does not wait on them.
        server.closeAllConnections();
      }),
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  service: CollectionService,
  apiKeys: readonly string[],
  adaptation: AdaptationProvider | undefined,
): Promise<void> {
  try {
    const result = await route(req, service, apiKeys, adaptation);
    writeJson(res, result.status, result.body, result.headers);
  } catch (error) {
    if (error instanceof LamedError) {
      const headers: Record<string, string> = {};
      const closeAfterResponse =
        error instanceof OversizedBodyError ||
        error instanceof UnreadBodyError ||
        error.code === "unauthenticated";

      if (error.code === "unauthenticated") {
        headers["www-authenticate"] = "Bearer";
      }

      if (closeAfterResponse) {
        headers.connection = "close";
      }

      writeJson(res, error.status, error.toJSON(), headers, () => {
        // The 401 is already flushed. Drop the socket so an unread body cannot stall it.
        if (closeAfterResponse && !req.destroyed) {
          req.destroy();
        }
      });

      return;
    }

    console.error(error);
    const internal = new LamedError("internal", "Internal server error.");
    writeJson(res, internal.status, internal.toJSON());
  }
}

async function route(
  req: IncomingMessage,
  service: CollectionService,
  apiKeys: readonly string[],
  adaptation: AdaptationProvider | undefined,
): Promise<HttpResult> {
  const method = req.method ?? "GET";
  const url = readRequestUrl(req.url);

  // Liveness probe for load balancers and uptime checks. This is the only route that skips the key.
  // Only GET skips it. Every other method on /health needs a key, then gets 405.
  // A target that does not parse is not /health, so it still needs a key.
  if (url !== undefined && url.pathname === HEALTH_PATH && method === "GET") {
    // Body first: it is the one 400 that closes the socket, so a bad header plus a body also closes it.
    rejectUnreadBody(req);
    rejectUnexpectedQuery(url);
    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");

    return { status: 200, body: { status: "ok" } };
  }

  requireBearer(req, apiKeys);

  if (url === undefined) {
    throw new LamedError("invalid_argument", "Request target is not a valid URL.");
  }

  const path = url.pathname;

  if (path === HEALTH_PATH) {
    return methodNotAllowed(["GET"]);
  }

  if (path === ADAPTATION_PATH) {
    if (method !== "GET") {
      return methodNotAllowed(["GET"]);
    }

    rejectUnexpectedQuery(url);
    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");
    await rejectUnexpectedBody(req, "GET");

    return { status: 200, body: adaptation === undefined ? INACTIVE_ADAPTATION : await adaptation() };
  }

  if (path === "/v1/collections") {
    rejectUnexpectedQuery(url);

    if (method !== "POST") {
      rejectIfMatch(req);
      rejectIdempotencyKey(req);
      rejectIfNoneMatch(req, "If-None-Match is not supported yet.");

      return methodNotAllowed(["POST"]);
    }

    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported yet.");

    const body = parseCreateCollectionBody(await readJsonBody(req));
    const collection = await service.createCollection(body.name, {
      fields: body.fields,
      aliases: body.aliases,
    });

    return {
      status: 201,
      body: collection,
      headers: {
        location: `/v1/collections/${encodeURIComponent(collection.name)}`,
      },
    };
  }

  const collectionMatch = COLLECTION_PATH.exec(path);

  if (collectionMatch) {
    return collectionResource(req, url, service, collectionMatch[1]);
  }

  const listMatch = LIST_PATH.exec(path);

  if (listMatch) {
    return listRecords(req, url, service, listMatch[1]);
  }

  const queryMatch = QUERY_PATH.exec(path);

  if (queryMatch) {
    return queryCollection(req, url, service, queryMatch[1]);
  }

  const changesMatch = CHANGES_PATH.exec(path);

  if (changesMatch) {
    return listChanges(req, url, service, changesMatch[1]);
  }

  const recordMatch = RECORD_PATH.exec(path);

  if (!recordMatch) {
    throw new LamedError("not_found", `No route for ${method} ${path}.`);
  }

  const collectionSegment = recordMatch[1];
  const idSegment = recordMatch[2];

  if (collectionSegment === undefined || idSegment === undefined) {
    throw new LamedError("not_found", `No route for ${method} ${path}.`);
  }

  const name = decodePathSegment(collectionSegment);
  const id = decodePathSegment(idSegment);

  if (method === "PUT") {
    rejectUnexpectedQuery(url);
    rejectCombinedMatchHeaders(req);

    const idempotencyKey = readIdempotencyKey(req);
    // createOnly is the bare If-None-Match: *. ifVersion is If-Match: "<version>".
    const createOnly = readCreateOnly(req);
    const ifVersion = readIfMatch(req);

    const outcome = await service.putRecord(name, id, await readJsonBody(req), {
      createOnly,
      ...(ifVersion !== undefined ? { ifVersion } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });

    return {
      status: outcome.created ? 201 : 200,
      body: outcome.record,
      headers: {
        etag: etagFor(outcome.record.version),
        location: recordLocation(name, outcome.record.id),
      },
    };
  }

  if (method === "GET") {
    rejectUnexpectedQuery(url);
    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");

    await rejectUnexpectedBody(req, "GET");

    const record = await service.getRecord(name, id);

    return {
      status: 200,
      body: record,
      headers: {
        etag: etagFor(record.version),
      },
    };
  }

  if (method === "DELETE") {
    rejectUnexpectedQuery(url);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported yet.");

    const ifVersion = readIfMatch(req);

    await rejectUnexpectedBody(req, "Delete");

    await service.deleteRecord(name, id, ifVersion !== undefined ? { ifVersion } : undefined);

    return {
      status: 204,
      body: undefined,
    };
  }

  rejectIfMatch(req);
  rejectIdempotencyKey(req);
  rejectIfNoneMatch(req, "If-None-Match is not supported yet.");
  rejectUnexpectedQuery(url);

  return methodNotAllowed(["GET", "PUT", "DELETE"]);
}

/**
 * `GET /v1/collections/{name}` returns the create payload.
 * `DELETE` removes that collection. Any other method is `405` with `Allow: GET, DELETE`.
 */
async function collectionResource(
  req: IncomingMessage,
  url: URL,
  service: CollectionService,
  segment: string | undefined,
): Promise<HttpResult> {
  const method = req.method ?? "GET";

  if (method === "GET") {
    rejectUnexpectedQuery(url);
    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");

    await rejectUnexpectedBody(req, "GET");

    if (segment === undefined) {
      throw new LamedError("not_found", `No route for GET ${url.pathname}.`);
    }

    const collection = await service.getCollection(decodePathSegment(segment));

    return { status: 200, body: collection };
  }

  if (method === "DELETE") {
    rejectUnexpectedQuery(url);
    rejectIfMatch(req);
    rejectIdempotencyKey(req);
    rejectIfNoneMatch(req, "If-None-Match is not supported yet.");

    if (segment === undefined) {
      throw new LamedError("not_found", `No route for DELETE ${url.pathname}.`);
    }

    await rejectUnexpectedBody(req, "Delete");
    await service.deleteCollection(decodePathSegment(segment));

    return {
      status: 204,
      body: undefined,
    };
  }

  rejectUnexpectedQuery(url);
  rejectIfMatch(req);
  rejectIdempotencyKey(req);
  rejectIfNoneMatch(req, "If-None-Match is not supported yet.");

  return methodNotAllowed(["GET", "DELETE"]);
}

/**
 * `GET /v1/collections/{name}/records` accepts `limit`, `cursor`, `sort`, and
 * `filter[field]` / `filter[field][op]`. The changes route accepts `after` and `limit`.
 * This only reads the syntax. The service checks fields, types, and the cursor.
 */
async function listRecords(
  req: IncomingMessage,
  url: URL,
  service: CollectionService,
  segment: string | undefined,
): Promise<HttpResult> {
  // After the key check, any other method is 405 whatever else the request carries.
  if (req.method !== "GET") {
    return methodNotAllowed(["GET"]);
  }

  if (segment === undefined) {
    throw new LamedError("not_found", `No route for GET ${url.pathname}.`);
  }

  const name = decodePathSegment(segment);

  rejectIfMatch(req);
  rejectIdempotencyKey(req);
  rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");
  await rejectUnexpectedBody(req, "GET");

  const options = readListQuery(url);
  const page = await service.listRecords(name, options);

  return { status: 200, body: page };
}

/**
 * `POST /v1/collections/{name}/query`: aggregate mode.
 * No query parameters. The body is `{ where?, aggregates }`.
 */
async function queryCollection(
  req: IncomingMessage,
  url: URL,
  service: CollectionService,
  segment: string | undefined,
): Promise<HttpResult> {
  if (req.method !== "POST") {
    return methodNotAllowed(["POST"]);
  }

  if (segment === undefined) {
    throw new LamedError("not_found", `No route for POST ${url.pathname}.`);
  }

  const name = decodePathSegment(segment);

  rejectUnexpectedQuery(url);
  rejectIfMatch(req);
  rejectIdempotencyKey(req);
  rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");

  const result = await service.aggregateRecords(name, await readJsonBody(req));

  return { status: 200, body: result };
}

/**
 * `GET /v1/collections/{name}/changes`.
 * Allowed query parameters: `after` and `limit`. Anything else is rejected.
 */
async function listChanges(
  req: IncomingMessage,
  url: URL,
  service: CollectionService,
  segment: string | undefined,
): Promise<HttpResult> {
  if (req.method !== "GET") {
    return methodNotAllowed(["GET"]);
  }

  if (segment === undefined) {
    throw new LamedError("not_found", `No route for GET ${url.pathname}.`);
  }

  const name = decodePathSegment(segment);

  rejectIfMatch(req);
  rejectIdempotencyKey(req);
  rejectIfNoneMatch(req, "If-None-Match is not supported on this request.");
  await rejectUnexpectedBody(req, "GET");

  const page = await service.listChanges(name, readChangeQuery(url));

  return { status: 200, body: page };
}

function readChangeQuery(url: URL): { after?: string; limit?: string } {
  const options: { after?: string; limit?: string } = {};

  for (const [key, value] of url.searchParams) {
    if (key !== "after" && key !== "limit") {
      throw new LamedError("invalid_argument", `Unknown query parameter "${previewKey(key)}".`, {
        parameter: "query",
      });
    }

    if (options[key] !== undefined) {
      throw new LamedError("invalid_argument", `Query parameter "${key}" can only be given once.`, {
        parameter: key,
      });
    }

    options[key] = value;
  }

  return options;
}

function readListQuery(url: URL): { limit?: string; cursor?: string; sort?: string; filter: Record<string, Record<string, string>> } {
  const options: { limit?: string; cursor?: string; sort?: string; filter: Record<string, Record<string, string>> } = {
    filter: Object.create(null) as Record<string, Record<string, string>>,
  };

  for (const [key, value] of url.searchParams) {
    if (key === "limit" || key === "cursor" || key === "sort") {
      if (options[key] !== undefined) {
        throw new LamedError("invalid_argument", `Query parameter "${key}" can only be given once.`, {
          parameter: key,
        });
      }

      options[key] = value;
      continue;
    }

    const match = FILTER_KEY.exec(key);

    if (!match || match[1] === undefined) {
      // Only keys that look like an attempt at the filter syntax are "malformed". `filters` or `filterBy` are unknown.
      const triedFilter = key === "filter" || key.startsWith("filter[") || key.startsWith("filter.");

      throw new LamedError(
        "invalid_argument",
        triedFilter
          ? `Malformed filter "${previewKey(key)}". Use filter[field]=value or filter[field][operator]=value.`
          : `Unknown query parameter "${previewKey(key)}".`,
        { parameter: triedFilter ? "filter" : "query" },
      );
    }

    const clauses = (options.filter[match[1]] ??= Object.create(null) as Record<string, string>);
    const op = match[2] ?? "eq";

    if (clauses[op] !== undefined) {
      throw new LamedError("invalid_argument", `Filter ${previewKey(match[1])}[${previewKey(op)}] is repeated.`, {
        parameter: "filter",
      });
    }

    clauses[op] = value;
  }

  return options;
}

function requireListenOptions(options: ListenOptions): ListenOptions {
  if (options === undefined || options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new LamedError(
      "invalid_argument",
      "At least one API key is required. The server refuses to start without apiKeys.",
    );
  }

  if (options.adaptation !== undefined && typeof options.adaptation !== "function") {
    throw new LamedError("invalid_argument", "adaptation must be a function.", { parameter: "adaptation" });
  }

  return options;
}

function readRequestUrl(raw: string | undefined): URL | undefined {
  try {
    return new URL(raw ?? "/", "http://127.0.0.1");
  } catch (error) {
    if (!isInvalidUrlError(error)) {
      throw error;
    }

    return undefined;
  }
}

function isInvalidUrlError(error: unknown): boolean {
  return error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL";
}

function requireBearer(req: IncomingMessage, apiKeys: readonly string[]): void {
  const values = rawHeaderValues(req, "authorization");

  if (values.length !== 1) {
    throw unauthenticated();
  }

  const value = values[0];

  if (value === undefined || !bearerMatches(value, apiKeys)) {
    throw unauthenticated();
  }
}

function unauthenticated(): LamedError {
  return new LamedError("unauthenticated", "A valid API key is required.");
}

function bearerMatches(header: string, apiKeys: readonly string[]): boolean {
  const prefix = "Bearer ";

  // The auth scheme is case-insensitive (RFC 9110 section 11.1). The token is compared as sent.
  if (header.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) {
    return false;
  }

  const token = header.slice(prefix.length);

  if (token.length === 0 || /\s/.test(token)) {
    return false;
  }

  return apiKeyMatches(token, apiKeys);
}

function apiKeyMatches(token: string, apiKeys: readonly string[]): boolean {
  // Digests are equal length, so timingSafeEqual can compare them.
  // Every configured key is checked so the match position does not change the timing.
  const tokenHash = createHash("sha256").update(token).digest();
  let matched = false;

  for (const apiKey of apiKeys) {
    const keyHash = createHash("sha256").update(apiKey).digest();

    if (timingSafeEqual(tokenHash, keyHash)) {
      matched = true;
    }
  }

  return matched;
}

function parseCreateCollectionBody(body: unknown): { name: string; fields: unknown; aliases: unknown } {
  if (!isPlainObject(body)) {
    throw new LamedError("invalid_argument", "Request body must be a JSON object.");
  }

  for (const key of Object.keys(body)) {
    if (key !== "name" && key !== "fields" && key !== "aliases") {
      throw new LamedError(
        "invalid_argument",
        `Unknown property "${previewKey(key)}". Expected "name", "fields" and "aliases".`,
      );
    }
  }

  if (typeof body.name !== "string") {
    throw new LamedError("invalid_argument", 'Property "name" must be a string.');
  }

  return {
    name: body.name,
    fields: body.fields,
    aliases: body.aliases,
  };
}

function rejectIfMatch(req: IncomingMessage): void {
  if (req.headers["if-match"] !== undefined) {
    throw new LamedError(
      "invalid_argument",
      "If-Match is not supported yet. Conditional replaces are a follow-up.",
    );
  }
}

function rejectIdempotencyKey(req: IncomingMessage): void {
  if (req.headers["idempotency-key"] !== undefined) {
    throw new LamedError("invalid_argument", "Idempotency-Key is not supported yet.");
  }
}

function rejectCombinedMatchHeaders(req: IncomingMessage): void {
  if (req.headers["if-match"] !== undefined && req.headers["if-none-match"] !== undefined) {
    throw new LamedError("invalid_argument", "If-Match and If-None-Match cannot be used together.");
  }
}

function rejectIfNoneMatch(req: IncomingMessage, message: string): void {
  if (req.headers["if-none-match"] !== undefined) {
    throw new LamedError("invalid_argument", message);
  }
}

function readIdempotencyKey(req: IncomingMessage): string | undefined {
  const values = rawHeaderValues(req, "idempotency-key");

  if (values.length === 0) {
    return undefined;
  }

  if (values.length > 1) {
    throw new LamedError("invalid_argument", "Idempotency-Key must be a single header value.");
  }

  const value = values[0];

  if (value === undefined) {
    return undefined;
  }

  return parseIdempotencyKey(value);
}

function rawHeaderValues(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];

  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const headerName = req.rawHeaders[index];
    const headerValue = req.rawHeaders[index + 1];

    if (headerName !== undefined && headerValue !== undefined && headerName.toLowerCase() === name) {
      values.push(headerValue);
    }
  }

  return values;
}

function rejectUnexpectedQuery(url: URL): void {
  const name = url.searchParams.keys().next();

  if (name.done) {
    return;
  }

  throw new LamedError(
    "invalid_argument",
    `Unknown query parameter "${previewKey(name.value)}".`,
  );
}

/** A body was sent to a route that never reads one. The socket is closed after the 400. */
class UnreadBodyError extends LamedError {
  constructor(method: string) {
    super("invalid_argument", `${method} does not accept a request body.`);
    this.name = "UnreadBodyError";
  }
}

/** Reject a body without reading it, so an unauthenticated caller cannot make the server buffer one. */
function rejectUnreadBody(req: IncomingMessage): void {
  const length = req.headers["content-length"];
  const hasLength = length !== undefined && !/^0+$/.test(length.trim());

  if (hasLength || req.headers["transfer-encoding"] !== undefined) {
    throw new UnreadBodyError("GET");
  }
}

async function rejectUnexpectedBody(req: IncomingMessage, method: string): Promise<void> {
  const body = await readLimitedBody(req);

  if (body.length === 0) {
    return;
  }

  throw new LamedError("invalid_argument", `${method} does not accept a request body.`);
}

function readIfMatch(req: IncomingMessage): number | undefined {
  const header = req.headers["if-match"];

  if (header === undefined) {
    return undefined;
  }

  const value = (Array.isArray(header) ? header.join(", ") : header).trim();

  if (value.includes(",")) {
    throw new LamedError("invalid_argument", "If-Match must be a single quoted version.");
  }

  const match = /^"(0|[1-9][0-9]*)"$/.exec(value);

  if (!match || match[1] === undefined) {
    throw new LamedError("invalid_argument", 'If-Match must be a quoted version, such as "1".');
  }

  const version = Number(match[1]);

  if (!Number.isSafeInteger(version)) {
    throw new LamedError("invalid_argument", 'If-Match must be a quoted version, such as "1".');
  }

  return version;
}

function readCreateOnly(req: IncomingMessage): boolean {
  const header = req.headers["if-none-match"];

  if (header === undefined) {
    return false;
  }

  const value = (Array.isArray(header) ? header.join(", ") : header).trim();

  // Only the bare wildcard is createOnly. A quoted "*" is an entity tag.
  if (value === "*") {
    return true;
  }

  throw new LamedError("invalid_argument", 'If-None-Match only supports "*" in this version.');
}

function methodNotAllowed(allow: readonly string[]): HttpResult {
  const error = new LamedError("method_not_allowed", "Method not allowed.");

  return {
    status: error.status,
    body: error.toJSON(),
    headers: {
      allow: allow.join(", "),
    },
  };
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  onFlushed?: () => void,
): void {
  if (res.headersSent || res.writableEnded) {
    onFlushed?.();

    return;
  }

  if (status === 204) {
    res.writeHead(status, {
      "cache-control": "no-store",
      ...headers,
    });
    res.end(() => {
      onFlushed?.();
    });

    return;
  }

  const payload = JSON.stringify(body);

  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload, () => {
    onFlushed?.();
  });
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new LamedError("invalid_argument", "Path segment is not valid percent-encoding.");
  }
}

function recordLocation(name: string, id: string): string {
  return `/v1/collections/${encodeURIComponent(name)}/records/${encodeURIComponent(id)}`;
}

function etagFor(version: number): string {
  return `"${version}"`;
}

function formatHost(host: string): string {
  if (host.includes(":")) {
    return `[${host}]`;
  }

  return host;
}

function previewKey(value: string): string {
  const flat = value.replace(/[\u0000-\u001F\u007F]/g, " ");

  if (flat.length <= 80) {
    return flat;
  }

  return `${flat.slice(0, 77)}...`;
}
