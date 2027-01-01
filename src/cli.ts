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
           [--dry-run]           Check inputs offline and print the route template
                                 Set TS_TAILNET for the default tailnet

Options:
  -h, --help  Show this help
  --version   Print the installed version

Example:
  ${cliName} operations listTailnetDevices
`;
function print(value: unknown) {
  if (value !== undefined) console.log(JSON.stringify(value, null, 2));
}
function operation(operations: readonly Operation[], name?: string) {
  if (!operations.includes(name as Operation))
    throw new Error(`Choose a name from ${cliName} operations`);
  return name as Operation;
}
async function input(file: string | undefined, signal: AbortSignal) {
  if (file === undefined) return {};
  signal.throwIfAborted();
  let text = "";
  if (file === "-") {
    const cancel = () => process.stdin.destroy();
    signal.addEventListener("abort", cancel, { once: true });
    process.stdin.setEncoding("utf8");
    try {
      for await (const chunk of process.stdin) text += chunk;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } else {
    const { readFile } = await import("node:fs/promises");
    text = await readFile(file, { encoding: "utf8", signal });
  }
  signal.throwIfAborted();
  let params: unknown;
  try {
    params = JSON.parse(text);
  } catch {
    throw new TypeError("Expected valid JSON in --input");
  }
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
  if (!names.length || new Set(names).size !== names.length)
    throw new Error("Supply unique hostnames");
  const { startControlServer } = await import("./control/index.js");
  const server = await startControlServer({
    grants: demo ? [{ from: "alice", to: "bob", ports: [8443] }] : undefined,
  });
  try {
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
  const stop = new AbortController();
  const { signal } = stop;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    // A consumer such as `head` can finish before a watch does.
    if (error.code !== "EPIPE") {
      console.error(error.message);
      process.exitCode = 1;
    }
    stop.abort();
  });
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
      "dry-run": { type: "boolean" },
      binary: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!command || command === "help" || values.help) {
    console.log(help);
    return;
  }
  for (const flag of ["input", "dry-run", "binary", "socket"] as const) {
    if (values[flag] === undefined) continue;
    const allowed =
      flag === "socket"
        ? ["status", "ip", "watch", "metrics", "whois", "ping", "up", "down"]
        : flag === "binary"
          ? ["mesh", "demo"]
          : ["api"];
    if (!allowed.includes(command))
      throw new Error(`--${flag} applies to ${allowed.join(", ")}`);
    if (values[flag] === "") throw new Error(`Supply a path for --${flag}`);
  }
  const env = process.env;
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
        if (values["dry-run"]) {
          const { prepare } = await import("./request.js");
          const { route } = prepare(
            id,
            await input(values.input, signal),
            env.TS_TAILNET ?? "-",
            false,
          );
          return print({
            dryRun: true,
            operation: id,
            method: route.method,
            path: route.path,
          });
        }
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
          await client.call(id, await input(values.input, signal), { signal }),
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
        for await (const event of local.watch({ signal })) {
          if (!process.stdout.write(JSON.stringify(event) + "\n"))
            await once(process.stdout, "drain", { signal });
        }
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
