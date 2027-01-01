# Local networking

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

## Choose a connection

`new LocalClient()` uses `/var/run/tailscale/tailscaled.sock`. Pass `{ socketPath }` to select a specific daemon. The CLI accepts `TS_SOCKET` or `--socket`. The socket grants access to the daemon according to the operating system's permissions.

The default `timeoutMs` is 15 seconds. It covers the complete response for ordinary calls and connection setup for `dial` and `watch`. A timeout raises `TimeoutError`. Cancelling with an `AbortSignal` preserves the caller's reason. A watch stays open across quiet periods once the daemon sends successful headers.

```js
import { LocalClient } from "tailscale-typescript/local";

const local = new LocalClient({ socketPath: process.env.TS_SOCKET });
const { BackendState, TailscaleIPs } = await local.status({ peers: false });
console.log(BackendState, TailscaleIPs);
```

`prefs()` reads preferences. `editPrefs({ ShieldsUp: true })` sets the corresponding mask for each supplied field, including explicit false values. `up()` and `down()` toggle an existing login. `start({ prefs })` passes a complete replacement preference block to the daemon, so use `editPrefs` for incremental changes. `whoIs` takes an IP or socket address. `ping` takes an IP and a protocol such as `disco` or `TSMP`.

`watch({ signal })` yields daemon notifications until the caller breaks the loop or aborts. Aborting also stops delivery of buffered notifications. Each notification can contain up to 32 MiB of UTF-8 data, excluding the trailing newline. Larger notifications raise a `RangeError`.

## Publish a TCP service

Start a loopback service on port 3000, create a mesh with an `app` to `db` grant on port 5432 as in the README, and use this example inside its `try` block. Use a fresh daemon for the example, since Serve configuration applies to the entire node.

```js
const { config, etag } = await db.client.getServeConfig();
await db.client.setServeConfig({
  ...config,
  TCP: { ...config?.TCP, "5432": { TCPForward: "127.0.0.1:3000" } },
}, etag);

const stream = await app.client.dial("db.mesh.test", 5432, AbortSignal.timeout(5000));
try {
  stream.write("hello\n");
} finally {
  stream.end();
}
```

The daemon resolves MagicDNS names and opens the connection. A successful dial returns a Node.js duplex stream owned by the caller. The signal controls connection setup. The dialer requires a daemon-proxied connection, so destinations requiring a separate system dial produce a `LocalError`. The Serve ETag guards against overwriting another change.

## Network scope and access

The control listener, TLS relay and STUN responder bind to IPv4 loopback. The server generates an ephemeral control identity and pins a fresh relay certificate through the authenticated network map. Nodes receive IPv4 and IPv6 addresses and a name under `mesh.test`. A single local user owns the enrolled devices. Peers publish endpoint updates for host interfaces.

Use `startControlServer({ grants: [] })` to start with isolated nodes. Omit `grants` to allow communication among all enrolled nodes. Each grant selects source and destination hostnames and TCP/UDP destination ports. `mesh.setGrants(rules)` replaces the complete grant list and streams it to peers. Clients apply changes asynchronously. Grants follow names across re-enrollment. Use hostname-bound keys and trusted participants, especially when local services hold sensitive data.

`mesh.addNode(name)` starts an isolated userspace process with a private state directory and a single-use key bound to that name. It waits for the daemon's Running event. The default enrollment deadline is 20 seconds. Use `binary`, `timeoutMs`, `signal` and `onLog` as needed. If startup is cancelled after registration, the mesh removes that identity and releases the name for an immediate retry. Treat daemon logs as private operational data.

For a separately managed process, call `mesh.issueKey(60_000, "worker")` and pass the result to `startNode({ hostname: "worker", controlURL: mesh.url, authKey, binary })`. The first argument is a key lifetime in milliseconds. Call `mesh.revokeKey(key)` to retire an unused key. Close separately managed nodes explicitly. `mesh.close()` closes all nodes created with `addNode` and the control and relay listeners. Both server and managed nodes support async disposal.

Use `mesh.managementClient()` for local device and key workflows. The server implements `listTailnetDevices`, `getDevice`, `deleteDevice`, `listTailnetKeys`, `createKey`, `getKey` and `deleteKey`. It accepts `-` or `mesh.test` as the tailnet. Local API-created keys are preauthorized, single-use and ephemeral. The create response carries the secret once. Protect this client as an administrator capability.

The development server keeps its registry, access rules and identities in memory. Use the hosted service for persistent, multi-host deployments. Treat this protocol preview as development software pending independent security review.
