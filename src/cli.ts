#!/usr/bin/env node
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { once } from "node:events";
import type { Operation, Inputs } from "./index.js";

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName =
  invokedName === "tailscale-ts" || invokedName === "tailscale-typescript"
    ? invokedName
    : "tailscale";

const help = `Usage: ${cliName} <command> [options]

Local daemon                     --socket PATH or TS_SOCKET
  status | ip | watch | metrics
  whois ADDRESS | ping IP
  up | down                      Resume or pause an existing login

Local development mesh            --binary PATH or TAILSCALED
  demo                           Exchange a message across two isolated nodes
  mesh NAME [NAME ...]           Run nodes until interrupted, print socket paths

Management API                    TS_API_TOKEN or TS_CLIENT_ID and TS_CLIENT_SECRET
  operations [NAME]              List methods or describe parameters
  api NAME [--input FILE|-]      Pass a JSON parameter object, use - for stdin
                                 Set TS_TAILNET for the default tailnet

Options:
  -h, --help  Show this help
  --version   Print the version
`;
function print(value: unknown) {
  if (value !== undefined) console.log(JSON.stringify(value, null, 2));
}
function operation(operations: readonly Operation[], name?: string) {
  if (!operations.includes(name as Operation))
    throw new Error(`Choose a name from ${cliName} operations`);
  return name as Operation;
}
async function input(file?: string) {
  if (!file) return {};
  let text = "";
  if (file === "-") {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
  } else {
    const { readFile } = await import("node:fs/promises");
    text = await readFile(file, "utf8");
  }
  const params = JSON.parse(text);
  if (!params || Array.isArray(params) || typeof params !== "object")
    throw new TypeError("Expected a JSON object");
  return params as Inputs[Operation];
}
async function mesh(
  names: string[],
  demo: boolean,
  binary: string | undefined,
  signal: AbortSignal,
) {
  const { startControlServer } = await import("./control/index.js");
  const server = await startControlServer({
    grants: demo ? [{ from: "alice", to: "bob", ports: [8443] }] : undefined,
  });
  try {
    if (!names.length || new Set(names).size !== names.length)
      throw new Error("Supply unique hostnames");
    const nodes = await Promise.all(
      names.map((name) => server.addNode(name, { binary, signal })),
    );
    signal.throwIfAborted();
    if (!demo) {
      print(
        nodes.map((node, i) => ({
          hostname: names[i],
          addresses: node.addresses,
          socket: node.client.socketPath,
        })),
      );
      await Promise.race([
        once(signal, "abort"),
        ...nodes.map((n) =>
          n.exited.then(() => {
            throw new Error("Node exited");
          }),
        ),
      ]);
      return;
    }
    const alice = nodes[0]!.client,
      bob = nodes[1]!.client;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    await alice.waitForPeer("bob", timeout);
    const { createServer } = await import("node:net");
    const echo = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.pipe(socket);
    });
    echo.listen(0, "127.0.0.1");
    try {
      await once(echo, "listening", { signal: timeout });
      const addr = echo.address();
      if (!addr || typeof addr === "string")
        throw new Error("Expected a TCP port");
      await bob.setServeConfig(
        { TCP: { "8443": { TCPForward: "127.0.0.1:" + addr.port } } },
        undefined,
        timeout,
      );
      const socket = await alice.dial("bob.mesh.test", 8443, timeout);
      try {
        const message = "hello from alice";
        socket.write(message);
        let received = "";
        while (received.length < message.length)
          received += (
            await once(socket, "data", { signal: timeout })
          )[0].toString();
        if (received !== message) throw new Error("Echo mismatch");
        print({
          devices: server.devices(),
          relay: server.relayStats(),
          destination: "bob.mesh.test:8443",
          received,
        });
      } finally {
        socket.destroy();
      }
    } finally {
      echo.close();
    }
  } finally {
    await server.close();
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    const { version } = createRequire(import.meta.url)("../package.json") as {
      version: string;
    };
    console.log(version);
    return;
  }
  const {
    positionals: [command, ...args],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      socket: { type: "string" },
      input: { type: "string" },
      binary: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!command || command === "help" || values.help) {
    console.log(help);
    return;
  }
  const env = process.env;
  const stop = new AbortController();
  const { signal } = stop;
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const arg = args[0];
  if (
    command !== "mesh" &&
    args.length >
      (["ping", "whois", "api", "operations"].includes(command) ? 1 : 0)
  )
    throw new Error("Unexpected command arguments");
  try {
    switch (command) {
      case "operations":
      case "api": {
        const { operations, describe, TailscaleClient } =
          await import("./index.js");
        if (command === "operations")
          return print(arg ? describe(operation(operations, arg)) : operations);
        const id = operation(operations, arg);
        const auth = env.TS_API_TOKEN
          ? { token: env.TS_API_TOKEN }
          : env.TS_CLIENT_ID && env.TS_CLIENT_SECRET
            ? {
                oauth: {
                  clientId: env.TS_CLIENT_ID,
                  clientSecret: env.TS_CLIENT_SECRET,
                },
              }
            : undefined;
        if (!auth) throw new Error("Set TS_API_TOKEN or OAuth credentials");
        const client = new TailscaleClient({
          ...auth,
          tailnet: env.TS_TAILNET,
        });
        return print(
          await client.call(id, await input(values.input), { signal }),
        );
      }
      case "mesh":
      case "demo":
        return await mesh(
          command === "demo" ? ["alice", "bob"] : args,
          command === "demo",
          values.binary ?? env.TAILSCALED,
          signal,
        );
    }
    const { LocalClient } = await import("./local/client.js");
    const local = new LocalClient({
      socketPath: values.socket ?? env.TS_SOCKET,
    });
    switch (command) {
      case "status":
        return print(await local.status({ signal }));
      case "ip":
        for (const ip of (await local.status({ peers: false, signal }))
          .TailscaleIPs ?? [])
          console.log(ip);
        return;
      case "watch":
        for await (const event of local.watch({ signal }))
          console.log(JSON.stringify(event));
        return;
      case "metrics":
        process.stdout.write(await local.metrics(signal));
        return;
      case "up":
        await local.up(signal);
        return;
      case "down":
        await local.down(signal);
        return;
      case "whois":
      case "ping": {
        if (!arg) throw new Error("Supply an address");
        if (command === "whois") return print(await local.whoIs(arg, signal));
        const result = await local.ping(arg, "disco", signal);
        print(result);
        if (result.Err) process.exitCode = 1;
        return;
      }
      default:
        throw new Error(`Unknown command. Run ${cliName} --help`);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
main().catch((error) => {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
  ) {
    const message = error.message.split(
      ". To specify a positional argument",
    )[0];
    console.error(`${cliName}: ${message}\nRun ${cliName} --help for usage.`);
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
