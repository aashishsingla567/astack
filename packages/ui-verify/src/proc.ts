import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage, isRecord } from "./schema.ts";

export const VERB_CAPS_MS = {
  doctor: 60_000,
  init: 30_000,
  look: 120_000,
  check: 540_000,
  record: 1_800_000,
  video: 300_000,
  open: null,
  publish: 120_000,
  clean: 30_000,
} as const satisfies Record<string, number | null>;

export type VerbName = keyof typeof VERB_CAPS_MS;

export function capForVerb(verb: VerbName): number | null {
  return VERB_CAPS_MS[verb];
}

export class CapError extends Error {
  readonly capMs: number;

  constructor(capMs: number, message = `Timed out after ${Math.round(capMs / 1000)}s cap`, options?: ErrorOptions) {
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

export async function writeJSON(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.rm(temp, { force: true });
    }
  }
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
  tail(): string;
  wait(): Promise<ProcessExit>;
  stop(options?: { graceMs?: number }): Promise<void>;
}

const DEFAULT_GRACE_MS = 2000;
const ownedProcesses = new Set<OwnedProcess>();
let signalHandlingInstalled = false;
let shuttingDown = false;

const onSignal = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void stopAllOwned().finally(() => {
    process.exit(2);
  });
};

function trackOwned(proc: OwnedProcess): void {
  if (!signalHandlingInstalled) {
    signalHandlingInstalled = true;
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  ownedProcesses.add(proc);
}

function untrackOwned(proc: OwnedProcess): void {
  ownedProcesses.delete(proc);
  if (ownedProcesses.size === 0 && signalHandlingInstalled) {
    signalHandlingInstalled = false;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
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

async function stopWindowsTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    killer.once("close", () => resolve());
    killer.once("error", () => resolve());
  });
}

export interface SpawnOwnedOptions {
  command: string | readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit";
  graceMs?: number;
}

/** Spawns a process in its own detached process group so caps and signals stop the whole tree. */
export function spawnOwned(options: SpawnOwnedOptions): OwnedProcess {
  const { command: cmd, cwd, env = process.env, stdio = "pipe", graceMs = DEFAULT_GRACE_MS } = options;
  let child: ChildProcess;
  if (typeof cmd === "string") {
    if (!cmd.trim()) {
      throw new Error("Command string must not be empty");
    }
    child = spawn(cmd, {
      cwd,
      env,
      shell: true,
      detached: process.platform !== "win32",
      stdio: stdio === "inherit" ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
    });
  } else {
    const executable = cmd[0];
    if (!Array.isArray(cmd) || !executable || cmd.some((arg) => typeof arg !== "string")) {
      throw new Error("Commands must be nonempty string arrays");
    }
    child = spawn(executable, cmd.slice(1), {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: stdio === "inherit" ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
    });
  }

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
        if (process.platform === "win32") {
          await stopWindowsTree(pid);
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
  timeoutMs?: number;
  graceMs?: number;
}

export async function command(
  argv: readonly string[],
  options: CommandOptions = {},
): Promise<ProcessExit> {
  const executable = argv[0];
  if (!Array.isArray(argv) || !executable || argv.some((v) => typeof v !== "string")) {
    throw new Error("Commands must be nonempty string arrays");
  }
  const proc = spawnOwned({
    command: argv,
    cwd: options.cwd,
    env: options.env,
    stdio: "pipe",
    graceMs: options.graceMs,
  });

  const run = async (): Promise<ProcessExit> => {
    const res = await proc.wait();
    if (res.code !== 0 && !options.allowFailure) {
      throw new Error(
        `Command ${executable} failed (${res.code ?? res.signal}): ${res.stderr.slice(-1800)}`,
      );
    }
    return res;
  };

  if (options.timeoutMs === undefined) {
    return run();
  }
  return withCap(
    options.timeoutMs,
    async () => {
      try {
        return await run();
      } finally {
        await proc.stop({ graceMs: options.graceMs });
      }
    },
    { graceMs: options.graceMs },
  );
}

/** Runs `fn` under an optional millisecond cap, stopping all owned process groups on expiration. */
export async function withCap<T>(
  capMs: number | null,
  fn: (signal: AbortSignal) => Promise<T>,
  options: { graceMs?: number } = {},
): Promise<T> {
  const controller = new AbortController();
  if (capMs === null) {
    return fn(controller.signal);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let secondaryError: unknown;
    let timer: NodeJS.Timeout | undefined;

    const work = fn(controller.signal);
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
    };

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const err = new CapError(capMs);
      controller.abort(err);
      void stopAllOwned(options.graceMs)
        .then(() => Promise.allSettled([work]))
        .then(
          () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(
              secondaryError !== undefined
                ? new CapError(capMs, err.message, { cause: secondaryError })
                : err,
            );
          },
          (stopError: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(stopError);
          },
        );
    }, capMs);

    work.then(
      (value) => {
        if (settled || timedOut) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (timedOut) {
          secondaryError = error;
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}
