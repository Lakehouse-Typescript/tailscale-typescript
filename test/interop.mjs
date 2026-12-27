import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { startControlServer } from "../dist/control/index.js";
import { LocalClient, startNode } from "../dist/local/index.js";

const binary = process.env.TAILSCALED ?? "tailscaled";
async function eventually(fn) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await delay(40);
  }
  assert.fail("Condition timed out");
}
async function echo(client, host, port, bytes) {
  const signal = AbortSignal.timeout(6000);
  const socket = await client.dial(host, port, signal);
  try {
    const data = randomBytes(bytes);
    socket.write(data);
    const chunks = [];
    let size = 0;
    const timeout = () => socket.destroy(signal.reason);
    signal.addEventListener("abort", timeout, { once: true });
    try {
      for await (const chunk of socket) {
        size += chunk.length;
        chunks.push(chunk);
        if (size >= bytes) break;
      }
      assert.deepEqual(Buffer.concat(chunks), data);
    } finally {
      signal.removeEventListener("abort", timeout);
    }
  } finally {
    socket.destroy();
  }
}
test(
  "official userspace nodes exchange TCP data, apply grants, and retire peers",
  { timeout: 35000 },
  async (t) => {
    const errors = [];
    const mesh = await startControlServer({
      onError: (e) => errors.push(e.message),
      grants: [{ from: "alice", to: "bob", ports: [8443] }],
    });
    t.after(() => mesh.close());
    const tcp = createServer((s) => {
      s.on("error", () => s.destroy());
      s.pipe(s);
    });
    tcp.listen(0, "127.0.0.1");
    await once(tcp, "listening");
    t.after(() => tcp.close());
    const [a, b, c] = await Promise.all(
      ["alice", "bob", "carol"].map((name) => mesh.addNode(name, { binary })),
    );
    const alice = a.client,
      bob = b.client,
      carol = c.client;
    await eventually(() => mesh.relayStats().connections === 3);
    assert.equal(mesh.devices().length, 3);
    assert.equal(new Set(mesh.devices().flatMap((n) => n.addresses)).size, 6);
    const peer = await alice.waitForPeer("bob.mesh.test");
    await carol.waitForPeer("bob");
    assert.equal(peer.TailscaleIPs[0], b.addresses[0]);
    assert.equal(
      (await bob.whoIs(a.addresses[0])).Node.Name,
      "alice.mesh.test.",
    );
    const watch = alice.watch({ signal: AbortSignal.timeout(3000) });
    try {
      assert.ok((await watch.next()).value.SessionID);
    } finally {
      await watch.return();
    }
    const initial = await bob.getServeConfig();
    const config = {
      TCP: { 8443: { TCPForward: "127.0.0.1:" + tcp.address().port } },
    };
    await bob.setServeConfig(config, initial.etag);
    const updated = await bob.getServeConfig();
    assert.deepEqual(updated.config, config);
    assert.ok(updated.etag);
    await assert.rejects(
      bob.setServeConfig(null, "stale"),
      (e) => e.status === 412,
    );
    await echo(alice, "bob.mesh.test", 8443, 256 * 1024);
    await echo(alice, b.addresses[1], 8443, 512);
    const ping = await alice.ping(b.addresses[0]);
    assert.equal(ping.Err, "");
    assert.ok(ping.Endpoint || ping.DERPRegionID);
    assert.ok(mesh.relayStats().packets > 0);
    await assert.rejects(
      carol.dial("bob.mesh.test", 8443, AbortSignal.timeout(800)),
      (e) => e.name === "TimeoutError" || e.status === 502,
    );
    mesh.setGrants([{ from: "carol", to: "bob", ports: [8443] }]);
    await delay(200);
    await echo(carol, "bob.mesh.test", 8443, 1024);
    mesh.setGrants([]);
    await delay(200);
    await assert.rejects(
      alice.dial("bob.mesh.test", 8443, AbortSignal.timeout(800)),
      (e) => e.name === "TimeoutError" || e.status === 502,
    );
    const management = mesh.managementClient();
    const listed = await management.listTailnetDevices({
      filters: { hostname: "bob", connectedToControl: true },
    });
    assert.equal(listed.devices.length, 1);
    assert.equal(listed.devices[0].nodeId, peer.ID);
    assert.equal(
      (await management.getDevice({ deviceId: peer.ID })).hostname,
      "bob",
    );
    await management.deleteDevice({ deviceId: peer.ID });
    await assert.rejects(
      management.getDevice({ deviceId: peer.ID }),
      (e) => e.status === 404,
    );
    await eventually(() => mesh.relayStats().connections === 2);
    await eventually(
      async () =>
        !Object.values((await alice.status()).Peer ?? {}).some(
          (p) => p.ID === peer.ID,
        ),
    );
    await c.close();
    await eventually(
      async () => Object.keys((await alice.status()).Peer ?? {}).length === 0,
    );
    await Promise.all([mesh.close(), mesh.close()]);
    for (const n of [a, b, c])
      assert.equal(existsSync(n.client.socketPath), false);
    assert.deepEqual(
      errors.filter(
        (e) => !e.includes("ECONNRESET") && e !== "Unregistered relay client",
      ),
      [],
    );
  },
);
test(
  "revoked, expired and name-bound keys gate enrollment",
  { timeout: 15000 },
  async (t) => {
    const mesh = await startControlServer();
    t.after(() => mesh.close());
    const revoked = mesh.issueKey();
    assert.ok(mesh.revokeKey(revoked));
    const expired = mesh.issueKey(1);
    const bound = mesh.issueKey(60000, "right");
    await delay(10);
    for (const authKey of [revoked, expired, bound]) {
      await assert.rejects(
        startNode({
          binary,
          authKey,
          controlURL: mesh.url,
          hostname: "wrong",
          timeoutMs: 6000,
        }),
        /Invalid or expired enrollment key/,
      );
      assert.deepEqual(mesh.devices(), []);
    }
    const node = await startNode({
      binary,
      authKey: bound,
      controlURL: mesh.url,
      hostname: "right",
    });
    t.after(() => node.close());
    assert.equal(mesh.revokeKey(bound), false);
    await assert.rejects(
      startNode({
        binary,
        authKey: bound,
        controlURL: mesh.url,
        hostname: "other",
        timeoutMs: 6000,
      }),
      /Invalid or expired enrollment key/,
    );
    assert.equal(mesh.devices().length, 1);
    await node.close();
    const admin = mesh.managementClient();
    const issued = await admin.createKey({
      body: { capabilities: { devices: {} } },
    });
    const byApi = await startNode({
      binary,
      authKey: issued.key,
      controlURL: mesh.url,
      hostname: "via-api",
    });
    try {
      assert.equal((await admin.listTailnetKeys({ all: true })).keys.length, 0);
      assert.equal(
        (await admin.listTailnetDevices({ filters: { hostname: "via-api" } }))
          .devices.length,
        1,
      );
    } finally {
      await byApi.close();
    }
  },
);
test(
  "aborting a registered join releases the hostname for an immediate retry",
  { timeout: 15000 },
  async (t) => {
    const mesh = await startControlServer();
    t.after(() => mesh.close());
    const controller = new AbortController();
    const reason = new Error("cancel startup");
    // Cancel during the final readiness check, after the server accepted the key.
    const status = LocalClient.prototype.status;
    const check = t.mock.method(
      LocalClient.prototype,
      "status",
      function (options) {
        assert.equal(mesh.devices()[0]?.name, "worker");
        controller.abort(reason);
        return status.call(this, options);
      },
    );
    await assert.rejects(
      mesh.addNode("worker", { binary, signal: controller.signal }),
      (error) => error === reason,
    );
    check.mock.restore();
    assert.deepEqual(mesh.devices(), []);
    assert.deepEqual(
      (await mesh.managementClient().listTailnetKeys({ all: true })).keys,
      [],
    );
    const node = await mesh.addNode("worker", { binary });
    assert.deepEqual(mesh.devices()[0]?.addresses, node.addresses);
  },
);
test("installed-style CLI demo", { timeout: 20000 }, async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["dist/cli.js", "demo", "--binary", binary],
    { timeout: 16000 },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.received, "hello from alice");
  assert.equal(report.devices.length, 2);
});

test(
  "a running peer receives joins, removals and replacement identities",
  { timeout: 20000 },
  async (t) => {
    const mesh = await startControlServer({
      grants: [{ from: "app", to: "db", ports: [8443] }],
    });
    t.after(() => mesh.close());
    const app = await mesh.addNode("app", { binary });
    const db = await mesh.addNode("db", { binary });
    const first = await app.client.waitForPeer("db");
    const api = mesh.managementClient();
    const { id } = await api.getDevice({ deviceId: first.ID });
    assert.equal((await api.getDevice({ deviceId: id })).nodeId, first.ID);
    await db.close();
    await eventually(
      async () =>
        Object.keys((await app.client.status()).Peer ?? {}).length === 0,
    );
    await assert.rejects(
      api.getDevice({ deviceId: id }),
      (e) => e.status === 404,
    );
    const replacement = await mesh.addNode("db", { binary });
    const next = await app.client.waitForPeer("db");
    assert.notEqual(next.ID, first.ID);
    assert.deepEqual(next.TailscaleIPs, replacement.addresses);
    assert.equal((await replacement.client.waitForPeer("app")).HostName, "app");
    const tp = createServer((s) => {
      s.on("error", () => s.destroy());
      s.pipe(s);
    });
    tp.listen(0, "127.0.0.1");
    await once(tp, "listening");
    t.after(() => tp.close());
    await replacement.client.setServeConfig({
      TCP: { 8443: { TCPForward: "127.0.0.1:" + tp.address().port } },
    });
    await echo(app.client, "db.mesh.test", 8443, 4096);
  },
);
