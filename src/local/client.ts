import { Agent, request, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { checkTimeout, withDeadline } from "../deadline.js";

export interface PeerStatus {
  ID: string;
  PublicKey: string;
  HostName: string;
  DNSName: string;
  OS: string;
  UserID: number;
  TailscaleIPs: string[] | null;
  Online: boolean;
  Active: boolean;
  Relay: string;
  CurAddr: string;
  RxBytes: number;
  TxBytes: number;
  LastSeen: string;
  LastHandshake: string;
  Tags?: string[];
}
export interface Status {
  Version: string;
  BackendState: string;
  AuthURL: string;
  TailscaleIPs: string[] | null;
  Self: PeerStatus | null;
  Peer?: Record<string, PeerStatus> | null;
  Health: string[] | null;
  CurrentTailnet?: {
    Name: string;
    MagicDNSSuffix: string;
    MagicDNSEnabled: boolean;
  };
  User?: Record<string, { ID: number; LoginName: string; DisplayName: string }>;
}
export interface Preferences {
  ControlURL: string;
  Hostname: string;
  WantRunning: boolean;
  CorpDNS: boolean;
  RouteAll: boolean;
  ExitNodeID: string;
  ExitNodeIP: string;
  ExitNodeAllowLANAccess: boolean;
  AdvertiseTags: string[] | null;
  AdvertiseRoutes: string[] | null;
  ShieldsUp: boolean;
  RunSSH: boolean;
}
export interface Notification {
  Version: string;
  SessionID?: string;
  ErrMessage?: string;
  State?: number;
  BrowseToURL?: string;
  Prefs?: Preferences;
}
export interface ServeConfig {
  TCP?: Record<
    string,
    {
      TCPForward?: string;
      HTTPS?: boolean;
      HTTP?: boolean;
      TerminateTLS?: string;
    }
  >;
  Web?: Record<
    string,
    {
      Handlers: Record<
        string,
        { Proxy?: string; Text?: string; Path?: string }
      >;
    }
  >;
  AllowFunnel?: Record<string, boolean>;
}
export interface WhoIs {
  Node: {
    Name: string;
    ID: number;
    StableID: string;
    Tags?: string[];
    Addresses: string[];
  };
  UserProfile: { ID: number; LoginName: string; DisplayName: string };
  CapMap?: Record<string, unknown[]>;
}
export interface PingResult {
  IP: string;
  NodeIP: string;
  NodeName: string;
  Err: string;
  LatencySeconds: number;
  Endpoint?: string;
  DERPRegionID?: number;
  DERPRegionCode?: string;
}
export interface LocalOptions {
  socketPath?: string;
  timeoutMs?: number;
}
export class LocalError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(`Local API ${status}: ${message}`);
    this.name = "LocalError";
    this.status = status;
  }
}
const maxResponseBytes = 32 * 1024 * 1024;
async function errorPreview(res: IncomingMessage) {
  res.setEncoding("utf8");
  let text = "";
  for await (const chunk of res) {
    text += text ? chunk : (chunk as string).trimStart();
    if (text.length >= 1024) break;
  }
  return text.slice(0, 1024).trimEnd();
}

async function collect(res: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    if ((size += chunk.length) > maxResponseBytes)
      throw new RangeError("Local API response exceeds 32 MiB");
    chunks.push(chunk);
  }
  return chunks.length === 1
    ? chunks[0]!.toString()
    : Buffer.concat(chunks, size).toString();
}

export class LocalClient {
  #reads?: Agent;
  readonly socketPath: string;
  readonly timeoutMs: number;
  constructor(options: LocalOptions = {}) {
    this.socketPath =
      options.socketPath ?? "/var/run/tailscale/tailscaled.sock";
    if (
      typeof this.socketPath !== "string" ||
      !this.socketPath ||
      (!this.socketPath.startsWith("\0") && this.socketPath.includes("\0"))
    )
      throw new TypeError("Expected a Unix socket path");
    this.timeoutMs = checkTimeout(options.timeoutMs ?? 15_000);
  }
  #request(
    method: string,
    path: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    agent: Agent | false = false,
  ) {
    return request({
      socketPath: this.socketPath,
      method,
      path: "/localapi/v0/" + path,
      agent,
      headers: {
        Host: "local-tailscaled.sock",
        "Tailscale-Cap": "152",
        ...headers,
      },
      signal,
    });
  }
  async #open(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal,
    headers: Record<string, string> = {},
    watch = false,
  ) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      // Only short reads share sockets. Keep watches, upgrades and mutations
      // independent, and retry a stale pooled connection once on a fresh socket.
      const send = (agent: Agent | false) => {
        let received = false;
        const req = this.#request(method, path, headers, signal, agent);
        req
          .once("error", (error: NodeJS.ErrnoException) => {
            if (
              agent &&
              req.reusedSocket &&
              !received &&
              error.code === "ECONNRESET" &&
              !signal.aborted
            )
              send(false);
            else reject(error);
          })
          .once("response", (response) => {
            received = true;
            resolve(response);
          })
          .end(payload);
      };
      send(
        method === "GET" && !watch
          ? (this.#reads ??= new Agent({
              keepAlive: true,
              maxFreeSockets: 2,
              timeout: 5000,
            }))
          : false,
      );
    });
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300)
      throw new LocalError(
        res.statusCode ?? 0,
        await errorPreview(res),
      );
    return res;
  }
  #send(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ) {
    return withDeadline(this.timeoutMs, signal, async (abort) => {
      const res = await this.#open(method, path, body, abort, headers);
      const text = await collect(res);
      abort.throwIfAborted();
      return { text, headers: res.headers };
    });
  }
  async #empty(path: string, body?: unknown, signal?: AbortSignal) {
    await this.#send("POST", path, body, signal);
  }
  async #json<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const { text } = await this.#send(method, path, body, signal);
    return JSON.parse(text) as T;
  }
  status(options: { peers?: boolean; signal?: AbortSignal } = {}) {
    return this.#json<Status>(
      "GET",
      options.peers === false ? "status?peers=false" : "status",
      undefined,
      options.signal,
    );
  }
  prefs(signal?: AbortSignal) {
    return this.#json<Preferences>("GET", "prefs", undefined, signal);
  }
  editPrefs(patch: Partial<Preferences>, signal?: AbortSignal) {
    const fields: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      fields[name] = value;
      fields[name + "Set"] = true;
    }
    return this.#json<Preferences>("PATCH", "prefs", fields, signal);
  }
  start(
    options: {
      authKey?: string;
      prefs?: Partial<Preferences>;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.#empty(
      "start",
      { AuthKey: options.authKey, UpdatePrefs: options.prefs },
      options.signal,
    );
  }
  loginInteractive(signal?: AbortSignal) {
    return this.#empty("login-interactive", undefined, signal);
  }
  logout(signal?: AbortSignal) {
    return this.#empty("logout", undefined, signal);
  }
  down(signal?: AbortSignal) {
    return this.editPrefs({ WantRunning: false }, signal);
  }
  up(signal?: AbortSignal) {
    return this.editPrefs({ WantRunning: true }, signal);
  }
  whoIs(address: string, signal?: AbortSignal) {
    return this.#json<WhoIs>(
      "GET",
      "whois?" + new URLSearchParams({ addr: address }),
      undefined,
      signal,
    );
  }
  ping(
    ip: string,
    type: "disco" | "TSMP" | "ICMP" | "peerapi" = "disco",
    signal?: AbortSignal,
  ) {
    return this.#json<PingResult>(
      "POST",
      "ping?" + new URLSearchParams({ ip, type, size: "0" }),
      undefined,
      signal,
    );
  }
  async metrics(signal?: AbortSignal) {
    return (await this.#send("GET", "metrics", undefined, signal)).text;
  }
  async getServeConfig(signal?: AbortSignal) {
    const res = await this.#send("GET", "serve-config", undefined, signal);
    const config: ServeConfig | null = JSON.parse(res.text);
    return { config, etag: res.headers.etag };
  }
  async setServeConfig(
    config: ServeConfig | null,
    etag?: string,
    signal?: AbortSignal,
  ) {
    await this.#send(
      "POST",
      "serve-config",
      config,
      signal,
      etag ? { "If-Match": etag } : {},
    );
  }
  async *watch(
    options: { mask?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<Notification> {
    const { mask = 2, signal } = options;
    if (!Number.isSafeInteger(mask) || mask < 0)
      throw new RangeError("Expected a nonnegative watch mask");
    // Only opening the stream has a deadline. A quiet watch can stay open.
    const res = await withDeadline(this.timeoutMs, signal, (abort) =>
      this.#open(
        "GET",
        "watch-ipn-bus?mask=" + mask,
        undefined,
        abort,
        {},
        true,
      ),
    );
    try {
      // LF cannot occur inside a UTF-8 sequence. Scan only new bytes and
      // decode a fragmented notification once, after its last byte arrives.
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        let start = 0;
        while (start < chunk.length) {
          signal?.throwIfAborted();
          const end = chunk.indexOf(0x0a, start);
          size += (end < 0 ? chunk.length : end) - start;
          if (size > maxResponseBytes)
            throw new RangeError("Oversized notification");
          if (end < 0) {
            parts.push(chunk.subarray(start));
            break;
          }
          let line: string;
          if (parts.length) {
            parts.push(chunk.subarray(start, end));
            line = Buffer.concat(parts, size).toString();
            parts.length = 0;
          } else line = chunk.toString("utf8", start, end);
          size = 0;
          start = end + 1;
          if (line.trim()) yield JSON.parse(line);
        }
      }
      signal?.throwIfAborted();
      if (size) {
        const line = Buffer.concat(parts, size).toString();
        if (line.trim()) yield JSON.parse(line);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      res.destroy();
    }
  }
  async waitForPeer(
    hostname: string,
    signal: AbortSignal = AbortSignal.timeout(this.timeoutMs),
  ) {
    while (true) {
      signal.throwIfAborted();
      const status = await this.status({ signal });
      const peer = Object.values(status.Peer ?? {}).find(
        (p) =>
          p.Online &&
          (p.HostName === hostname ||
            p.DNSName === hostname ||
            p.DNSName === hostname + "."),
      );
      if (peer) return peer;
      try {
        await delay(50, undefined, { signal });
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    }
  }
  /** The caller owns the upgraded socket. Only daemon-proxied connections are accepted. */
  dial(host: string, port: number, signal?: AbortSignal): Promise<Duplex> {
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new RangeError("Expected host and port from 1 to 65535");
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const req = this.#request("POST", "dial", {
        Connection: "upgrade",
        Upgrade: "ts-dial",
        "Dial-Host": host,
        "Dial-Port": String(port),
        "Dial-Network": "tcp",
      });
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const cancel = () => {
        reject(abort.reason);
        req.destroy();
      };
      abort.addEventListener("abort", cancel, { once: true });
      const cleanup = () => abort.removeEventListener("abort", cancel);
      req.once("error", (error) => {
        cleanup();
        reject(error);
      });
      req.once("response", (res) => {
        cleanup();
        res.destroy();
        reject(
          new LocalError(res.statusCode ?? 0, "Daemon declined proxied dial"),
        );
      });
      req.once("upgrade", (res, socket, head) => {
        cleanup();
        if (res.statusCode !== 101 || res.headers.upgrade !== "ts-dial") {
          socket.destroy();
          reject(new LocalError(res.statusCode ?? 0, "Invalid dial upgrade"));
          return;
        }
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      req.end();
    });
  }
}
