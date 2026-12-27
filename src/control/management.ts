import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  TailscaleClient,
  type Device,
  type Inputs,
  type Key,
} from "../index.js";

const hash = (value: string) => createHash("sha256").update(value).digest();
const caps = {
  devices: {
    create: { reusable: false, ephemeral: true, preauthorized: true },
  },
};
interface Enrollment {
  hostname?: string;
  expires: number;
  metadata: Key;
}
interface Registry {
  devices: () => Device[];
  device: (id: string) => Device | undefined;
  remove: (id: string) => boolean;
}

export class Management {
  #secret = randomBytes(32).toString("base64url");
  #keys = new Map<string, Enrollment>();
  #registry: Registry;
  constructor(registry: Registry) {
    this.#registry = registry;
  }
  client(url: string) {
    return new TailscaleClient({
      baseURL: url + "/api/v2",
      token: this.#secret,
      retries: 0,
    });
  }
  issue(ttlMs: number, hostname?: string, description?: string) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 90 * 86400000)
      throw new RangeError("Expected a positive lifetime up to 90 days");
    const key = "tskey-auth-" + randomBytes(32).toString("base64url");
    const expires = Date.now() + ttlMs;
    const metadata = {
      id: "k" + randomBytes(12).toString("hex"),
      keyType: "auth",
      created: new Date().toISOString(),
      expires: new Date(expires).toISOString(),
      expirySeconds: ttlMs / 1000,
      capabilities: caps,
      description,
    } satisfies Key;
    this.#keys.set(hash(key).toString("hex"), { expires, hostname, metadata });
    return { ...metadata, key };
  }
  revoke(key: string) {
    return this.#keys.delete(hash(key).toString("hex"));
  }
  consume(key: string, hostname: string) {
    const id = hash(key).toString("hex");
    const grant = this.#keys.get(id);
    if (
      !grant ||
      grant.expires <= Date.now() ||
      (grant.hostname && grant.hostname !== hostname)
    )
      return;
    this.#keys.delete(id);
    return grant.metadata;
  }
  expire() {
    for (const [id, grant] of this.#keys)
      if (grant.expires <= Date.now()) this.#keys.delete(id);
  }
  clear() {
    this.#keys.clear();
    this.#secret = randomBytes(32).toString("base64url");
  }
  async handle(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, body?: unknown) => {
      res.writeHead(code, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    if (
      !timingSafeEqual(
        hash(req.headers.authorization ?? ""),
        hash("Bearer " + this.#secret),
      )
    )
      return send(401, { message: "Authentication required" });
    const url = new URL(req.url!, "http://127.0.0.1");
    const path = url.pathname
      .slice("/api/v2".length)
      .replace(/^\/tailnet\/mesh\.test\//, "/tailnet/-/");
    const method = req.method;
    const missing = () => send(404, { message: "Resource unavailable" });
    if (method === "GET" && path === "/tailnet/-/devices") {
      let devices = this.#registry.devices();
      for (const [key, value] of url.searchParams) {
        if (key === "fields") continue;
        devices = devices.filter((device) => {
          if (!Object.hasOwn(device, key)) return false;
          const field = device[key as keyof Device];
          return Array.isArray(field)
            ? field.includes(value)
            : String(field) === value;
        });
      }
      return send(200, { devices });
    }
    const device = /^\/device\/([^/]+)$/.exec(path);
    if (device) {
      const match = this.#registry.device(device[1]!);
      if (!match) return missing();
      if (method === "GET") return send(200, match);
      if (method === "DELETE" && this.#registry.remove(match.nodeId!))
        return send(200);
    }
    this.expire();
    if (path === "/tailnet/-/keys") {
      if (method === "GET")
        return send(200, {
          keys: [...this.#keys.values()].map((k) => k.metadata),
        });
      if (method === "POST") {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          if ((size += chunk.length) > 16384)
            return send(413, { message: "Expected up to 16 KiB" });
          chunks.push(chunk);
        }
        const data = JSON.parse(
          Buffer.concat(chunks).toString(),
        ) as Inputs["createKey"]["body"];
        const create = data?.capabilities?.devices?.create;
        const ttl = data?.expirySeconds ?? 60;
        if (
          !data?.capabilities?.devices ||
          (data.keyType && data.keyType !== "auth") ||
          create?.reusable ||
          create?.ephemeral === false ||
          create?.preauthorized === false ||
          create?.tags?.length ||
          create?.nodeAttributes ||
          !Number.isSafeInteger(ttl) ||
          ttl <= 0 ||
          ttl > 90 * 86400 ||
          (data.description !== undefined &&
            typeof data.description !== "string")
        )
          return send(400, {
            message: "Expected an ephemeral single-use auth key",
          });
        return send(200, this.issue(ttl * 1000, undefined, data.description));
      }
    }
    const key = /^\/tailnet\/-\/keys\/([^/]+)$/.exec(path);
    if (key) {
      const entry = [...this.#keys].find(([, v]) => v.metadata.id === key[1]);
      if (!entry) return missing();
      if (method === "GET") return send(200, entry[1].metadata);
      if (method === "DELETE") {
        this.#keys.delete(entry[0]);
        return send(200);
      }
    }
    return missing();
  }
}
