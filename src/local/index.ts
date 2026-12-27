import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkTimeout } from "../deadline.js";
import { serviceURL } from "../service-url.js";
import { LocalClient } from "./client.js";
export * from "./client.js";

export interface NodeOptions {
  binary?: string;
  hostname: string;
  controlURL: string;
  authKey: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (text: string) => void;
}

export async function startNode(options: NodeOptions) {
  const controlURL = serviceURL(options.controlURL, "control");
  if (
    typeof options.authKey !== "string" ||
    !options.authKey.trim() ||
    typeof options.hostname !== "string" ||
    !options.hostname.trim()
  )
    throw new TypeError("An auth key and hostname are required");
  const deadline = AbortSignal.timeout(
    checkTimeout(options.timeoutMs ?? 20000),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  signal.throwIfAborted();
  if (
    options.binary !== undefined &&
    (typeof options.binary !== "string" ||
      !options.binary ||
      options.binary.includes("\0"))
  )
    throw new TypeError("Expected a binary path");
  const dir = await mkdtemp(join(tmpdir(), "tailscale-ts-"));
  const client = new LocalClient({ socketPath: join(dir, "daemon.sock") });
  let child;
  try {
    signal.throwIfAborted();
    child = spawn(
      options.binary ?? "tailscaled",
      [
        "--tun=userspace-networking",
        "--state=mem:",
        "--statedir=" + dir,
        "--socket=" + client.socketPath,
        "--port=0",
        "--no-logs-no-support",
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          TS_NO_LOGS_NO_SUPPORT: "true",
          TS_DEBUG_DISABLE_PORTMAPPER: "true",
        },
      },
    );
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  if (options.onLog) {
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on(
      "line",
      (line) =>
        options.onLog?.(line.replaceAll(options.authKey, "[redacted]") + "\n"),
    );
  } else child.stderr.resume();
  let failure: Error | undefined;
  child.once("error", (err) => {
    failure = err;
  });
  const exited = new Promise<void>((resolve) =>
    child.once("close", (code, reason) => {
      failure ??= new Error("tailscaled exited: " + (reason ?? code));
      resolve();
    }),
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      if (child.pid && child.exitCode === null && !child.signalCode)
        child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      await exited;
      clearTimeout(kill);
      await rm(dir, { recursive: true, force: true });
    })());
  void exited.then(close).catch(() => {});
  try {
    // Report launch failures before a socket probe can mask them.
    await once(child, "spawn");
    // Use the first subscription as the readiness probe as well as the
    // enrollment event source. A missing socket closes that iterator.
    let events;
    let retryMs = 2;
    while (true) {
      if (failure) throw failure;
      signal.throwIfAborted();
      try {
        events = client.watch({ signal });
        if ((await events.next()).done)
          throw new Error("Daemon closed its event stream");
        break;
      } catch (error) {
        if (
          !["ENOENT", "ECONNREFUSED"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        await delay(retryMs, undefined, { signal });
        retryMs = Math.min(30, retryMs * 2);
      }
    }
    try {
      await client.start({
        authKey: options.authKey,
        prefs: {
          ControlURL: controlURL,
          Hostname: options.hostname,
          WantRunning: true,
          CorpDNS: false,
          RouteAll: false,
        },
        signal,
      });
      await client.loginInteractive(signal);
      for await (const event of events) {
        if (event.ErrMessage)
          throw new Error(
            "Enrollment failed: " +
              event.ErrMessage.replaceAll(options.authKey, "[redacted]"),
          );
        if (event.State !== 6) continue;
        const status = await client.status({ peers: false, signal });
        if (status.BackendState === "Running" && status.TailscaleIPs?.length) {
          return {
            client,
            addresses: status.TailscaleIPs,
            exited,
            close,
            [Symbol.asyncDispose]: close,
          };
        }
      }
      throw failure ?? new Error("Daemon disconnected before enrollment");
    } finally {
      await events.return(undefined);
    }
  } catch (error) {
    await close();
    throw signal.aborted ? signal.reason : error;
  }
}
export type ManagedNode = Awaited<ReturnType<typeof startNode>>;
