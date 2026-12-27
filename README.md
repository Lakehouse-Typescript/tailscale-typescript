# Tailscale TypeScript — Tailnet automation and local networks

Automate a Tailscale network, connect to a local daemon, or run a private development mesh from TypeScript. Start a test network on your laptop or use the typed client to manage a hosted tailnet.

[Quick start](#run-the-demo) · [Local mesh](#start-a-mesh-in-your-application) · [Hosted API](#use-the-hosted-api) · [Benchmarks](#measure-performance) · [Features](https://github.com/Lakehouse-Typescript/tailscale-typescript/blob/main/FEATURES.md) · [Local network](docs/local.md) · [API](docs/api.md) · [CLI](#command-line)

| Entry point | What it does |
| --- | --- |
| `tailscale-typescript` | Typed fetch client with request validation for all 93 operations in the bundled [Tailscale API](https://tailscale.com/api) snapshot |
| `tailscale-typescript/local` | Unix-socket client, event stream, TCP dialer and userspace daemon manager |
| `tailscale-typescript/control` | In-memory, single-host coordination server with MagicDNS, port grants, a DERP relay and STUN |
| `tailscale` | Command line for local networks, daemon status and management API calls |

The implementation uses TypeScript for coordination and relaying. The official `tailscaled` process provides WireGuard, peer discovery, and the userspace network stack. Use the experimental local server for development with trusted processes on one machine.

## Run the demo

Use Linux, Node.js 22.15 or later, OpenSSL 3 and a
[Tailscale daemon binary](https://pkgs.tailscale.com/stable/).
Set `TAILSCALED` to its absolute path or put `tailscaled` on `PATH`.
In the checkout, check the daemon version before launching the two nodes.

```sh
"${TAILSCALED:-tailscaled}" --version
npm ci
npm run demo
```

The demo enrolls Alice and Bob, permits Alice to reach Bob on port 8443, and sends a message to `bob.mesh.test`. Look for `"received": "hello from alice"`. It closes both daemons and their temporary state directories on completion. This workflow uses ephemeral identities and works as a regular user.

## Start a mesh in your application

After building with `npm run build`, save the example as `mesh.mjs` in the
checkout and run `node mesh.mjs`. Keep the same `TAILSCALED` setting as in
the demo. The first line shows the database node’s DNS name and addresses.
The management API filters the device list to that node.

```js
import { startControlServer } from "tailscale-typescript/control";

const mesh = await startControlServer({
  grants: [{ from: "app", to: "db", ports: [5432] }],
});
try {
  const [app, db] = await Promise.all(
    ["app", "db"].map(name => mesh.addNode(name, { binary: process.env.TAILSCALED })),
  );
  const peer = await app.client.waitForPeer("db", AbortSignal.timeout(15_000));
  console.log(peer.DNSName, db.addresses);
  const api = mesh.managementClient();
  console.log(await api.listTailnetDevices({ filters: { hostname: "db" } }));
} finally {
  await mesh.close();
}
```

`waitForPeer` waits up to 15 seconds for the database node to appear
online. Check the application on port 5432 separately once the peer is
visible. The `finally` block closes the mesh if the wait times out.

See [Local networking](docs/local.md) for TCP services, enrollment, grants, and lifecycle details.

## Use the hosted API

Install the package in a Node.js 22.15 or later project.

```sh
npm install tailscale-typescript
```

The SDK uses standard fetch and runs independently of the local networking components. Supply a scoped API token or [OAuth client credentials](https://tailscale.com/docs/features/oauth-clients) from a trusted server environment.

```ts
import { TailscaleClient } from "tailscale-typescript";

const client = new TailscaleClient({ token: process.env.TS_API_TOKEN! });
const { devices = [] } = await client.listTailnetDevices({
  fields: "all",
  filters: { tags: ["tag:prod", "tag:web"] },
});
for (const device of devices) console.log(device.name, device.addresses);
```

See [Management API](docs/api.md) for cancellation, policy edits, pagination and schema updates.

## Command line

The installed command is `tailscale`. Its aliases are `tailscale-ts` and `tailscale-typescript`. Use `tailscale-ts` alongside the official CLI.

After a local package install, use `npm exec` to run the project's CLI. Check an API request offline with `--dry-run`. The preview shows the method and route template. It works before you set up credentials.

```sh
npm exec --offline -- tailscale-ts operations setDeviceName
printf '%s' '{"deviceId":"n1","body":{"name":"web"}}' |
  npm exec --offline -- tailscale-ts api setDeviceName --input - --dry-run
```

From a built checkout, run the CLI directly.

```sh
node dist/cli.js operations
node dist/cli.js operations getDevice
node dist/cli.js api listTailnetDevices --dry-run
node dist/cli.js api listTailnetDevices
node dist/cli.js mesh app db
```

`mesh` prints each node's socket and addresses. In another terminal run `node dist/cli.js status --socket PATH` with one of the printed paths. Use Ctrl+C to shut down the mesh.

## Handle errors

Import `TailscaleError` and `isTailscaleError` from `tailscale-typescript` or
`tailscale-typescript/errors`. Use `isTailscaleError(error, 429)` to narrow a
caught value and its `status` in TypeScript. The guard checks the error class
and the exact status.

## Development

| Command | Checks |
| --- | --- |
| `npm run check` | Type contracts, build, SDK routing, request validation, CLI previews, OAuth, local HTTP and Unix socket tests |
| `npm run test:interop` | Three live daemons, dual-stack TCP, live grant updates, key lifecycle and CLI demo |
| `npm run bench` | Local SDK, CLI, daemon, mesh startup and grant timing |
| `npm run format:check` | TypeScript, scripts and test formatting |
| `npm run generate` | Rebuild the SDK contract from the checked-in snapshot |
| `npm pack` | Build a distributable npm archive |

The interoperability suite runs locally with one daemon binary per run. Tested combinations include Node.js 22.15.0 with Tailscale 1.90.9 and 1.106.6, and Node.js 24.16.0 with Tailscale 1.106.6 on Linux x86-64.

### Check a policy edit

Read the policy and carry its ETag into the update. The client fixtures
verify the supplied ETag and preserved comments, then exercise concurrent
token refresh over local HTTP.

```sh
npm run build
node --test test/client.test.mjs
```

## Measure performance

Run `npm run bench` with the demo prerequisites. It starts eight ephemeral nodes and prints JSON. Use `MESH_SIZE=16 npm run bench` to measure a larger mesh. To compare builds, run `npm run bench -- /path/to/other/dist` with the same Node.js version, daemon binary and node count. Alternate builds and compare the median of several runs.

`readyMs` covers concurrent enrollment until the first node sees all its peers. `cliHelpMs` includes starting a fresh process. The fields ending in `Us` are median microseconds per operation. `sdkMockUs` uses an in-memory fetch response. `daemonStatusUs` reads a live daemon over its Unix socket and `localGetDeviceUs` calls the local HTTP API. `grantDispatchUs` times the synchronous work of preparing and queueing a changed policy. Peers apply those updates asynchronously.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
