import type { ServerHttp2Stream } from "node:http2";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { zstdCompressSync } from "node:zlib";

export const user = {
  ID: 1,
  DisplayName: "Local developer",
  LoginName: "dev@mesh.test",
};

export const validKey = (value: unknown, prefix: string): value is string =>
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

export interface Peer {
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

export interface Request {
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

export interface Watcher {
  peer: Peer;
  stream: ServerHttp2Stream;
  compressed: boolean;
}

export function localEndpoints(input: unknown) {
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
export function mapFrame(value: unknown) {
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

export function reply(stream: ServerHttp2Stream, status: number, body: unknown) {
  if (stream.destroyed || stream.closed) return;
  stream.respond({ ":status": status, "content-type": "application/json" });
  stream.end(JSON.stringify(body));
}

export async function read(stream: ServerHttp2Stream) {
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

export function deviceInfo(peer: Peer) {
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
