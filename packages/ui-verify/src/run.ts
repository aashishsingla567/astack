import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  loadProfile,
  parseContract,
  verifyContract,
  bindRuntime,
  readAuthState,
  readJSON,
  writeJSON,
  gitIdentity,
  command,
  inside,
  hash,
  externalNotice,
} from "./core.ts";
import { reconcile } from "./reconcile.ts";
import { errorMessage, isRecord, parse } from "./schema.ts";
import {
  processStateSchema,
  rawTestReportSchema,
  type EnvReceipt,
  type ProcessState,
  type RawTestReport,
  type SupervisorJob,
} from "./types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// Children run from the same tree as this module: .ts in src (Node/Bun strips types), .js in dist.
const ext = path.extname(fileURLToPath(import.meta.url));

export async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") {
    throw new Error("Unable to allocate TCP port");
  }
  return address.port;
}

/** The port a run reports as {PORT}: the explicit port of an external URL, or its scheme default. */
function urlPort(url: string): number {
  const parsed = new URL(url);
  return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
}

/** Node's fetch reports only "fetch failed" and keeps the reason, like ECONNREFUSED, in `cause`. */
function failureDetail(error: unknown): string {
  return isRecord(error) && error.cause !== undefined
    ? `${errorMessage(error)}: ${errorMessage(error.cause)}`
    : errorMessage(error);
}

/** Confirms that an external app answers a GET with a status below 500, before any run state exists. */
export async function assertAnswers(url: string, timeoutMs: number): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).catch(
    (error: unknown) => {
      const timedOut = isRecord(error) && error.name === "TimeoutError";
      const when = timedOut ? ` within ${timeoutMs} ms` : "";
      throw new Error(`External app at ${url} did not answer${when}: ${failureDetail(error)}`, {
        cause: error,
      });
    },
  );
  await response.body?.cancel();
  if (response.status >= 500) {
    throw new Error(
      `External app at ${url} answered HTTP ${response.status}; a status below 500 is required`,
    );
  }
}

export async function run(contractFile: string) {
  const contract = parseContract(await readJSON(path.resolve(contractFile)));
  await verifyContract(contract);
  const { profile, root } = await loadProfile(contract.profileFile);
  const envReceipt = bindRuntime(profile, process.env);
  const auth = await readAuthState(root, profile.authState);
  await command(["ffprobe", "-version"]);
  if (profile.baseURL !== undefined) {
    await assertAnswers(profile.baseURL, profile.timeoutMs ?? 180000);
  }
  const lockFile = inside(root, ".ui-verify/run.lock");
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  let lock: Awaited<ReturnType<typeof fs.open>>;
  try {
    lock = await fs.open(lockFile, "wx", 0o600);
  } catch {
    throw new Error(
      `Another run or interrupted-run lock exists at ${lockFile}; inspect it before removing it`,
    );
  }
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const runDir = inside(root, `${profile.artifacts ?? ".ui-verify/runs"}/${id}`);
  const baseConfig = inside(root, profile.playwrightConfig);
  const overlay = path.join(path.dirname(baseConfig), `${id}.config.ui-verify.ts`);
  let supervisor: ChildProcess | undefined;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    supervisor?.kill("SIGTERM");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const startedAt = new Date().toISOString();
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
  await lock.writeFile(JSON.stringify({ id, cliPid: process.pid, runDir, overlay }));
  try {
    const receipt: EnvReceipt = {
      env: envReceipt,
      auth: auth?.receipt ?? null,
    };
    await writeJSON(path.join(runDir, "env-receipt.json"), receipt);
    const identity = await gitIdentity(root);
    await writeJSON(path.join(runDir, "contract.json"), contract);
    await fs.mkdir(path.join(runDir, "frozen-inputs"), { recursive: true });
    for (const name of Object.keys(contract.files)) {
      const copy = inside(path.join(runDir, "frozen-inputs"), name);
      await fs.mkdir(path.dirname(copy), { recursive: true });
      await fs.copyFile(inside(root, name), copy);
      await fs.chmod(copy, 0o400);
    }
    const port = profile.baseURL === undefined ? await reservePort() : urlPort(profile.baseURL);
    const url = profile.baseURL ?? `http://127.0.0.1:${port}`;
    const viewport = profile.viewport ?? { width: 1280, height: 800 };
    const selected = profile.projects[0];
    if (!selected) throw new Error("Profile must select a Playwright project");
    const specPaths = [...new Set(contract.manifest.cases.map((c) => inside(root, c.file)))];
    const evidenceUse = {
      baseURL: url,
      browserName: "chromium",
      headless: true,
      viewport,
      video:
        profile.captureMode === "full-page"
          ? { mode: "on", size: viewport, show: { actions: {} } }
          : "off",
      trace:
        profile.captureMode === "full-page"
          ? {
              mode: "on",
              screenshots: true,
              snapshots: { dom: true, aria: true, screen: true },
              sources: false,
            }
          : "off",
      screenshot: profile.debugArtifacts ? "only-on-failure" : "off",
      storageState: auth?.path ?? { cookies: [], origins: [] },
      ignoreHTTPSErrors: false,
      launchOptions: { args: [] },
    };
    await fs.writeFile(
      overlay,
      `import base from ${JSON.stringify(baseConfig)};
const selected = ${JSON.stringify(selected)};
const original = base.projects?.find(p => p.name === selected);
if (!original) throw new Error('Allowlisted Playwright project not found: ' + selected);
if (original.dependencies?.length || original.teardown) throw new Error('Dependencies/teardown must be isolated and represented explicitly; choose a fixture-only project');
export default {
  ...base,
  globalSetup: undefined, globalTeardown: undefined, webServer: undefined,
  preserveOutput: 'always',
  workers: 1, fullyParallel: false, retries: 0, repeatEach: 1, forbidOnly: true,
  maxFailures: 0,
  timeout: ${Number(profile.caseTimeoutMs ?? 45000)},
  outputDir: ${JSON.stringify(path.join(runDir, "artifacts"))},
  reporter: [
    ['list'],
    ['json', { outputFile: ${JSON.stringify(path.join(runDir, "playwright.json"))} }],
    ...${profile.debugArtifacts ? "" : "false ? "}[['html', { outputFolder: ${JSON.stringify(path.join(runDir, "html"))}, open: 'never' }]]${profile.debugArtifacts ? "" : " : []"},
    [${JSON.stringify(path.join(here, `reporter${ext}`))}, { outputFile: ${JSON.stringify(path.join(runDir, "attempts.json"))} }]
  ],
  use: { ...base.use, ...${JSON.stringify(evidenceUse)} },
  projects: [{ ...original, testMatch: ${JSON.stringify(specPaths)}, testIgnore: [],
    use: { ...base.use, ...original.use, ...${JSON.stringify(evidenceUse)} }
  }]
};
`,
      { mode: 0o600 },
    );
    const state = path.join(runDir, "process-state.json");
    const jobFile = path.join(runDir, "job.json");
    const job: SupervisorJob = {
      profile,
      root,
      state,
      lockFile,
      log: path.join(runDir, "process.log"),
      captureModule: path.join(here, `capture${ext}`),
      values: { ROOT: root, OVERLAY: overlay, URL: url, PORT: port, RUN_DIR: runDir, RUN_ID: id },
    };
    await writeJSON(jobFile, job);
    const child = (supervisor = spawn(
      process.execPath,
      [path.join(here, `supervisor${ext}`), jobFile],
      { stdio: ["pipe", "inherit", "inherit"] },
    ));
    await lock.truncate(0);
    await lock.write(
      JSON.stringify({ id, cliPid: process.pid, supervisorPid: child.pid, runDir, overlay }),
      0,
    );
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code: number | null) => resolve(code ?? 2));
    });
    const fallbackReport: RawTestReport = {
      status: "interrupted",
      tests: [],
      errors: [{ message: "No finalized Playwright evidence report" }],
    };
    const raw: RawTestReport = await readJSON(path.join(runDir, "attempts.json"))
      .then((value) => parse(rawTestReportSchema, value, "attempts.json"))
      .catch(() => fallbackReport);
    const summary = await reconcile(contract, raw, runDir);
    let integrity = "unchanged";
    try {
      await verifyContract(contract);
    } catch (e) {
      integrity = errorMessage(e);
      summary.issues.push(integrity);
      summary.executionStatus = "unverified";
    }
    const after = await gitIdentity(root);
    if (exitCode !== 0 || interrupted) {
      summary.issues.push("Runner/supervisor did not complete successfully");
      summary.executionStatus = "incomplete-or-failed";
    }
    if (JSON.stringify(identity) !== JSON.stringify(after)) {
      integrity = "Application worktree changed during execution";
      summary.issues.push(integrity);
      summary.executionStatus = "unverified";
    }
    const processState: ProcessState = await readJSON(state)
      .then((value) => parse(processStateSchema, value, "process-state.json"))
      .catch(() => ({ cleanup: "unverified" }));
    const result = {
      version: 1,
      id,
      runDir,
      startedAt,
      finishedAt: new Date().toISOString(),
      contractHash: contract.hash,
      contractFile: path.resolve(contractFile),
      captureMode: profile.captureMode ?? "scoped",
      stateMode: profile.stateMode,
      ...(profile.baseURL === undefined ? {} : { isolation: externalNotice(profile.baseURL) }),
      runtime: {
        toolkit: "0.1.0",
        toolkitHash: hash(
          await Promise.all(
            ["run", "capture", "reporter", "supervisor", "reconcile"]
              .map((n) => `${n}${ext}`)
              .map((n) => fs.readFile(path.join(here, n))),
          ).then((parts) => Buffer.concat(parts)),
        ),
        node: process.version,
        playwright: raw.playwrightVersion ?? null,
        browser: "chromium",
      },
      identity,
      app: {
        url,
        cwd: root,
        serverPid: processState.serverPid,
        identityMethod:
          profile.server === undefined
            ? "external URL; run identity not asserted"
            : profile.server.identityHeader
              ? "run-header-verified"
              : "owned-start-command; app SHA endpoint not asserted",
      },
      executableIntegrity: integrity,
      exitCode,
      interrupted,
      processState,
      ...summary,
      publicationStatus: "not-published",
    };
    await writeJSON(path.join(runDir, "result.json"), result);
    return result;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    if (supervisor && supervisor.exitCode === null) supervisor.kill("SIGTERM");
    await fs.rm(overlay, { force: true });
    await lock.close();
    await fs.rm(lockFile, { force: true });
  }
}
