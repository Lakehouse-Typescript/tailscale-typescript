import type { TailscaleClient } from "../index.js";
import { Management } from "./management.js";
import { createServer } from "node:http";
import { performServerHandshake, type ServerHttp2Stream } from "node:http2";
import { isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import { zstdCompressSync } from "node:zlib";
import {
  startNode,
  type NodeOptions,
  type ManagedNode,
} from "../local/index.js";
import { startRelay } from "./relay.js";
import { handshake, identity, records } from "./noise.js";

const domain = "mesh.test";
const user = {
  ID: 1,
  DisplayName: "Local developer",
  LoginName: "dev@mesh.test",
};
const protocol = "tailscale-control-protocol";

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validLabel = (value: unknown): value is string =>
  typeof value === "string" && label.test(value);
const validKey = (value: unknown, prefix: string): value is string =>
  typeof value === "string" &&
  value.startsWith(prefix + ":") &&
  /^[a-f0-9]{64}$/.test(value.slice(prefix.length + 1)) &&
  !value.endsWith("0".repeat(64));

interface Hostinfo {
  Hostname: string;
  OS?: string;
  IPNVersion?: string;
  Services?: unknown[];
}
interface Peer {
  ID: number;
  StableID: string;
  Name: string;
  Key: string;
  Machine: string;
  User: number;
  Cap: number;
  HomeDERP: number;
  MachineAuthorized: boolean;
  Addresses: string[];
  Hostinfo: Hostinfo;
  Created: string;
  Online: boolean;
  DiscoKey?: string;
  Endpoints: string[];
}
interface Request {
  NodeKey: string;
  Hostinfo?: Hostinfo;
  Version: number;
  Expiry?: string;
  Auth?: { AuthKey?: string };
  Stream?: boolean;
  ReadOnly?: boolean;
  OmitPeers?: boolean;
  Compress?: string;
  DiscoKey?: string;
  Endpoints?: string[];
}
interface Watcher {
  peer: Peer;
  stream: ServerHttp2Stream;
  compressed: boolean;
}
interface PendingJoin {
  keyId: string;
  peerId?: string;
}
export interface Grant {
  from: string;
  to: string;
  ports: readonly number[];
}
function copyGrant(grant: Grant): Grant {
  if (
    !validLabel(grant?.from) ||
    !validLabel(grant.to) ||
    !Array.isArray(grant.ports)
  )
    throw new TypeError("Expected a grant with DNS labels and a list of ports");
  const ports = [...grant.ports];
  if (
    !ports.every((port) => Number.isInteger(port) && port > 0 && port <= 65535)
  )
    throw new TypeError("Expected ports from 1 to 65535");
  return { from: grant.from, to: grant.to, ports };
}
export interface ControlOptions {
  port?: number;
  /** By default enrolled nodes can talk to each other. An empty list isolates all nodes. */
  grants?: readonly Grant[];
  onError?: (error: Error) => void;
}

function localEndpoints(input: unknown) {
  if (!Array.isArray(input)) return [];
  const addresses = new Set(
    Object.values(networkInterfaces()).flatMap(
      (list) => list?.map((i) => i.address) ?? [],
    ),
  );
  return input.slice(0, 32).filter((s): s is string => {
    if (typeof s !== "string") return false;
    const match = /^(?:\[([a-f0-9:]+)\]|([\d.]+)):(\d{1,5})$/i.exec(s);
    if (!match) return false;
    const host = match[1] ?? match[2]!;
    return (
      isIP(host) !== 0 &&
      addresses.has(host) &&
      +match[3]! > 0 &&
      +match[3]! <= 65535
    );
  });
}

// Share immutable map frames within one broadcast. Each session applies its own
// transport encryption after the HTTP/2 stream accepts these bytes.
function mapFrame(value: unknown) {
  let json: Buffer | undefined,
    plain: Buffer | undefined,
    compressed: Buffer | undefined;
  function encode(compress: boolean) {
    json ??= Buffer.from(JSON.stringify(value));
    const data = compress ? zstdCompressSync(json) : json;
    const frame = Buffer.allocUnsafe(4 + data.length);
    frame.writeUInt32LE(data.length);
    data.copy(frame, 4);
    return frame;
  }
  return (w: Watcher) => {
    if (w.stream.destroyed || w.stream.closed) return;
    if (w.stream.writableLength > 1024 * 1024) {
      w.stream.close();
      return;
    }
    w.stream.write(
      w.compressed ? (compressed ??= encode(true)) : (plain ??= encode(false)),
    );
  };
}

const keepAlive = mapFrame({ KeepAlive: true });

function reply(stream: ServerHttp2Stream, status: number, body: unknown) {
  if (stream.destroyed || stream.closed) return;
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(JSON.stringify(body));
}

async function read(stream: ServerHttp2Stream) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > 1024 * 1024)
      throw new Error("Request too large");
    chunks.push(chunk);
  }
  // A cancelled HTTP/2 request can end the iterator before its body arrives.
  // Only complete machine requests may update registration or peer state.
  if (stream.aborted || stream.closed || stream.destroyed) return;
  if (!size) {
    reply(stream, 400, { Error: "Missing request body" });
    return;
  }
  const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
  const req = JSON.parse(data.toString()) as Request;
  if (
    !validKey(req?.NodeKey, "nodekey") ||
    !Number.isSafeInteger(req.Version) ||
    req.Version < 68
  )
    throw new Error("Invalid machine request");
  return req;
}

function deviceInfo(peer: Peer) {
  return {
    id: String(peer.ID),
    nodeId: peer.StableID,
    name: peer.Name.slice(0, -1),
    hostname: peer.Hostinfo.Hostname,
    addresses: peer.Addresses.map((a) => a.split("/")[0]!),
    os: peer.Hostinfo.OS,
    clientVersion: peer.Hostinfo.IPNVersion,
    authorized: true,
    isEphemeral: true,
    created: peer.Created,
    connectedToControl: peer.Online,
    user: user.LoginName,
    nodeKey: peer.Key,
    machineKey: peer.Machine,
  };
}

export class ControlServer {
  #key = identity();
  #relay?: Awaited<ReturnType<typeof startRelay>>;
  relayStats() {
    return this.#relay!.stats();
  }
  #nodes = new Map<string, Peer>();
  #byName = new Map<string, Peer>();
  #byId = new Map<string, Peer>();
  #management = new Management({
    devices: () => Array.from(this.#nodes.values(), deviceInfo),
    device: (id) => {
      const peer = this.#byId.get(id);
      return peer ? deviceInfo(peer) : undefined;
    },
    remove: (id) => this.remove(id),
  });
  managementClient(): Pick<
    TailscaleClient,
    | "listTailnetDevices"
    | "getDevice"
    | "deleteDevice"
    | "listTailnetKeys"
    | "createKey"
    | "getKey"
    | "deleteKey"
  > {
    return this.#management.client(this.url);
  }
  #managed = new Set<Promise<ManagedNode>>();
  #joining = new Map<string, PendingJoin>();
  #shutdown = new AbortController();
  #watches = new Set<Watcher>();
  #connections = new Set<Socket>();
  #next = 1;
  #grants?: readonly Grant[];
  #server = createServer((req, res) => {
    if (this.#shutdown.signal.aborted) {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.url?.startsWith("/api/v2/")) {
      void this.#management.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
      return;
    }
    if (req.method === "GET" && req.url?.split("?")[0] === "/key") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          publicKey: "mkey:" + this.#key.bytes.toString("hex"),
        }),
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  #timer?: NodeJS.Timeout;
  #closing?: Promise<void>;
  #report: (error: Error) => void;

  private constructor(options: ControlOptions) {
    this.#report = options.onError ?? (() => {});
    this.setGrants(options.grants);
    this.#server.on("connection", (socket) => {
      this.#connections.add(socket);
      socket.once("close", () => this.#connections.delete(socket));
    });
    this.#server.on("upgrade", (req, socket, head) => {
      try {
        if (
          req.method !== "POST" ||
          req.url !== "/ts2021" ||
          req.headers.upgrade?.toLowerCase() !== protocol
        )
          throw new Error("Unsupported upgrade");
        const value = req.headers["x-tailscale-handshake"];
        if (typeof value !== "string") throw new Error("Missing handshake");
        const keys = handshake(this.#key, Buffer.from(value, "base64"));
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`,
        );
        socket.write(keys.reply);
        const channel = records(socket, keys, head);
        channel.on("error", this.#report);
        const session = performServerHandshake(channel, {
          settings: { maxConcurrentStreams: 32 },
        });
        session.on("error", this.#report);
        session.setTimeout(90_000, () => session.destroy());
        session.on("stream", (stream, headers) => {
          stream.on("error", this.#report);
          if (headers[":method"] !== "POST") {
            reply(stream, 405, {});
            return;
          }
          void this.#handle(stream, headers[":path"], keys.machine).catch(
            (error) => {
              this.#report(error);
              if (stream.headersSent) stream.close();
              else reply(stream, 400, { Error: "Malformed request" });
            },
          );
        });
      } catch (error) {
        socket.destroy();
        this.#report(error as Error);
      }
    });
  }

  static async listen(options: ControlOptions = {}) {
    const control = new ControlServer(options);
    control.#server.listen(options.port ?? 0, "127.0.0.1");
    await once(control.#server, "listening");
    try {
      control.#relay = await startRelay(
        (key) => control.#nodes.has(key),
        control.#report,
      );
    } catch (error) {
      await control.close();
      throw error;
    }
    control.#timer = setInterval(() => {
      for (const w of control.#watches) keepAlive(w);
      control.#management.expire();
    }, 25000).unref();
    return control;
  }

  get url() {
    const addr = this.#server.address();
    if (!addr || typeof addr === "string") throw new Error("Server is closed");
    return "http://127.0.0.1:" + addr.port;
  }

  #issue(ttlMs: number, hostname?: string) {
    if (this.#closing) throw new Error("Server is closed");
    if (hostname !== undefined && !validLabel(hostname))
      throw new TypeError("Expected a lowercase DNS label");
    return this.#management.issue(ttlMs, hostname);
  }
  issueKey(ttlMs = 60_000, hostname?: string) {
    return this.#issue(ttlMs, hostname).key;
  }
  async addNode(
    hostname: string,
    options: Omit<NodeOptions, "hostname" | "authKey" | "controlURL"> = {},
  ) {
    if (!validLabel(hostname))
      throw new TypeError("Expected a lowercase DNS label");
    if (this.#joining.has(hostname) || this.#byName.has(hostname))
      throw new Error("Hostname already in use");
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.#shutdown.signal])
      : this.#shutdown.signal;
    const { key: authKey, id: keyId } = this.#issue(60_000, hostname);
    const join: PendingJoin = { keyId };
    this.#joining.set(hostname, join);
    const pending = startNode({
      ...options,
      hostname,
      authKey,
      controlURL: this.url,
      signal,
    });
    this.#managed.add(pending);
    try {
      const node = await pending;
      void node.exited.then(() => {
        this.#managed.delete(pending);
        if (join.peerId) this.remove(join.peerId);
      });
      return node;
    } catch (error) {
      this.#managed.delete(pending);
      if (join.peerId) this.remove(join.peerId);
      throw error;
    } finally {
      this.#joining.delete(hostname);
      this.revokeKey(authKey);
    }
  }
  revokeKey(key: string) {
    return this.#management.revoke(key);
  }
  devices() {
    return [...this.#nodes.values()].map((p) => ({
      id: p.StableID,
      name: p.Hostinfo.Hostname,
      online: p.Online,
      addresses: p.Addresses.map((ip) => ip.split("/")[0]!),
      created: p.Created,
    }));
  }
  remove(id: string) {
    const node = this.#byId.get(id);
    if (!node || node.StableID !== id) return false;
    this.#nodes.delete(node.Key);
    this.#byName.delete(node.Hostinfo.Hostname);
    this.#byId.delete(node.StableID);
    this.#byId.delete(String(node.ID));
    this.#relay?.disconnect(node.Key);
    for (const w of this.#watches) if (w.peer === node) w.stream.close();
    this.#broadcast({
      PeersRemoved: [node.ID],
      PacketFilter: this.#grants ? this.#filter() : undefined,
    });
    return true;
  }
  setGrants(grants?: readonly Grant[]) {
    if (this.#closing) throw new Error("Server is closed");
    if (grants !== undefined && !Array.isArray(grants))
      throw new TypeError("Expected a list of grants");
    this.#grants =
      grants === undefined ? undefined : Array.from(grants, copyGrant);
    this.#broadcast({ PacketFilter: this.#filter() });
  }
  #filter() {
    if (!this.#grants)
      return [
        {
          SrcIPs: ["*"],
          DstPorts: [{ IP: "*", Ports: { First: 0, Last: 65535 } }],
        },
      ];
    return this.#grants.flatMap(({ from, to, ports }) => {
      const src = this.#byName.get(from)?.Addresses,
        dst = this.#byName.get(to)?.Addresses;
      if (!src || !dst || !ports.length) return [];
      return [
        {
          SrcIPs: src,
          DstPorts: dst.flatMap((IP) =>
            ports.map((port) => ({ IP, Ports: { First: port, Last: port } })),
          ),
          IPProto: [6, 17],
        },
      ];
    });
  }

  #snapshot(w: Watcher) {
    // Monotonic IDs and insertion order keep snapshots sorted, even after removals.
    mapFrame({
      Node: w.peer,
      Peers: [...this.#nodes.values()].filter((p) => p !== w.peer),
      Domain: domain,
      UserProfiles: [user],
      ControlTime: new Date(),
      PacketFilter: this.#filter(),
      DERPMap: this.#relay?.map,
      DNSConfig: {
        Proxied: true,
        Domains: [domain],
        Routes: { [domain + "."]: [] },
      },
    })(w);
  }

  #broadcast(update: object, changed?: Peer) {
    const send = mapFrame(update);
    const self = changed && mapFrame({ Node: changed });
    for (const w of this.#watches) {
      if (this.#nodes.get(w.peer.Key) !== w.peer) continue;
      if (self && w.peer === changed) self(w);
      else send(w);
    }
  }

  #register(req: Request, machine: string) {
    let peer = this.#nodes.get(req.NodeKey);
    if (peer && peer.Machine !== machine) return { Error: "Machine mismatch" };
    if (
      peer &&
      req.Expiry &&
      !req.Expiry.startsWith("0001-") &&
      Date.parse(req.Expiry) <= Date.now()
    ) {
      this.remove(peer.StableID);
      return { NodeKeyExpired: true };
    }
    if (!peer) {
      const name = req.Hostinfo?.Hostname?.toLowerCase() ?? "";
      if (!validLabel(name) || this.#byName.has(name))
        return { Error: "Expected a unique DNS label" };
      if (this.#next > 65534) return { Error: "Address pool full" };
      const enrollment = this.#management.consume(
        req.Auth?.AuthKey ?? "",
        name,
      );
      if (!enrollment) return { Error: "Invalid or expired enrollment key" };
      const id = this.#next++;
      peer = {
        ID: id,
        StableID: "n" + id.toString(36),
        Key: req.NodeKey,
        Machine: machine,
        Name: name + "." + domain + ".",
        User: user.ID,
        MachineAuthorized: true,
        HomeDERP: 1,
        Cap: req.Version,
        Hostinfo: { Hostname: name },
        Created: new Date().toISOString(),
        Online: false,
        Endpoints: [],
        Addresses: [
          `100.64.${id >> 8}.${id & 255}/32`,
          `fd7a:115c:a1e0::${id.toString(16)}/128`,
        ],
      };
      this.#nodes.set(peer.Key, peer);
      this.#byName.set(name, peer);
      this.#byId.set(peer.StableID, peer);
      this.#byId.set(String(peer.ID), peer);
      // Registration precedes daemon readiness. Only roll back the identity
      // enrolled with this addNode call's key, even if the name is reused.
      const join = this.#joining.get(name);
      if (join && join.keyId === enrollment.id) join.peerId = peer.StableID;
      this.#broadcast({
        PeersChanged: [peer],
        PacketFilter: this.#grants ? this.#filter() : undefined,
      });
    }
    return {
      User: user,
      Login: { ...user, Provider: "local" },
      MachineAuthorized: true,
      NodeKeyExpired: false,
    };
  }
  async #handle(
    stream: ServerHttp2Stream,
    path: string | undefined,
    machine: string,
  ) {
    if (path !== "/machine/register" && path !== "/machine/map")
      return reply(stream, 404, {});
    const req = await read(stream);
    if (!req || stream.aborted || stream.destroyed || stream.closed) return;
    if (path === "/machine/register")
      return reply(stream, 200, this.#register(req, machine));
    const peer = this.#nodes.get(req.NodeKey);
    if (!peer || peer.Machine !== machine)
      return reply(stream, 403, { Error: "Unknown node" });
    if (!req.Stream && !req.ReadOnly) {
      const endpoints = localEndpoints(req.Endpoints);
      if (req.DiscoKey && !validKey(req.DiscoKey, "discokey"))
        return reply(stream, 400, { Error: "Invalid discovery key" });
      peer.Endpoints = endpoints;
      peer.DiscoKey = req.DiscoKey;
      const hi = req.Hostinfo;
      if (hi)
        peer.Hostinfo = {
          Hostname: peer.Hostinfo.Hostname,
          OS: hi.OS,
          IPNVersion: hi.IPNVersion,
          Services: hi.Services,
        };
      this.#broadcast({ PeersChanged: [peer] }, peer);
    }
    stream.respond({
      ":status": 200,
      "content-type": "application/octet-stream",
    });
    const w: Watcher = {
      stream,
      peer,
      compressed: req.Compress === "zstd",
    };
    if (!req.Stream) {
      if (!req.OmitPeers) this.#snapshot(w);
      stream.end();
      return;
    }
    if (!peer.Online) {
      peer.Online = true;
      this.#broadcast({ OnlineChange: { [peer.ID]: true } });
    }
    this.#watches.add(w);
    stream.once("close", () => {
      this.#watches.delete(w);
      if (this.#closing || this.#nodes.get(peer.Key) !== peer) return;
      for (const other of this.#watches) if (other.peer === peer) return;
      peer.Online = false;
      this.#broadcast({ OnlineChange: { [peer.ID]: false } });
    });
    this.#snapshot(w);
  }

  close() {
    return (this.#closing ??= this.#stop());
  }
  async #stop() {
    this.#shutdown.abort();
    this.#management.clear();
    const started = await Promise.allSettled(this.#managed);
    const closed = await Promise.allSettled(
      started.flatMap((node) =>
        node.status === "fulfilled" ? [node.value.close()] : [],
      ),
    );
    await new Promise<void>((resolve) => {
      clearInterval(this.#timer);
      this.#nodes.clear();
      this.#byName.clear();
      this.#byId.clear();
      const relay = this.#relay?.close();
      this.#server.close(() => resolve(relay));
      for (const socket of this.#connections) socket.destroy();
    });
    for (const result of closed)
      if (result.status === "rejected") throw result.reason;
  }
  [Symbol.asyncDispose]() {
    return this.close();
  }
}
export const startControlServer = ControlServer.listen;
