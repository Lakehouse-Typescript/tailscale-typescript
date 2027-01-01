import { checkTimeout, withDeadline } from "./deadline.js";
import { serviceURL } from "./service-url.js";
import { isRecord } from "./validation.js";
import { prepare } from "./request.js";
import {
  routes,
  type Inputs,
  type Outputs,
  type Operation,
  type Schemas,
} from "./generated.js";
export type { InputSchema } from "./validation.js";
export type {
  Inputs,
  Outputs,
  Operation,
  Schemas,
  FilterValue,
  Route,
} from "./generated.js";
export type Device = Schemas["Device"];
export type User = Schemas["User"];
export type Key = Schemas["Key"];
export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  scopes?: readonly string[];
}
export type ClientOptions = {
  baseURL?: string;
  tailnet?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Number of retries for transient GET failures. */
  retries?: number;
} & (
  | { token: string | (() => Promise<string> | string); oauth?: never }
  | { oauth: OAuthCredentials; token?: never }
);
export interface RequestOptions {
  signal?: AbortSignal;
}
export interface ApiResponse<T> {
  data: T;
  headers: Headers;
  status: number;
  etag: string | null;
}
export class TailscaleError extends Error {
  readonly status: number;
  readonly operation: Operation | "oauth";
  readonly retryAfterMs?: number;
  readonly details: unknown;
  constructor(
    operation: Operation | "oauth",
    status: number,
    details: unknown,
    retryAfterMs?: number,
  ) {
    super(`${operation} failed (HTTP ${status})`);
    this.name = "TailscaleError";
    this.status = status;
    this.details = details;
    this.operation = operation;
    this.retryAfterMs = retryAfterMs;
  }
}

export const operations = Object.freeze(Object.keys(routes) as Operation[]);
export function describe(operation: Operation) {
  if (!Object.hasOwn(routes, operation))
    throw new TypeError("Unknown API operation");
  return structuredClone(routes[operation]);
}
function retryDelay(response: Response) {
  const value = response.headers.get("retry-after");
  if (!value) return;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 0) : undefined;
}
function apiError(id: Operation | "oauth", res: Response, text: string) {
  let details: unknown = text;
  try {
    details = JSON.parse(text);
  } catch {}
  return new TailscaleError(id, res.status, details, retryDelay(res));
}
function decodeJSON(
  id: Operation | "oauth",
  status: number,
  text: string,
): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new TailscaleError(id, status, "Expected a JSON response");
  }
}
function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value);
}
async function abortable<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    // Observe late failures even when the provider or transport ignores abort.
    run().then(resolve, reject);
    return await promise;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

type Args<K extends Operation> = {} extends Inputs[K]
  ? [input?: Inputs[K], options?: RequestOptions]
  : [input: Inputs[K], options?: RequestOptions];
type Methods = { [K in Operation]: (...args: Args<K>) => Promise<Outputs[K]> };
export interface TailscaleClient extends Methods {}
export class TailscaleClient {
  #base: string;
  #options: ClientOptions;
  #fetch: typeof fetch;
  #timeout: number;
  #retries: number;
  #cached?: { value: string; until: number };
  #refresh?: {
    promise: Promise<string>;
    controller: AbortController;
    waiters: number;
  };
  constructor(options: ClientOptions) {
    if (
      !options ||
      (options.token === undefined) === (options.oauth === undefined)
    )
      throw new TypeError("Supply one token or OAuth client");
    if (options.oauth !== undefined) {
      const { clientId, clientSecret, scopes } = options.oauth;
      if (
        typeof clientId !== "string" ||
        !clientId.trim() ||
        typeof clientSecret !== "string" ||
        !clientSecret.trim() ||
        (scopes !== undefined &&
          (!Array.isArray(scopes) ||
            scopes.some((s) => typeof s !== "string" || !s.trim())))
      )
        throw new TypeError("Invalid OAuth credentials");
      this.#options = {
        oauth: { clientId, clientSecret, scopes: scopes?.slice() },
        tailnet: options.tailnet,
      };
    } else {
      if (typeof options.token !== "function" && !validToken(options.token))
        throw new TypeError("Invalid bearer token");
      this.#options = { token: options.token, tailnet: options.tailnet };
    }
    this.#base = serviceURL(
      options.baseURL ?? "https://api.tailscale.com/api/v2",
      "API base",
    );
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = checkTimeout(options.timeoutMs ?? 30000);
    this.#retries = options.retries ?? 2;
    if (
      !Number.isSafeInteger(this.#retries) ||
      this.#retries < 0 ||
      this.#retries > 10
    )
      throw new RangeError("Expected 0 to 10 retries");
  }
  async #send(path: string, init: RequestInit, signal: AbortSignal) {
    const res = await this.#fetch(this.#base + path, {
      ...init,
      signal,
      redirect: "error",
      credentials: "omit",
    });
    if (signal.aborted) {
      void res.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    const text = await res.text();
    signal.throwIfAborted();
    return { res, text };
  }
  async #exchange(credentials: OAuthCredentials, cancelled: AbortSignal) {
    const body = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      grant_type: "client_credentials",
    });
    if (credentials.scopes?.length)
      body.set("scope", credentials.scopes.join(" "));
    const signal = AbortSignal.any([
      cancelled,
      AbortSignal.timeout(this.#timeout),
    ]);
    const { res, text } = await abortable(signal, () =>
      this.#send("/oauth/token", { method: "POST", body }, signal),
    );
    signal.throwIfAborted();
    if (!res.ok) throw apiError("oauth", res, text);
    const response = decodeJSON("oauth", res.status, text);
    if (!isRecord(response) || !validToken(response.access_token))
      throw new TailscaleError(
        "oauth",
        res.status,
        "Expected an OAuth access token",
      );
    const { access_token: value, expires_in: ttl } = response;
    if (typeof ttl === "number" && Number.isFinite(ttl * 1000) && ttl > 0)
      this.#cached = {
        value,
        until: Date.now() + ttl * 1000 - Math.min(60000, ttl * 100),
      };
    return value;
  }
  #token(signal: AbortSignal) {
    const { token, oauth } = this.#options;
    if (!oauth) return typeof token === "function" ? token() : token;
    if (this.#cached && Date.now() < this.#cached.until)
      return this.#cached.value;
    if (!this.#refresh) {
      const controller = new AbortController();
      this.#refresh = {
        controller,
        promise: this.#exchange(oauth, controller.signal),
        waiters: 0,
      };
    }
    const refresh = this.#refresh;
    refresh.waiters++;
    // Drop the last waiter synchronously so a retry in the same turn starts
    // a fresh exchange. A single cancellation leaves other callers connected.
    const leave = () => {
      if (--refresh.waiters === 0) {
        this.#refresh = undefined;
        if (signal.aborted) refresh.controller.abort(signal.reason);
      }
    };
    if (signal.aborted) leave();
    else signal.addEventListener("abort", leave, { once: true });
    return refresh.promise.finally(() => {
      if (signal.aborted) return;
      signal.removeEventListener("abort", leave);
      leave();
    });
  }
  #run<T>(
    id: Operation,
    input: object,
    options: RequestOptions,
    raw = false,
  ): Promise<ApiResponse<T>> {
    return withDeadline(this.#timeout, options.signal, (signal) =>
      abortable(signal, () => this.#execute<T>(id, input, signal, raw)),
    );
  }
  async #execute<T>(
    id: Operation,
    input: object,
    signal: AbortSignal,
    raw: boolean,
  ): Promise<ApiResponse<T>> {
    const { path, headers, body, route } = prepare(
      id,
      input,
      this.#options.tailnet ?? "-",
      raw,
    );
    signal.throwIfAborted();
    const credentials = this.#token(signal);
    const token =
      typeof credentials === "string" ? credentials : await credentials;
    if (!validToken(token)) throw new TypeError("Invalid bearer token");
    headers.set("Authorization", "Bearer " + token);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const { res, text } = await this.#send(
        path,
        { method: route.method, headers, body },
        signal,
      );
      if (!res.ok) {
        const error = apiError(id, res, text);
        if (res.status === 401 && this.#cached?.value === token)
          this.#cached = undefined;
        if (
          route.method !== "GET" ||
          attempt >= this.#retries ||
          ![429, 502, 503, 504].includes(res.status)
        )
          throw error;
        const ms = error.retryAfterMs ?? 250 * 2 ** attempt;
        if (ms >= this.#timeout) throw error;
        await pause(ms, signal);
        continue;
      }
      let data: unknown;
      if (route.response) {
        if (raw) data = text;
        else if (
          !text.trim() &&
          id === "batchUpdateCustomDevicePostureAttributes"
        )
          data = null;
        else data = decodeJSON(id, res.status, text);
      }
      return {
        data: data as T,
        status: res.status,
        headers: res.headers,
        etag: res.headers.get("etag"),
      };
    }
  }
  request<K extends Operation>(id: K, ...[input, options]: Args<K>) {
    return this.#run<Outputs[K]>(
      id,
      input === undefined ? {} : input,
      options ?? {},
    );
  }
  async call<K extends Operation>(id: K, ...args: Args<K>) {
    return (await this.request(id, ...args)).data;
  }
  readPolicy(options: RequestOptions = {}) {
    return this.#run<string>("getPolicyFile", {}, options, true);
  }
  writePolicy(body: string, ifMatch: string, options: RequestOptions = {}) {
    if (typeof ifMatch !== "string" || !ifMatch.trim())
      throw new TypeError("Supply the current policy ETag");
    return this.#run<string>("setPolicyFile", { body, ifMatch }, options, true);
  }
  async *organizationTailnets(
    input: Inputs["listOrganizationTailnets"],
    options: RequestOptions = {},
  ) {
    let cursor = input.cursor;
    const seen = new Set<string>();
    do {
      if (cursor && seen.has(cursor))
        throw new Error("Repeated pagination cursor");
      if (cursor) seen.add(cursor);
      const page = await this.listOrganizationTailnets(
        { ...input, cursor },
        options,
      );
      for (const tailnet of page.tailnets ?? []) {
        options.signal?.throwIfAborted();
        yield tailnet;
      }
      cursor = page.cursor;
    } while (cursor);
  }
}
for (const id of operations) {
  Object.defineProperty(TailscaleClient.prototype, id, {
    value: function (this: TailscaleClient, ...args: Args<typeof id>) {
      return this.call(id, ...args);
    },
  });
}

/** Match TailscaleError and optionally narrow its HTTP status. */
export function isTailscaleError<Code extends TailscaleError["status"]>(
  error: unknown,
  status: Code,
  ...others: Code[]
): error is TailscaleError & { readonly status: Code };
export function isTailscaleError(
  error: unknown,
  ...statuses: TailscaleError["status"][]
): error is TailscaleError;
export function isTailscaleError(
  error: unknown,
  ...statuses: TailscaleError["status"][]
): error is TailscaleError {
  return (
    error instanceof TailscaleError &&
    (statuses.length === 0 || statuses.includes(error.status))
  );
}

export type { Args as OperationArgs };
