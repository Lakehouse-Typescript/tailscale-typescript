import {
  createHash,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from "node:crypto";
import { Duplex } from "node:stream";

const hash = (value: Buffer | string) =>
  createHash("blake2s256").update(value).digest();
const empty = Buffer.alloc(0);

function derive(chain: Buffer, secret: Buffer) {
  const keys = Buffer.from(hkdfSync("blake2s256", secret, chain, empty, 64));
  return [keys.subarray(0, 32), keys.subarray(32)] as const;
}

export function identity() {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return {
    privateKey,
    bytes: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"),
  };
}

function exchange(key: KeyObject, peer: Buffer) {
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "X25519", x: peer.toString("base64url") },
  });
  return diffieHellman({ privateKey: key, publicKey });
}

function open(key: Buffer, nonce: Buffer, input: Buffer, aad: Buffer = empty) {
  const cipher = createDecipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(aad, { plaintextLength: input.length - 16 });
  cipher.setAuthTag(input.subarray(-16));
  return Buffer.concat([cipher.update(input.subarray(0, -16)), cipher.final()]);
}

function seal(key: Buffer, nonce: Buffer, input: Buffer, aad: Buffer = empty) {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(aad, { plaintextLength: input.length });
  return Buffer.concat([
    cipher.update(input),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

// The controlbase prologue binds the cleartext capability version into Noise IK.
export function handshake(server: ReturnType<typeof identity>, init: Buffer) {
  if (init.length !== 101 || init[2] !== 1 || init.readUInt16BE(3) !== 96)
    throw new Error("Invalid initiation");
  let transcript = hash("Noise_IK_25519_ChaChaPoly_BLAKE2s");
  let chain = transcript;
  const mix = (data: Buffer) => {
    transcript = hash(Buffer.concat([transcript, data]));
  };
  function dh(key: KeyObject, peer: Buffer) {
    const [next, cipherKey] = derive(chain, exchange(key, peer));
    chain = next;
    return cipherKey;
  }
  const zero = Buffer.alloc(12);
  mix(Buffer.from("Tailscale Control Protocol v" + init.readUInt16BE()));
  mix(server.bytes);
  const remote = init.subarray(5, 37);
  mix(remote);
  const encrypted = init.subarray(37, 85);
  const machine = open(
    dh(server.privateKey, remote),
    zero,
    encrypted,
    transcript,
  );
  mix(encrypted);
  const tag = init.subarray(85);
  open(dh(server.privateKey, machine), zero, tag, transcript);
  mix(tag);
  const ephemeral = identity();
  mix(ephemeral.bytes);
  dh(ephemeral.privateKey, remote);
  const proof = seal(
    dh(ephemeral.privateKey, machine),
    zero,
    empty,
    transcript,
  );
  const [rx, tx] = derive(chain, empty);
  return {
    machine: "mkey:" + machine.toString("hex"),
    reply: Buffer.concat([Buffer.from([2, 0, 48]), ephemeral.bytes, proof]),
    rx,
    tx,
  };
}

function counter() {
  let value = 0n;
  return () => {
    if (value === 0xffffffffffffffffn) throw new Error("Session exhausted");
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(value++, 4);
    return nonce;
  };
}

// Each record is at most 4096 bytes including the header and Poly1305 tag.
export function records(
  socket: Duplex,
  keys: ReturnType<typeof handshake>,
  head: Buffer,
) {
  const rx = counter(),
    tx = counter();
  let pending: Buffer = head;
  const stream = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk: Buffer, _encoding, done) {
      try {
        const frames: Buffer[] = [];
        for (let i = 0; i < chunk.length; i += 4077) {
          const ciphertext = seal(keys.tx, tx(), chunk.subarray(i, i + 4077));
          const header = Buffer.from([4, 0, 0]);
          header.writeUInt16BE(ciphertext.length, 1);
          frames.push(header, ciphertext);
        }
        socket.write(Buffer.concat(frames), done);
      } catch (error) {
        done(error as Error);
      }
    },
    final(done) {
      socket.end(done);
    },
    destroy(error, done) {
      socket.destroy();
      done(error);
    },
  });
  function receive(data: Buffer) {
    try {
      pending = pending.length ? Buffer.concat([pending, data]) : data;
      while (pending.length >= 3) {
        const end = pending.readUInt16BE(1) + 3;
        if (pending[0] !== 4 || end < 19 || end > 4096)
          throw new Error("Invalid record");
        if (pending.length < end) break;
        const clear = open(keys.rx, rx(), pending.subarray(3, end));
        pending = pending.subarray(end);
        if (!stream.push(clear)) socket.pause();
      }
    } catch (error) {
      stream.destroy(error as Error);
    }
  }
  socket
    .on("data", receive)
    .once("end", () => stream.push(null))
    .once("close", () => stream.destroy());
  socket.on("error", (error) => stream.destroy(error));
  if (head.length) queueMicrotask(() => receive(empty));
  return stream;
}
