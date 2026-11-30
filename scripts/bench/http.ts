export class BenchRequestError extends Error {
  readonly code: string;

  constructor(code: string) {
    super("request failed");
    this.name = "BenchRequestError";
    this.code = code;
  }
}

export interface HttpResult {
  status: number;
  json: unknown;
  errorCode?: string;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * HTTP client for one benchmark target.
 * Failures are generic codes. The base URL and API key are never copied into an error.
 */
export class BenchClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs: number,
  ) {}

  async request(method: string, path: string, options: RequestOptions = {}): Promise<HttpResult> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      ...options.headers,
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };

    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    let response: Response;

    try {
      response = await fetch(`${this.baseUrl}${path}`, init);
    } catch (error) {
      throw new BenchRequestError(failureCode(error));
    }

    const text = await readBody(() => response.text());
    let json: unknown = null;

    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    const errorCode = readErrorCode(json);

    return {
      status: response.status,
      json,
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
}

/** Body reads use the same error type as a failed fetch, including timeouts and resets. */
export async function readBody(read: () => Promise<string>): Promise<string> {
  try {
    return await read();
  } catch (error) {
    throw new BenchRequestError(failureCode(error));
  }
}

export function readErrorCode(json: unknown): string | undefined {
  if (!isRecord(json) || !isRecord(json.error)) {
    return undefined;
  }

  return typeof json.error.code === "string" ? json.error.code : undefined;
}

/** Classify a transport failure without reading a message that may contain the target. */
export function failureCode(error: unknown): string {
  if (!(error instanceof Error)) {
    return "request_failed";
  }

  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return "timeout";
  }

  const cause = "cause" in error ? error.cause : undefined;
  const code = cause !== null && typeof cause === "object" && "code" in cause ? (cause as { code?: unknown }).code : undefined;

  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ENOTFOUND" || code === "EHOSTUNREACH") {
    return String(code);
  }

  return "request_failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
