import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Pass another compiled dist directory to compare against the same workloads.
const dist = resolve(process.argv[2] ?? "dist");
const { TailscaleClient } = await import(
  pathToFileURL(resolve(dist, "index.js"))
);
const { startControlServer } = await import(
  pathToFileURL(resolve(dist, "control/index.js"))
);
const binary = process.env.TAILSCALED ?? "tailscaled";
const count = Number(process.env.MESH_SIZE ?? 8);
assert(Number.isSafeInteger(count) && count >= 2);
const median = (samples) =>
  samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const now = () => performance.now();

async function latency(fn, iterations) {
  for (let i = 0; i < Math.min(iterations, 100); i++) await fn();
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = now();
    await fn();
    times.push((now() - start) * 1000);
  }
  return median(times);
}

const report = { nodes: count };
const sdk = new TailscaleClient({
  token: "benchmark",
  fetch: async () => Response.json({ id: "n1", hostname: "test" }),
});
report.sdkMockUs = await latency(() => sdk.getDevice({ deviceId: "n1" }), 5000);
const cli = resolve(dist, "cli.js");
report.cliHelpMs =
  (await latency(() => execFileSync(process.execPath, [cli, "--help"]), 5)) /
  1000;
const names = Array.from({ length: count }, (_, i) => "node" + i);
const mesh = await startControlServer();
try {
  const start = now();
  const nodes = await Promise.all(
    names.map((name) => mesh.addNode(name, { binary })),
  );
  const local = nodes[0].client;
  await Promise.all(names.slice(1).map((name) => local.waitForPeer(name)));
  report.readyMs = now() - start;
  assert.equal(mesh.devices().filter((n) => n.online).length, count);
  report.daemonStatusUs = await latency(
    () => local.status({ peers: false }),
    250,
  );
  const api = mesh.managementClient();
  const deviceId = mesh.devices()[0].id;
  report.localGetDeviceUs = await latency(
    () => api.getDevice({ deviceId }),
    200,
  );
  const grants = names.map((from, i) => ({
    from,
    to: names[(i + 1) % count],
    ports: [80, 443],
  }));
  const samples = [];
  for (let i = 0; i < 60; i++) {
    grants[0].ports[0] = 5000 + i;
    const start = now();
    mesh.setGrants(grants);
    if (i >= 10) samples.push((now() - start) * 1000);
    // Let the HTTP/2 streams flush between changes.
    await delay(6);
  }
  report.grantDispatchUs = median(samples);
  assert.equal(Object.keys((await local.status()).Peer).length, count - 1);
} finally {
  await mesh.close();
}
console.log(JSON.stringify(report));
