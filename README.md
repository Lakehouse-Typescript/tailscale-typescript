# Tailscale TypeScript

Manage a hosted tailnet, talk to a local Tailscale daemon or connect two peers on one Linux machine. For a local network, TypeScript handles coordination and relaying. The official `tailscaled` daemon handles WireGuard and peer discovery.

Node.js 22.15+ · [`tailscale-typescript` on npm](https://www.npmjs.com/package/tailscale-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/tailscale-typescript/blob/main/FEATURES.md) · [Mesh and API examples](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

<a id="run-the-demo"></a>

## Quick start

To connect two local peers, use a trusted checkout on Linux with OpenSSL 3 and the [Tailscale daemon](https://pkgs.tailscale.com/stable/). Put `tailscaled` on `PATH` or set `TAILSCALED` to its absolute path.

```sh
"${TAILSCALED:-tailscaled}" --version
npm ci
npm run demo
```

Alice can reach Bob on port 8443 at `bob.mesh.test`. When the message arrives, Bob’s side reports `"received": "hello from alice"`.

Both daemons run under your user account and shut down when the demo finishes.

## Use the hosted API

To manage a hosted tailnet, install the client directly in your Node.js project.

```sh
npm install tailscale-typescript
```

The [management client](docs/api.md) uses Fetch and runs independently of the local mesh. The [device lookup](docs/usage.md#use-the-hosted-api) filters devices by tag using a scoped token from a trusted server environment.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `tailscale`.

Run `node dist/cli.js operations listTailnetDevices` to look up the hosted API operation. Use `status` for the local daemon’s view of its peers.

[Start a mesh](docs/usage.md#start-a-mesh-in-your-application) · [Local networking](docs/local.md) · [Command line](docs/usage.md#command-line) · [Benchmarks](docs/usage.md#measure-performance)

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `tailscale` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/tailscale" --version
```
