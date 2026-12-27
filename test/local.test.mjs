import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LocalClient, LocalError, startNode } from "../dist/local/index.js";
import { startControlServer } from "../dist/control/index.js";

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), "local-client-"));
  const socketPath = join(dir, "api.sock");
  const server = createServer(handler);
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { client: new LocalClient({ socketPath }), server };
}
test("Unix requests carry the local host and mask only supplied preference fields", async (t) => {
  const { client } = await fixture(t, async (req, res) => {
    assert.equal(req.headers.host, "local-tailscaled.sock");
    assert.equal(req.method, "PATCH");
    assert.equal(req.url, "/localapi/v0/prefs");
    let data = "";
    for await (const chunk of req) data += chunk;
    assert.deepEqual(JSON.parse(data), {
      WantRunning: false,
      WantRunningSet: true,
      AdvertiseTags: [],
      AdvertiseTagsSet: true,
    });
    res.end('{"WantRunning":false}');
  });
  assert.equal(
    (
      await client.editPrefs({
        WantRunning: false,
        AdvertiseTags: [],
        Hostname: undefined,
      })
    ).WantRunning,
    false,
  );
});
test("watch handles fragmented UTF-8 and releases the socket on break", async (t) => {
  let done;
  const closed = new Promise((resolve) => {
    done = resolve;
  });
  const { client } = await fixture(t, (req, res) => {
    req.once("close", done);
    const bytes = Buffer.from('{"SessionID":"ä"}\n{"State":6}\n');
    res.write(bytes.subarray(0, 15));
    setImmediate(() => res.write(bytes.subarray(15)));
  });
  const events = [];
  for await (const event of client.watch({
    signal: AbortSignal.timeout(1500),
  })) {
    events.push(event);
    if (events.length === 2) break;
  }
  assert.deepEqual(events, [{ SessionID: "ä" }, { State: 6 }]);
  await closed;
});
test("watch stops delivering buffered events on abort", async (t) => {
  const { client } = await fixture(t, (_, res) => {
    res.end('{"State":1}\n{"State":2}\n');
  });
  const controller = new AbortController();
  const events = client.watch({ signal: controller.signal });
  assert.deepEqual((await events.next()).value, { State: 1 });
  controller.abort();
  await assert.rejects(events.next(), { name: "AbortError" });
});
test("watch preserves split records, blank lines and a final line without LF", async (t) => {
  const { client } = await fixture(t, (_, res) => {
    res.write('  \r\n{"State":1}\r\n{"SessionID":"');
    res.write("雪".repeat(65536));
    res.end('"}\n\n{"State":6}');
  });
  assert.deepEqual(await Array.fromAsync(client.watch()), [
    { State: 1 },
    { SessionID: "雪".repeat(65536) },
    { State: 6 },
  ]);
});
test("dial retains bytes that arrived with the HTTP upgrade", async (t) => {
  const { client, server } = await fixture(t);
  server.on("upgrade", (req, socket) => {
    assert.equal(req.headers["dial-host"], "a.mesh.test");
    assert.equal(req.headers["dial-port"], "443");
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ts-dial\r\n\r\nfirst bytes",
    );
  });
  const stream = await client.dial("a.mesh.test", 443);
  let text = "";
  for await (const chunk of stream) text += chunk;
  assert.equal(text, "first bytes");
  assert.throws(() => client.dial("a", 0), RangeError);
});
test("local errors include status and a declined dial stays local", async (t) => {
  const { client } = await fixture(t, (req, res) => {
    if (req.url.endsWith("/dial"))
      res.writeHead(200, { "Dial-Self": "true", "Dial-Addr": "127.0.0.1:80" });
    else res.writeHead(403);
    res.end("denied");
  });
  await assert.rejects(
    client.status(),
    (e) => e instanceof LocalError && e.status === 403,
  );
  await assert.rejects(
    client.dial("example.com", 80),
    (e) => e instanceof LocalError && e.status === 200,
  );
});
test("management HTTP requires authentication and returns each enrollment secret once", async (t) => {
  const control = await startControlServer();
  t.after(() => control.close());
  const api = control.managementClient();
  assert.equal(
    (await fetch(control.url + "/api/v2/tailnet/-/devices")).status,
    401,
  );
  assert.deepEqual(await api.listTailnetDevices(), { devices: [] });
  const enrollment = await api.createKey({
    body: { capabilities: { devices: {} }, description: "test" },
  });
  assert.ok(enrollment.key.startsWith("tskey-auth-"));
  const metadata = await api.getKey({ keyId: enrollment.id });
  assert.equal(metadata.key, undefined);
  assert.equal(metadata.description, "test");
  assert.deepEqual((await api.listTailnetKeys({ all: false })).keys, [
    metadata,
  ]);
  await api.deleteKey({ keyId: enrollment.id });
  assert.equal(control.revokeKey(enrollment.key), false);
  await assert.rejects(
    api.getKey({ keyId: enrollment.id }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    api.createKey({
      body: { capabilities: { devices: { create: { reusable: true } } } },
    }),
    (e) => e.status === 400,
  );
  assert.throws(() => control.issueKey(0), RangeError);
  assert.throws(
    () => control.setGrants([{ from: "a", to: "b", ports: [65536] }]),
    TypeError,
  );
  await control.close();
  assert.throws(() => control.issueKey(), /closed/);
});
test("startup rejects missing executables and responds to cancellation", async (t) => {
  const control = await startControlServer();
  t.after(() => control.close());
  await assert.rejects(
    control.addNode("test", { binary: "/missing/tailscaled" }),
    (e) => e.code === "ENOENT" && e.path === "/missing/tailscaled",
  );
  await assert.rejects(
    control.addNode("test", { signal: AbortSignal.abort() }),
    (e) => e.name === "AbortError",
  );
  await assert.rejects(
    startNode({
      hostname: "test",
      authKey: "dummy",
      controlURL: "http://example.org",
    }),
    /HTTPS/,
  );
  assert.deepEqual(control.devices(), []);
});
test("CLI prints available operations and reads daemon IPs over the selected socket", async (t) => {
  const { client } = await fixture(t, (req, res) => {
    assert.equal(req.url, "/localapi/v0/status?peers=false");
    res.end('{"TailscaleIPs":["100.64.0.1","fd7a:115c:a1e0::1"]}');
  });
  const run = (...args) =>
    promisify(execFile)(process.execPath, ["dist/cli.js", ...args]);
  assert.equal(
    (await run("ip", "--socket", client.socketPath)).stdout,
    "100.64.0.1\nfd7a:115c:a1e0::1\n",
  );
  assert.equal(JSON.parse((await run("operations")).stdout).length, 93);
  await assert.rejects(
    run("unknown"),
    (e) => e.code === 1 && e.stderr.includes("--help"),
  );
});

test("status reads reuse a socket and recover once from an idle reset", async (t) => {
  const sockets = [];
  const { client } = await fixture(t, (req, res) => {
    sockets.push(req.socket);
    if (sockets.length === 2) {
      req.socket.destroy();
      return;
    }
    res.end('{"Version":"test"}');
  });
  await client.status();
  assert.equal((await client.status()).Version, "test");
  assert.equal(sockets.length, 3);
  assert.equal(sockets[0], sockets[1]);
  assert.notEqual(sockets[1], sockets[2]);
});
test("writes use a fresh connection and never retry after reset", async (t) => {
  const sockets = [];
  const { client } = await fixture(t, (req, res) => {
    sockets.push(req.socket);
    if (req.method === "PATCH") {
      req.socket.destroy();
      return;
    }
    res.end("{}");
  });
  await client.status();
  await assert.rejects(client.down(), (e) => e.code === "ECONNRESET");
  assert.equal(sockets.length, 2);
  assert.notEqual(sockets[0], sockets[1]);
});
