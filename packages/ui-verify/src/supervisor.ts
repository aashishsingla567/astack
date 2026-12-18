// Owns subprocesses and watches the CLI's pipe. Parent SIGKILL closes the pipe,
// so cleanup still runs without a long-lived daemon or touching other servers.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { readJSON, writeJSON, expand, childEnv, namedEnv } from "./core.ts";
import { errorMessage, number, object, optional, parse, string } from "./schema.ts";
import {
  supervisorJobSchema,
  type Profile,
  type ProcessState,
  type SupervisorJobValues,
} from "./types.ts";

const jobFile = process.argv[2];
if (!jobFile) throw new Error("Job file path is required");
const job = parse(supervisorJobSchema, await readJSON(jobFile), "supervisor job");
type Child = ChildProcess & { launchError?: Error | null };
const children: Child[] = [];
let interrupted = false;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function stop(child: ChildProcess) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      killer.on("close", resolve);
      killer.on("error", resolve);
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    return;
  }
  await sleep(2000);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    /* owned group is gone */
  }
}

async function interrupt() {
  if (interrupted) return;
  interrupted = true;
  await Promise.all(children.map(stop));
}

process.stdin.resume();
process.stdin.on("end", interrupt);
process.on("SIGTERM", interrupt);
process.on("SIGINT", interrupt);

const log = fs.openSync(job.log, "a", 0o600);
function launch(argv: string[], env: Record<string, string | undefined>): Child {
  if (interrupted) throw new Error("Run cancelled");
  const executable = argv[0];
  if (!executable) throw new Error("Empty command");
  const child: Child = spawn(executable, argv.slice(1), {
    cwd: job.root,
    env: childEnv(process.env, env),
    detached: process.platform !== "win32",
    stdio: ["ignore", log, log],
  });
  child.launchError = null;
  child.on("error", (e) => {
    child.launchError = e;
  });
  children.push(child);
  return child;
}

const lockSchema = object({
  id: optional(string),
  supervisorPid: optional(number),
});

type ServerSpec = NonNullable<Profile["server"]>;

/** Launches the run-owned server and waits until its readiness probe answers with the run identity. */
async function startServer(server: ServerSpec, values: SupervisorJobValues): Promise<void> {
  const serverEnv = {
    ...server.env,
    ...namedEnv(process.env, job.profile.env?.server),
    ...namedEnv(process.env, job.profile.env?.serverSecrets),
  };
  const child = launch(expand(server.command, values), {
    ...serverEnv,
    PORT: String(values.PORT),
    UI_VERIFY_RUN_ID: values.RUN_ID,
  });
  result.serverPid = child.pid;
  await writeJSON(job.state, result);
  const deadline = Date.now() + (server.timeoutMs ?? 60000);
  let ready = false;
  let lastProblem = "no response yet";
  while (Date.now() < deadline && !interrupted) {
    if (child.launchError) throw child.launchError;
    if (child.exitCode !== null) throw new Error("Owned server exited before readiness");
    try {
      const response = await fetch(values.URL + (server.readyPath ?? "/"), {
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      });
      lastProblem = `HTTP ${response.status}`;
      if (response.ok) {
        if (server.identityHeader && response.headers.get(server.identityHeader) !== values.RUN_ID) {
          throw new Error("Server run identity mismatch");
        }
        ready = true;
        break;
      }
    } catch (e) {
      if (errorMessage(e) === "Server run identity mismatch") throw e;
      lastProblem = errorMessage(e);
    }
    await sleep(150);
  }
  if (!ready) {
    throw new Error(
      interrupted ? "Run cancelled before readiness" : `Server readiness timeout: ${lastProblem}`,
    );
  }
  result.readyAt = new Date().toISOString();
}

let result: ProcessState & { code: number } = {
  code: 2,
  startedAt: new Date().toISOString(),
  cleanup: "pending",
};
try {
  const values = { ...job.values };
  if (job.profile.server !== undefined) await startServer(job.profile.server, values);
  const runnerEnv = {
    ...job.profile.runEnv,
    ...namedEnv(process.env, job.profile.env?.runner),
    ...namedEnv(process.env, job.profile.env?.runnerSecrets),
  };
  const runner = launch(expand(job.profile.runCommand, values), {
    ...runnerEnv,
    UI_VERIFY_CAPTURE_MODULE: job.captureModule,
    UI_VERIFY_BASE_URL: values.URL,
    UI_VERIFY_RUN_ID: values.RUN_ID,
    UI_VERIFY_RUN_DIR: values.RUN_DIR,
    CI: "1",
    FORCE_COLOR: "0",
  });
  result.runnerPid = runner.pid;
  await writeJSON(job.state, result);
  const timeout = setTimeout(interrupt, job.profile.timeoutMs ?? 180000);
  const exit = await new Promise<{ code: number; signal?: NodeJS.Signals | null; error?: string }>(
    (resolve) => {
      runner.once("error", (e) => resolve({ code: 2, error: e.message }));
      runner.once("close", (code, signal) => resolve({ code: code ?? 2, signal }));
    },
  );
  clearTimeout(timeout);
  result = { ...result, ...exit, interrupted };
} catch (e) {
  result.error = errorMessage(e);
} finally {
  await Promise.all(children.map(stop));
  result.cleanup = "owned-process-groups-stopped";
  result.finishedAt = new Date().toISOString();
  await writeJSON(job.state, result);
  if (job.lockFile) {
    const lockRaw = await readJSON(job.lockFile).catch(() => null);
    if (lockSchema.is(lockRaw)) {
      if (lockRaw.id === job.values.RUN_ID && lockRaw.supervisorPid === process.pid) {
        await fsp.rm(job.values.OVERLAY, { force: true });
        await fsp.rm(job.lockFile, { force: true });
      }
    }
  }
  fs.closeSync(log);
  process.exit(result.code);
}
