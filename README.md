# Tailscale TypeScript — Tailnet API client and local mesh networks

Manage a hosted tailnet with a typed API client, talk to a local Tailscale daemon or build a development mesh on one Linux machine. TypeScript handles coordination and relaying. The official `tailscaled` process provides WireGuard and peer discovery.

Node.js 22.15+ · [`tailscale-typescript` on npm](https://www.npmjs.com/package/tailscale-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/tailscale-typescript/blob/main/FEATURES.md) · [Mesh and API examples](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

<a id="run-the-demo"></a>

## Quick start

Use a trusted Linux checkout with OpenSSL 3 and the [Tailscale daemon](https://pkgs.tailscale.com/stable/). Put `tailscaled` on `PATH` or set `TAILSCALED` to its absolute path.

```sh
"${TAILSCALED:-tailscaled}" --version
npm ci
npm run demo
```

The demo enrolls Alice and Bob, grants Alice access to port 8443 and sends a message to `bob.mesh.test`. Look for `"received": "hello from alice"`. The demo runs as a regular user and closes both temporary daemons on completion.

## Use the hosted API

Install the client in your Node.js project.

```sh
npm install tailscale-typescript
```

The [management client](docs/api.md) uses Fetch and runs independently of the local mesh. The [device lookup](docs/usage.md#use-the-hosted-api) filters devices by tag using a scoped token from a trusted server environment.

[Start a mesh](docs/usage.md#start-a-mesh-in-your-application) · [Local networking](docs/local.md) · [Command line](docs/usage.md#command-line) · [Benchmarks](docs/usage.md#measure-performance)
