import { execFile } from "node:child_process";
import { randomBytes, X509Certificate, createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import nacl from "tweetnacl";

async function certificate() {
  const dir = await mkdtemp(join(tmpdir(), "mesh-tls-"));
  try {
    const key = join(dir, "key.pem");
    const { stdout: cert } = await promisify(execFile)("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-days",
      "2",
      "-subj",
      "/CN=relay.mesh.test",
      "-addext",
      "subjectAltName=DNS:relay.mesh.test",
    ]);
    const hash = createHash("sha256")
      .update(new X509Certificate(cert).raw)
      .digest("hex");
    return { key: await readFile(key), cert, hash };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function send(socket: Duplex, type: number, payload?: Buffer, prefix?: Buffer) {
  if (socket.destroyed) return;
  if (socket.writableLength > 1024 * 1024) {
    socket.destroy();
    return;
  }
  const offset = 5 + (prefix?.length ?? 0);
  const frame = Buffer.allocUnsafe(offset + (payload?.length ?? 0));
  frame[0] = type;
  frame.writeUInt32BE(frame.length - 5, 1);
  prefix?.copy(frame, 5);
  payload?.copy(frame, offset);
  socket.write(frame);
}

// The listener is IPv4 loopback only. Reply with RFC 5389 XOR-MAPPED-ADDRESS.
function stunServer() {
  const udp = createSocket("udp4");
  udp.on("message", (msg, remote) => {
    if (
      msg.length < 20 ||
      msg.readUInt16BE() !== 1 ||
      msg.readUInt16BE(2) !== msg.length - 20 ||
      msg.readUInt32BE(4) !== 0x2112a442
    )
      return;
    const out = Buffer.alloc(32);
    out.writeUInt16BE(0x101);
    out.writeUInt16BE(12, 2);
    msg.copy(out, 4, 4, 20);
    out.writeUInt16BE(0x20, 20);
    out.writeUInt16BE(8, 22);
    out[25] = 1;
    out.writeUInt16BE(remote.port ^ 0x2112, 26);
    remote.address.split(".").forEach((n, i) => {
      out[28 + i] = Number(n) ^ out[4 + i]!;
    });
    udp.send(out, remote.port, remote.address);
  });
  return udp;
}

export async function startRelay(
  allowed: (key: string) => boolean,
  report: (error: Error) => void,
) {
  const tls = await certificate();
  const pair = nacl.box.keyPair();
  const clients = new Map<string, Duplex>();
  const sockets = new Set<Duplex>();
  const server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    res.writeHead(req.url === "/derp/probe" ? 200 : 404);
    res.end();
  });
  const udp = stunServer();
  let relayed = 0;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/derp" || req.headers.upgrade?.toLowerCase() !== "derp") {
      socket.destroy();
      return;
    }
    socket.on("error", report);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: DERP\r\n\r\n",
    );
    send(socket, 1, Buffer.concat([Buffer.from("DERP🔑"), pair.publicKey]));
    let source: Buffer | undefined;
    let pending: Buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => socket.destroy(), 10000).unref();
    socket.once("close", () => {
      clearTimeout(timeout);
      if (!source) return;
      const key = source.toString("hex");
      if (clients.get(key) !== socket) return;
      clients.delete(key);
      for (const other of clients.values())
        send(other, 8, Buffer.concat([source, Buffer.of(0)]));
    });
    function handle(type: number, data: Buffer) {
      if (!source) {
        if (type !== 2 || data.length < 72 || data.length > 4096)
          throw new Error("Invalid DERP greeting");
        const pub = data.subarray(0, 32);
        const key = pub.toString("hex");
        if (!allowed("nodekey:" + key))
          throw new Error("Unregistered relay client");
        const clear = nacl.box.open(
          data.subarray(56),
          data.subarray(32, 56),
          pub,
          pair.secretKey,
        );
        if (!clear || JSON.parse(Buffer.from(clear).toString()).version !== 2)
          throw new Error("Invalid relay identity");
        clearTimeout(timeout);
        source = pub;
        clients.get(key)?.destroy();
        clients.set(key, socket);
        const nonce = randomBytes(24);
        send(
          socket,
          3,
          Buffer.concat([
            nonce,
            nacl.box(Buffer.from('{"version":2}'), nonce, pub, pair.secretKey),
          ]),
        );
      } else if (type === 4 && data.length >= 32) {
        const dst = data.subarray(0, 32);
        const peer = clients.get(dst.toString("hex"));
        if (peer) {
          send(peer, 5, data.subarray(32), source);
          relayed++;
        } else send(socket, 8, Buffer.concat([dst, Buffer.of(1)]));
      } else if (type === 0x12 && data.length === 8) send(socket, 0x13, data);
      else if (type !== 7 && type !== 6 && type !== 0x13)
        throw new Error("Unsupported DERP frame");
    }
    function receive(chunk: Buffer) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      try {
        while (pending.length >= 5) {
          const end = 5 + pending.readUInt32BE(1);
          if (end > 65573) throw new Error("DERP frame too large");
          if (pending.length < end) break;
          handle(pending[0]!, pending.subarray(5, end));
          pending = pending.subarray(end);
        }
      } catch (error) {
        report(error as Error);
        socket.destroy();
      }
    }
    socket.on("data", receive);
    if (head.length) receive(head);
  });
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  udp.on("error", report);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    udp.close();
    throw error;
  }
  const addr = server.address();
  if (!addr || typeof addr === "string")
    throw new Error("Expected relay address");
  const node = {
    Name: "1a",
    RegionID: 1,
    HostName: "relay.mesh.test",
    IPv4: "127.0.0.1",
    IPv6: "none",
    CertName: "sha256-raw:" + tls.hash,
    STUNPort: udp.address().port,
    DERPPort: addr.port,
  };
  const keepalive = setInterval(() => {
    for (const client of clients.values()) send(client, 6);
  }, 20000).unref();
  return {
    map: {
      Regions: {
        1: {
          RegionID: 1,
          RegionCode: "local",
          RegionName: "Local",
          Nodes: [node],
        },
      },
      OmitDefaultRegions: true,
    },
    stats: () => ({ connections: clients.size, packets: relayed }),
    disconnect: (key: string) =>
      clients.get(key.slice("nodekey:".length))?.destroy(),
    close() {
      clearInterval(keepalive);
      udp.close();
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
