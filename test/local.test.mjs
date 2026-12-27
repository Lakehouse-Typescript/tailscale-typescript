import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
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
test("local deadlines cover headers, partial bodies, errors and peer discovery", async (t) => {
  let phase = "headers";
  const { client } = await fixture(t, (_, res) => {
    if (phase === "headers") return;
    if (phase === "peers") return res.end('{"Peer":{}}');
    if (phase === "error") res.writeHead(503);
    res.write("partial");
  });
  const local = new LocalClient({
    socketPath: client.socketPath,
    timeoutMs: 40,
  });
  const timedOut = { name: "TimeoutError" };
  await assert.rejects(local.status(), timedOut);
  await assert.rejects(local.watch().next(), timedOut);
  phase = "body";
  await assert.rejects(local.metrics(), timedOut);
  phase = "error";
  await assert.rejects(local.down(), timedOut);
  phase = "peers";
  await assert.rejects(local.waitForPeer("missing"), timedOut);
  assert.deepEqual(await client.status(), { Peer: {} });
});
test("open watches outlive setup and preserve the reason for cancellation", async (t) => {
  let response;
  const { client } = await fixture(t, (_, res) => {
    response = res;
    res.write('{"State":1}\n');
  });
  const local = new LocalClient({
    socketPath: client.socketPath,
    timeoutMs: 150,
  });
  const controller = new AbortController();
  const events = local.watch({ signal: controller.signal });
  assert.deepEqual((await events.next()).value, { State: 1 });
  await delay(175);
  response.write('{"State":6}\n');
  assert.deepEqual((await events.next()).value, { State: 6 });
  const next = events.next();
  const reason = new Error("stop watch");
  controller.abort(reason);
  await assert.rejects(next, (e) => e === reason);
});
test("local requests preserve explicit abort reasons and reject invalid settings", async (t) => {
  const { client, server } = await fixture(t, (_, res) => res.write("{"));
  const controller = new AbortController();
  const received = once(server, "request");
  const read = client.status({ signal: controller.signal });
  await received;
  const reason = new Error("done");
  controller.abort(reason);
  await assert.rejects(read, (e) => e === reason);
  await assert.rejects(client.down(controller.signal), (e) => e === reason);
  await assert.rejects(client.watch({ mask: -1 }).next(), RangeError);
  assert.throws(() => new LocalClient({ socketPath: "" }), TypeError);
  assert.throws(
    () => new LocalClient({ socketPath: "/tmp/invalid\0path" }),
    TypeError,
  );
  assert.equal(
    new LocalClient({ socketPath: "\0abstract" }).socketPath,
    "\0abstract",
  );
  for (const timeoutMs of [0, 2 ** 31, 1.5]) {
    assert.throws(() => new LocalClient({ timeoutMs }), RangeError);
    await assert.rejects(
      startNode({
        hostname: "test",
        authKey: "test",
        controlURL: "http://127.0.0.1",
        timeoutMs,
      }),
      RangeError,
    );
  }
});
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
test("a complete error preview releases a response that stays open", async (t) => {
  const { client } = await fixture(t, (_, res) => {
    res.writeHead(503);
    res.write("雪".repeat(2048));
  });
  const local = new LocalClient({ socketPath: client.socketPath, timeoutMs: 1000 });
  await assert.rejects(local.status(), (e) =>
    e instanceof LocalError && e.status === 503 && e.message.endsWith("雪".repeat(1024)),
  );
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
  for (const invalid of [
    null,
    {},
    [null],
    [{ from: null, to: 1, ports: [80] }],
    [{ from: "a", to: "b", ports: Array(1) }],
  ])
    assert.throws(() => control.setGrants(invalid), TypeError);
  await assert.rejects(control.addNode(undefined), TypeError);
  assert.throws(() => control.issueKey(1000, null), TypeError);
  await control.close();
  assert.throws(() => control.issueKey(), /closed/);
  assert.throws(() => control.setGrants([]), /closed/);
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

test(
  "CLI watch closes cleanly when its output pipe closes",
  { timeout: 5000 },
  async (t) => {
    let response;
    const { client } = await fixture(t, (_, res) => {
      response = res;
      res.write('{"State":1}\n');
    });
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "watch", "--socket", client.socketPath],
      { timeout: 3500 },
    );
    t.after(() => child.kill());
    let errors = "";
    child.stderr.on("data", (data) => {
      errors += data;
    });
    const exited = once(child, "close");
    const [event] = await once(child.stdout, "data");
    assert.deepEqual(JSON.parse(event), { State: 1 });
    const closed = once(child.stdout, "close");
    child.stdout.destroy();
    await closed;
    response.write('{"State":6}\n');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(errors, "");
  },
);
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
