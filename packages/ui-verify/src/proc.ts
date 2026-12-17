import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Writable } from "node:stream";
import { errorMessage, isRecord } from "./util.ts";

export const VERB_CAPS_MS = {
  doctor: 60_000,
  init: 30_000,
  look: 120_000,
  check: 540_000,
  record: 1_800_000,
  video: 300_000,
  open: null,
  frames: 120_000,
  steps: 120_000,
  publish: 120_000,
  clean: 30_000,
  schema: 30_000,
} as const satisfies Record<string, number | null>;

export type VerbName = keyof typeof VERB_CAPS_MS;

export class CapError extends Error {
  readonly capMs: number;

  constructor(
    capMs: number,
    message = `Timed out after ${Math.round(capMs / 1000)}s cap`,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CapError";
    this.capMs = capMs;
  }
}

export function isErrnoCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

export const hash = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const readJSON = async (file: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(file, "utf8"));

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRunId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `${stamp}-${randomUUID().slice(0, 4)}`;
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unable to allocate TCP port");
    }
    return address.port;
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface OwnedProcess {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly launchError: Error | null;
  readonly stdin: Writable | null;
  tail(): string;
  wait(): Promise<ProcessExit>;
  stop(options?: { graceMs?: number }): Promise<void>;
}

const DEFAULT_GRACE_MS = 2000;
const CLEANUP_BOUND_MS = 1000;
const TRAPPED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const ownedProcesses = new Set<OwnedProcess>();
const interruptCleanups = new Set<() => Promise<void> | void>();
let signalHandlingInstalled = false;
let shuttingDown = false;

async function runInterruptCleanups(boundMs = CLEANUP_BOUND_MS): Promise<void> {
  const tasks = [...interruptCleanups];
  if (tasks.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("timeout");
    }, boundMs);
    timer.unref();
  });
  const perTask = tasks.map((fn) => {
    const task = Promise.resolve()
      .then(fn)
      .then(
        () => "ok" as const,
        (reason: unknown) => {
          process.stderr.write(`Interrupt cleanup failed: ${errorMessage(reason)}\n`);
          return "rejected" as const;
        },
      );
    return Promise.race([task, timeout]);
  });
  const outcomes = await Promise.all(perTask);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut || outcomes.includes("timeout")) {
    process.stderr.write(`Interrupt cleanup timed out after ${boundMs}ms\n`);
  }
}

const onSignal = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void runInterruptCleanups()
    .then(() => stopAllOwned())
    .catch((error: unknown) => {
      process.stderr.write(`Interrupt shutdown failed: ${errorMessage(error)}\n`);
    })
    .finally(() => {
      try {
        fsSync.writeSync(process.stdout.fd, "RESULT interrupted\n");
      } catch (error) {
        process.stderr.write(`Interrupted (${errorMessage(error)})\n`);
      } finally {
        process.exit(2);
      }
    });
};

function syncSignalHandlers(): void {
  const needed = ownedProcesses.size > 0 || interruptCleanups.size > 0;
  if (needed && !signalHandlingInstalled) {
    signalHandlingInstalled = true;
    for (const sig of TRAPPED_SIGNALS) {
      process.on(sig, onSignal);
    }
  } else if (!needed && signalHandlingInstalled) {
    signalHandlingInstalled = false;
    for (const sig of TRAPPED_SIGNALS) {
      process.off(sig, onSignal);
    }
  }
}

/** Registers an async cleanup callback to run on SIGINT/SIGTERM/SIGHUP before stopping owned groups. */
export function registerInterruptCleanup(cleanup: () => Promise<void> | void): () => void {
  interruptCleanups.add(cleanup);
  syncSignalHandlers();
  return () => unregisterInterruptCleanup(cleanup);
}

/** Removes a previously registered interrupt cleanup callback. */
export function unregisterInterruptCleanup(cleanup: () => Promise<void> | void): void {
  interruptCleanups.delete(cleanup);
  syncSignalHandlers();
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

function trackOwned(proc: OwnedProcess): void {
  ownedProcesses.add(proc);
  syncSignalHandlers();
}

function untrackOwned(proc: OwnedProcess): void {
  ownedProcesses.delete(proc);
  syncSignalHandlers();
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ESRCH")) return false;
    throw error;
  }
}

/** Returns true while any process in the owned group `pid` still exists. */
export function isGroupAlive(pid: number): boolean {
  return signalGroup(pid, 0);
}

export interface SpawnOwnedOptions {
  command: string | readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit";
  stdin?: "ignore" | "pipe";
  graceMs?: number;
}

/** Spawns a process in its own detached process group so caps and signals stop the whole tree. */
export function spawnOwned(options: SpawnOwnedOptions): OwnedProcess {
  const {
    command: cmd,
    cwd,
    env = process.env,
    stdio = "pipe",
    stdin = "ignore",
    graceMs = DEFAULT_GRACE_MS,
  } = options;
  let target: string;
  let args: readonly string[];
  let useShell: boolean;
  if (typeof cmd === "string") {
    if (!cmd.trim()) {
      throw new Error("Command string must not be empty");
    }
    target = cmd;
    args = [];
    useShell = true;
  } else {
    const executable = cmd[0];
    if (!executable) {
      throw new Error("Commands must be nonempty string arrays");
    }
    target = executable;
    args = cmd.slice(1);
    useShell = false;
  }

  const stdinMode = stdin === "pipe" ? "pipe" : "ignore";
  const child = spawn(target, args, {
    cwd,
    env,
    shell: useShell,
    detached: true,
    stdio: stdio === "inherit" ? [stdinMode, "inherit", "inherit"] : [stdinMode, "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let tailText = "";
  const appendTail = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    tailText = (tailText + text).split("\n").slice(-20).join("\n");
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stdout += text;
    appendTail(text);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderr += text;
    appendTail(text);
  });

  let launchError: Error | null = null;
  let closed = false;
  let stopPromise: Promise<void> | undefined;

  const waitPromise = new Promise<ProcessExit>((resolve, reject) => {
    child.once("error", (err) => {
      launchError = err;
      closed = true;
      untrackOwned(handle);
      reject(err);
    });
    child.once("close", (code, signal) => {
      closed = true;
      untrackOwned(handle);
      resolve({ code, signal, stdout, stderr });
    });
  });

  // Prevent unhandled rejection when caller uses stop() or checks launchError instead of wait().
  waitPromise.catch((err) => {
    if (launchError === null) {
      launchError = err instanceof Error ? err : new Error(errorMessage(err));
    }
  });

  const handle: OwnedProcess = {
    get pid() {
      return child.pid;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    get launchError() {
      return launchError;
    },
    get stdin() {
      return child.stdin;
    },
    tail() {
      return tailText.trim();
    },
    wait() {
      return waitPromise;
    },
    stop(stopOptions = {}) {
      if (stopPromise) return stopPromise;
      const effectiveGrace = stopOptions.graceMs ?? graceMs;
      stopPromise = (async () => {
        const pid = child.pid;
        if (pid === undefined) {
          untrackOwned(handle);
          return;
        }
        const sentTerm = signalGroup(pid, "SIGTERM");
        if (!sentTerm && closed) {
          untrackOwned(handle);
          return;
        }
        const deadline = Date.now() + effectiveGrace;
        while (Date.now() < deadline) {
          if (closed && !isGroupAlive(pid)) {
            untrackOwned(handle);
            return;
          }
          await sleep(20);
        }
        if (isGroupAlive(pid) || !closed) {
          signalGroup(pid, "SIGKILL");
          const killDeadline = Date.now() + 1000;
          while (Date.now() < killDeadline) {
            if (closed && !isGroupAlive(pid)) break;
            await sleep(15);
          }
        }
        untrackOwned(handle);
      })();
      return stopPromise;
    },
  };

  trackOwned(handle);
  return handle;
}

export async function stopAllOwned(graceMs = DEFAULT_GRACE_MS): Promise<void> {
  const active = [...ownedProcesses];
  await Promise.all(active.map((proc) => proc.stop({ graceMs })));
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowFailure?: boolean;
  graceMs?: number;
  signal?: AbortSignal;
}

export async function command(
  argv: readonly string[],
  options: CommandOptions = {},
): Promise<ProcessExit> {
  options.signal?.throwIfAborted();
  const proc = spawnOwned({
    command: argv,
    cwd: options.cwd,
    env: options.env,
    stdio: "pipe",
    graceMs: options.graceMs,
  });
  const onAbort = () => {
    void proc.stop();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let res: ProcessExit;
  try {
    res = await proc.wait();
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
  options.signal?.throwIfAborted();
  if (res.code !== 0 && !options.allowFailure) {
    const executable = argv[0] ?? "command";
    throw new Error(
      `Command ${executable} failed (${res.code ?? res.signal}): ${res.stderr.slice(-1800)}`,
    );
  }
  return res;
}

/** Runs `fn` under an optional millisecond cap, rejecting at cap + grace even if work stalls. */
export async function withCap<T>(
  capMs: number | null,
  fn: (signal: AbortSignal) => Promise<T>,
  options: { graceMs?: number } = {},
): Promise<T> {
  if (capMs === null) {
    return fn(new AbortController().signal);
  }
  const capError = new CapError(capMs);
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const controller = new AbortController();
  let timedOut = false;
  let secondaryError: unknown;

  const work = Promise.resolve().then(() => fn(controller.signal));
  const settled = work.then(
    () => undefined,
    (error: unknown) => {
      if (timedOut) secondaryError = error;
    },
  );

  return new Promise<T>((resolve, reject) => {
    const capTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(capError);
      const grace = AbortSignal.timeout(graceMs);
      const graceDone = new Promise<void>((done) => {
        grace.addEventListener("abort", () => done(), { once: true });
      });
      void stopAllOwned(graceMs)
        .then(() => Promise.race([settled, graceDone]))
        .then(
          () =>
            reject(
              secondaryError !== undefined
                ? new CapError(capMs, capError.message, { cause: secondaryError })
                : capError,
            ),
          reject,
        );
    }, capMs);

    work.then(
      (value) => {
        clearTimeout(capTimer);
        if (!timedOut) resolve(value);
      },
      (error: unknown) => {
        clearTimeout(capTimer);
        if (!timedOut) reject(error);
      },
    );
  });
}
