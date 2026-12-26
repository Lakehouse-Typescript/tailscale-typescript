import {
  routes,
  type Inputs,
  type Outputs,
  type Operation,
  type Schemas,
} from "./generated.js";
export type {
  Inputs,
  Outputs,
  Operation,
  Schemas,
  FilterValue,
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
function segment(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value === "." ||
    value === ".."
  )
    throw new TypeError("Expected a nonempty path segment");
  return encodeURIComponent(value);
}
function append(query: URLSearchParams, key: string, value: unknown) {
  if (value === undefined) return;
  for (const v of Array.isArray(value) ? value : [value]) {
    if (!["number", "boolean", "string"].includes(typeof v))
      throw new TypeError("Expected a scalar query parameter");
    query.append(key, String(v));
  }
}
// Public descriptions are copies. Internal request plans only retain static
// route metadata, never a caller's tailnet, path values or credentials.
const plans = new Map<Operation, ReturnType<typeof compileRoute>>();
function compileRoute(id: Operation) {
  if (!Object.hasOwn(routes, id)) throw new TypeError("Unknown API operation");
  const route = routes[id];
  const allowed = new Set([
    ...route.query,
    ...route.headers,
    ...route.required,
  ]);
  if (route.path.includes("{tailnet}")) allowed.add("tailnet");
  if (id === "listTailnetDevices") allowed.add("filters");
  const parts = route.path.split(/\{(\w+)\}/);
  return { route, allowed, parts };
}
function prepare(
  id: Operation,
  params: Record<string, unknown>,
  tailnet: string,
  raw: boolean,
) {
  let plan = plans.get(id);
  if (!plan) {
    plan = compileRoute(id);
    plans.set(id, plan);
  }
  const { route, allowed, parts } = plan;
  for (const key of Object.keys(params))
    if (!allowed.has(key)) throw new TypeError("Unexpected parameter " + key);
  for (const key of route.required)
    if (params[key] == null) throw new TypeError("Missing parameter " + key);
  let path = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i]!;
    path +=
      segment(name === "tailnet" ? (params.tailnet ?? tailnet) : params[name]) +
      parts[i + 1]!;
  }
  if (route.query.length || params.filters) {
    const query = new URLSearchParams();
    for (const name of route.query) append(query, name, params[name]);
    if (params.filters)
      for (const [key, value] of Object.entries(params.filters)) {
        if (!/^[a-zA-Z]\w*$/.test(key) || key === "fields")
          throw new TypeError("Invalid filter name");
        append(query, key, value);
      }
    if (query.size) path += "?" + query;
  }
  const headers = new Headers();
  if (!(id === "getPolicyFile" && params.details === true))
    headers.set("Accept", raw ? "application/hujson" : "application/json");
  if (params.ifMatch !== undefined)
    headers.set("If-Match", String(params.ifMatch));
  let body: string | undefined;
  if (params.body !== undefined) {
    const hujson = route.hujson && typeof params.body === "string";
    headers.set(
      "Content-Type",
      hujson ? "application/hujson" : "application/json",
    );
    body = hujson ? String(params.body) : JSON.stringify(params.body);
    if (body === undefined)
      throw new TypeError("Expected a serializable request body");
  }
  return { path, headers, body, route };
}

function retryDelay(response: Response) {
  const value = response.headers.get("retry-after");
  if (!value) return;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 0) : undefined;
}
async function apiError(id: Operation | "oauth", res: Response) {
  const text = await res.text();
  let details: unknown = text;
  try {
    details = JSON.parse(text);
  } catch {}
  return new TailscaleError(id, res.status, details, retryDelay(res));
}
function abortable<T>(task: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    task
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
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
  #refresh?: Promise<string>;
  constructor(options: ClientOptions) {
    if (!options || Boolean(options.token) === Boolean(options.oauth))
      throw new TypeError("Supply one token or OAuth client");
    const base = new URL(options.baseURL ?? "https://api.tailscale.com/api/v2");
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
    if (
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      !(base.protocol === "https:" || (local && base.protocol === "http:"))
    )
      throw new TypeError("Use an HTTPS API base URL or loopback HTTP");
    this.#base = base.href.replace(/\/+$/, "");
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = options.timeoutMs ?? 30000;
    this.#retries = options.retries ?? 2;
    if (
      !Number.isSafeInteger(this.#timeout) ||
      this.#timeout < 1 ||
      this.#timeout > 2147483647
    )
      throw new RangeError("Invalid timeout");
    if (
      !Number.isSafeInteger(this.#retries) ||
      this.#retries < 0 ||
      this.#retries > 10
    )
      throw new RangeError("Expected 0 to 10 retries");
  }
  async #exchange(credentials: OAuthCredentials) {
    const body = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      grant_type: "client_credentials",
    });
    if (credentials.scopes?.length)
      body.set("scope", credentials.scopes.join(" "));
    const res = await this.#fetch(this.#base + "/oauth/token", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(this.#timeout),
      redirect: "error",
      credentials: "omit",
    });
    if (!res.ok) throw await apiError("oauth", res);
    const { access_token: value, expires_in: ttl } = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    if (typeof value !== "string" || !value.trim())
      throw new TypeError("Invalid OAuth response");
    if (Number.isFinite(ttl) && ttl > 0)
      this.#cached = {
        value,
        until: Date.now() + ttl * 1000 - Math.min(60000, ttl * 100),
      };
    return value;
  }
  #token() {
    const { token, oauth } = this.#options;
    if (!oauth) return typeof token === "function" ? token() : token;
    if (this.#cached && Date.now() < this.#cached.until)
      return this.#cached.value;
    return (this.#refresh ??= this.#exchange(oauth).finally(() => {
      this.#refresh = undefined;
    }));
  }
  async #run<T>(
    id: Operation,
    input: object,
    options: RequestOptions,
    raw = false,
  ): Promise<ApiResponse<T>> {
    const { path, headers, body, route } = prepare(
      id,
      input as Record<string, unknown>,
      this.#options.tailnet ?? "-",
      raw,
    );
    const timeout = AbortSignal.timeout(this.#timeout);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
    signal.throwIfAborted();
    const credentials = this.#token();
    const token =
      typeof credentials === "string"
        ? credentials
        : await abortable(credentials, signal);
    if (!token?.trim() || /\s/.test(token))
      throw new TypeError("Invalid bearer token");
    headers.set("Authorization", "Bearer " + token);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const res = await this.#fetch(this.#base + path, {
        method: route.method,
        headers,
        body,
        signal,
        redirect: "error",
        credentials: "omit",
      });
      if (!res.ok) {
        const error = await apiError(id, res);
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
      const text = await res.text();
      let data: unknown;
      if (route.response) {
        if (raw) data = text;
        else if (
          !text.trim() &&
          id === "batchUpdateCustomDevicePostureAttributes"
        )
          data = null;
        else
          try {
            data = JSON.parse(text);
          } catch {
            throw new TailscaleError(
              id,
              res.status,
              "Expected a JSON response",
            );
          }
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
    return this.#run<Outputs[K]>(id, input ?? {}, options ?? {});
  }
  async call<K extends Operation>(id: K, ...args: Args<K>) {
    return (await this.request(id, ...args)).data;
  }
  readPolicy(options: RequestOptions = {}) {
    return this.#run<string>("getPolicyFile", {}, options, true);
  }
  writePolicy(body: string, ifMatch: string, options: RequestOptions = {}) {
    if (!ifMatch) throw new TypeError("Supply the current policy ETag");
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
      yield* page.tailnets ?? [];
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
