import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readBundleMeta, type BundleMeta } from "./bundle.ts";
import { attachCapture } from "./capture/attach.ts";
import { trimErrorDetail } from "./capture/reporter.ts";
import {
  CapError,
  VERB_CAPS_MS,
  freePort,
  hash,
  isErrnoCode,
  isShuttingDown,
  registerInterruptCleanup,
  spawnOwned,
  withCap,
  writeJSON,
} from "./proc.ts";
import {
  expandCommand,
  findPlaywrightConfig,
  gitIdentity,
  inside,
  launchChromium,
  loadProjectConfig,
  parseProjectConfig,
  resolvePlaywright,
  resolveReadyUrl,
  rrwebAssets,
  type ProjectConfig,
} from "./project.ts";
import { errorMessage, isRecord, parse } from "./schema.ts";
import {
  verdictRecordSchema,
  type Identity,
  type VerdictRecord,
  type VerdictTestRecord,
} from "./types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const ext = path.extname(fileURLToPath(import.meta.url));

export interface CheckBundleInfo {
  status: string;
  bytes: number;
  atMs?: number;
  captureErrors: string[];
}

export interface RenderedVerdicts {
  exitCode: 0 | 1 | 2;
  lines: string[];
  text: string;
  counts: { passed: number; failed: number; skipped: number };
}

export interface ResultCaseEntry {
  id: string;
  title: string;
  outcome: string;
  evidenceStatus: string;
  replay?: {
    provider: "rrweb";
    status: string;
    atMs?: number;
    documents: number;
    events: number;
    bytes: number;
    files: { bundle: string };
    sha256: { bundle: string };
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRunId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `${stamp}-${randomUUID().slice(0, 4)}`;
}

/** Formats verdicts.jsonl records and bundle summaries into the agent CLI verdict contract. */
export function renderCheckVerdicts(options: {
  records: VerdictRecord[];
  bundles: Map<string, CheckBundleInfo>;
  runDirDisplay: string;
  errors?: string[];
}): RenderedVerdicts {
  const tests: VerdictTestRecord[] = [];
  const runnerErrors: string[] = [...(options.errors ?? [])];

  for (const record of options.records) {
    if (record.kind === "error") {
      runnerErrors.push(record.message);
    } else {
      tests.push(record);
    }
  }

  const lines: string[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let interrupted = false;
  const titlesByCaseId = new Map<string, string[]>();

  const pushDetail = (error: string | undefined) => {
    if (!error) return;
    for (const detailLine of trimErrorDetail(error).split("\n").filter(Boolean)) {
      lines.push(`    ${detailLine}`);
    }
  };

  for (const t of tests) {
    const existing = titlesByCaseId.get(t.caseId);
    if (existing) existing.push(t.title);
    else titlesByCaseId.set(t.caseId, [t.title]);

    if (t.status === "passed") {
      passed++;
      lines.push(`PASS ${t.title} (${(t.durationMs / 1000).toFixed(1)} s)`);
      continue;
    }
    if (t.status === "skipped") {
      skipped++;
      lines.push(`SKIP ${t.title}`);
      pushDetail(t.error);
      continue;
    }
    if (t.status === "interrupted") {
      interrupted = true;
    }
    failed++;
    const suffix = t.status === "timedOut" ? " (timed out)" : "";
    lines.push(`FAIL ${t.title}${suffix}`);
    pushDetail(t.error);
  }

  let totalBytes = 0;
  const bundleProblems: string[] = [];
  for (const t of tests) {
    const bundle = options.bundles.get(t.caseId);
    if (!bundle) continue;
    totalBytes += bundle.bytes;
    if (bundle.status === "truncated") {
      const at = bundle.atMs !== undefined ? ` at ${bundle.atMs} ms` : "";
      bundleProblems.push(`Capture bundle for ${t.title} was truncated${at}`);
    } else if (bundle.status === "error") {
      const detail = bundle.captureErrors.join("; ") || "capture error";
      bundleProblems.push(`Capture error for ${t.title}: ${detail}`);
    }
  }

  const duplicateProblems: string[] = [];
  for (const [caseId, titles] of titlesByCaseId) {
    if (titles.length > 1) {
      duplicateProblems.push(`Duplicate case id "${caseId}" shared by: ${titles.join(", ")}`);
    }
  }

  const allErrors = [...runnerErrors, ...duplicateProblems, ...bundleProblems];
  if (tests.length === 0 && allErrors.length === 0) {
    allErrors.push("no tests found");
  }
  if (interrupted) {
    allErrors.push("test run was interrupted");
  }

  for (const err of allErrors) {
    const errLines = trimErrorDetail(err).split("\n").filter(Boolean);
    if (errLines.length === 0) continue;
    lines.push(`ERROR ${errLines[0] ?? ""}`);
    for (const extra of errLines.slice(1)) {
      lines.push(`    ${extra}`);
    }
  }

  const caseCount = tests.length;
  lines.push(
    `RUN ${options.runDirDisplay}  ${caseCount} ${caseCount === 1 ? "case" : "cases"}, ${formatBytes(totalBytes)}`,
  );

  let exitCode: 0 | 1 | 2;
  if (allErrors.length > 0 || tests.length === 0) {
    exitCode = 2;
    lines.push(
      `RESULT undecidable: ${passed} passed, ${failed} failed, ${skipped} skipped`,
    );
  } else if (failed > 0 || skipped > 0) {
    exitCode = 1;
    lines.push(
      `RESULT ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`,
    );
  } else {
    exitCode = 0;
    lines.push(`RESULT ${passed} passed`);
  }

  return {
    exitCode,
    lines,
    text: lines.join("\n"),
    counts: { passed, failed, skipped },
  };
}

export interface AppTarget {
  root: string;
  serve?: string | string[];
  readyUrl: string;
  identityHeader?: string;
  serverTimeoutMs: number;
  runId: string;
  explicitUrl?: string;
  signal?: AbortSignal;
}

/** Starts an owned server on an ephemeral port, waits for readiness + identity header, runs `work`, and always stops it. */
export async function withApp<T>(
  target: AppTarget,
  work: (baseURL: string, serverPid?: number) => Promise<T>,
): Promise<T> {
  if (target.explicitUrl) {
    return work(target.explicitUrl.replace(/\/$/, ""), undefined);
  }
  if (!target.serve) {
    throw new Error("Configure serve in ui-verify.json or pass --url URL");
  }
  const port = await freePort();
  const { baseURL, readyURL } = resolveReadyUrl(target.readyUrl, port);
  const expanded = expandCommand(target.serve, { PORT: port });
  const server = spawnOwned({
    command: expanded,
    cwd: target.root,
    env: {
      ...process.env,
      PORT: String(port),
      UI_VERIFY_RUN_ID: target.runId,
    },
    stdio: "pipe",
  });

  try {
    const deadline = Date.now() + target.serverTimeoutMs;
    let ready = false;
    let lastProbeError = "";
    while (Date.now() < deadline) {
      if (target.signal?.aborted) {
        throw new Error("Aborted before server readiness");
      }
      if (server.launchError) {
        throw server.launchError;
      }
      if (server.exitCode !== null || server.signalCode !== null) {
        const tail = server.tail();
        throw new Error(
          `Owned server exited (${server.exitCode ?? server.signalCode}) before readiness${tail ? `:\n${tail}` : ""}`,
        );
      }
      try {
        const response = await fetch(readyURL, {
          signal: AbortSignal.timeout(1500),
          redirect: "error",
        });
        if (response.ok) {
          if (
            target.identityHeader &&
            response.headers.get(target.identityHeader) !== target.runId
          ) {
            throw new Error(`Server run identity mismatch on header ${target.identityHeader}`);
          }
          ready = true;
          break;
        }
        lastProbeError = `HTTP ${response.status}`;
      } catch (error) {
        const msg = errorMessage(error);
        if (msg.startsWith("Server run identity mismatch")) {
          throw error;
        }
        lastProbeError = msg;
      }
      await sleep(150);
    }
    if (!ready) {
      const tail = server.tail();
      const reason = lastProbeError ? ` (${lastProbeError})` : "";
      throw new Error(
        `Server did not answer at ${readyURL} within ${Math.round(target.serverTimeoutMs / 1000)}s${reason}${tail ? `:\n${tail}` : ""}`,
      );
    }
    return await work(baseURL, server.pid);
  } finally {
    await server.stop();
  }
}

export interface CheckOptions {
  root?: string;
  configPath?: string;
  files?: string[];
  grep?: string;
  explicitUrl?: string;
  capMs?: number | null;
}

export interface CheckResult {
  exitCode: 0 | 1 | 2;
  runId: string;
  runDir: string;
  lines: string[];
  text: string;
  counts: { passed: number; failed: number; skipped: number };
  identity: Identity;
  verdicts: VerdictRecord[];
}

async function resolveTargetConfig(options: {
  root?: string;
  configPath?: string;
  explicitUrl?: string;
}): Promise<{ root: string; config: ProjectConfig }> {
  if (options.configPath) {
    const loaded = await loadProjectConfig(options.configPath);
    return { root: loaded.root, config: loaded.config };
  }
  const dir = path.resolve(options.root ?? process.cwd());
  try {
    const loaded = await loadProjectConfig(dir);
    return { root: loaded.root, config: loaded.config };
  } catch (error) {
    if (options.explicitUrl && errorMessage(error).includes("Missing ui-verify.json")) {
      const realRoot = await fs.realpath(dir);
      return {
        root: realRoot,
        config: parseProjectConfig({}, realRoot),
      };
    }
    throw error;
  }
}

async function readVerdictsFile(verdictsPath: string): Promise<{
  records: VerdictRecord[];
  missing: boolean;
}> {
  let rawText: string;
  try {
    rawText = await fs.readFile(verdictsPath, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return { records: [], missing: true };
    }
    throw error;
  }
  const records: VerdictRecord[] = [];
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed: unknown = JSON.parse(trimmed);
    records.push(parse(verdictRecordSchema, parsed, "verdicts.jsonl"));
  }
  return { records, missing: false };
}

function buildOverlaySource(options: {
  baseConfigPath?: string;
  testsDirAbs: string;
  outputDir: string;
  verdictsPath: string;
  reporterPath: string;
  baseURL: string;
  timeoutMs: number;
  globalTimeoutMs?: number;
}): string {
  const baseDecl = options.baseConfigPath
    ? `import base from ${JSON.stringify(options.baseConfigPath)};`
    : "const base = {};";
  const reporterEntry = `[${JSON.stringify(options.reporterPath)}, { outputFile: ${JSON.stringify(options.verdictsPath)} }]`;
  const forcedUse = `{ baseURL: ${JSON.stringify(options.baseURL)}, trace: "off", video: "off", screenshot: "off" }`;
  return `${baseDecl}
const forcedUse = ${forcedUse};
const rawProjects = Array.isArray(base?.projects) ? base.projects : [];
const depTargets = new Set(
  rawProjects.flatMap((p) => [
    ...(Array.isArray(p?.dependencies) ? p.dependencies : []),
    ...(typeof p?.teardown === "string" ? [p.teardown] : []),
  ]),
);
const isChromium = (p) => {
  const b = p?.use?.browserName ?? p?.use?.defaultBrowserType ?? base?.use?.browserName ?? base?.use?.defaultBrowserType;
  return b === "chromium" || (b === undefined && !/firefox|webkit|safari/i.test(String(p?.name ?? "")));
};
let selectedProjects;
if (rawProjects.length > 0) {
  const candidates = rawProjects.filter(isChromium);
  const nonDep = candidates.filter((p) => !depTargets.has(p?.name));
  const pool = nonDep.length > 0 ? nonDep : candidates;
  const chosen =
    pool.find((p) => (p?.use?.browserName ?? p?.use?.defaultBrowserType) === "chromium") ??
    pool.find((p) => /chrom/i.test(String(p?.name ?? ""))) ??
    pool[0];
  if (!chosen) {
    throw new Error("No Chromium project found in Playwright config");
  }
  if ((Array.isArray(chosen.dependencies) && chosen.dependencies.length > 0) || chosen.teardown) {
    throw new Error("Dependencies/teardown must be isolated and represented explicitly; choose a fixture-only project");
  }
  selectedProjects = [{
    ...chosen,
    retries: 0,
    repeatEach: 1,
    use: { ...(base?.use ?? {}), ...(chosen?.use ?? {}), ...forcedUse },
  }];
}
export default {
  ...(base ?? {}),
  testDir: base?.testDir ?? ${JSON.stringify(options.testsDirAbs)},
  globalSetup: undefined,
  globalTeardown: undefined,
  webServer: undefined,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  repeatEach: 1,
  forbidOnly: true,
  preserveOutput: "always",
  maxFailures: 0,
  timeout: base?.timeout ?? ${options.timeoutMs},
  ${options.globalTimeoutMs !== undefined ? `globalTimeout: ${options.globalTimeoutMs},` : ""}
  outputDir: ${JSON.stringify(options.outputDir)},
  reporter: [${reporterEntry}],
  use: { ...(base?.use ?? {}), ...forcedUse },
  ...(selectedProjects !== undefined ? { projects: selectedProjects } : {}),
};
`;
}

export function buildCaseReplay(options: {
  bundleDir: string;
  runDir: string;
  meta: BundleMeta;
  metaBytes: Uint8Array;
}): {
  bundleInfo: CheckBundleInfo;
  evidenceStatus: "complete-per-page" | "incomplete";
  replay: NonNullable<ResultCaseEntry["replay"]>;
} {
  const { bundleDir, runDir, meta, metaBytes } = options;
  const bytes = meta.documents.reduce((sum, d) => sum + d.bytes, 0);
  const events = meta.documents.reduce((sum, d) => sum + d.events, 0);
  return {
    bundleInfo: {
      status: meta.status,
      bytes,
      atMs: meta.atMs,
      captureErrors: meta.captureErrors ?? [],
    },
    evidenceStatus: meta.status === "recorded" ? "complete-per-page" : "incomplete",
    replay: {
      provider: "rrweb",
      status: meta.status,
      ...(meta.atMs !== undefined ? { atMs: meta.atMs } : {}),
      documents: meta.documents.length,
      events,
      bytes,
      files: { bundle: path.relative(runDir, path.join(bundleDir, "meta.json")) },
      sha256: { bundle: hash(metaBytes) },
    },
  };
}

export async function summarizeCheckCases(
  records: readonly VerdictRecord[],
  runDir: string,
): Promise<{
  bundles: Map<string, CheckBundleInfo>;
  cases: ResultCaseEntry[];
  errors: string[];
}> {
  const bundles = new Map<string, CheckBundleInfo>();
  const cases: ResultCaseEntry[] = [];
  const errors: string[] = [];

  for (const record of records) {
    if (record.kind !== "test") continue;
    let replay: ResultCaseEntry["replay"];
    let evidenceStatus = "not-required";
    if (record.bundlePath) {
      try {
        const meta = await readBundleMeta(record.bundlePath);
        const metaBytes = await fs.readFile(path.join(record.bundlePath, "meta.json"));
        const built = buildCaseReplay({ bundleDir: record.bundlePath, runDir, meta, metaBytes });
        if (!bundles.has(record.caseId) || meta.status !== "recorded") {
          bundles.set(record.caseId, built.bundleInfo);
        }
        replay = built.replay;
        evidenceStatus = built.evidenceStatus;
      } catch (metaError) {
        errors.push(`Invalid bundle metadata for ${record.title}: ${errorMessage(metaError)}`);
      }
    }
    const outcome =
      record.status === "passed"
        ? "passed"
        : record.status === "skipped"
          ? "skipped"
          : record.status === "interrupted"
            ? "cancelled"
            : "failed";
    cases.push({
      id: record.caseId,
      title: record.title,
      outcome,
      evidenceStatus,
      ...(replay !== undefined ? { replay } : {}),
    });
  }

  return { bundles, cases, errors };
}

export function buildResultPayload(options: {
  runId: string;
  runDir: string;
  root: string;
  startedAt: string;
  finishedAt?: string;
  identity: Identity;
  testFiles: Record<string, string>;
  playwrightVersion: string;
  rrwebVersion: string;
  executionStatus: "passed" | "incomplete-or-failed" | "unverified";
  evidenceStatus?: "complete-per-page" | "incomplete";
  counts: { passed: number; failed: number; skipped: number };
  cases: ResultCaseEntry[];
}) {
  return {
    version: 1,
    id: options.runId,
    runDir: options.runDir,
    root: options.root,
    startedAt: options.startedAt,
    finishedAt: options.finishedAt ?? new Date().toISOString(),
    identity: options.identity,
    testFiles: options.testFiles,
    runtime: {
      toolkit: "0.1.0",
      node: process.version,
      playwright: options.playwrightVersion,
      rrweb: options.rrwebVersion,
      browser: "chromium",
    },
    executionStatus: options.executionStatus,
    evidenceStatus:
      options.evidenceStatus ??
      (options.cases.every((c) => c.evidenceStatus !== "incomplete")
        ? "complete-per-page"
        : "incomplete"),
    planned: options.cases.length,
    counts: options.counts,
    cases: options.cases,
    publicationStatus: "not-published",
  };
}

async function writeResult(
  options: Parameters<typeof buildResultPayload>[0],
): Promise<void> {
  await writeJSON(path.join(options.runDir, "result.json"), buildResultPayload(options));
}

/** Runs Playwright checks against an owned app server and formats the verdict contract. */
export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.check : options.capMs;
  const { root, config } = await resolveTargetConfig(options);
  const pw = resolvePlaywright(root);
  const assets = rrwebAssets();
  const runId = formatRunId();
  const runDir = inside(root, path.join(config.artifactsDir, runId));
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });

  const startedAt = new Date().toISOString();
  const identity = await gitIdentity(root);
  const baseConfigRel = config.playwrightConfig ?? (await findPlaywrightConfig(root));
  const baseConfigAbs = baseConfigRel ? inside(root, baseConfigRel) : undefined;
  const overlayDir = baseConfigAbs ? path.dirname(baseConfigAbs) : runDir;
  const overlayPath = path.join(overlayDir, `.ui-verify-${runId}.config.ts`);
  const verdictsPath = path.join(runDir, "verdicts.jsonl");
  const reporterPath = path.join(here, "capture", `reporter${ext}`);

  const errors: string[] = [];
  let runnerOutput = "";
  let runnerExitCode: number | null = null;
  let capped = false;

  const execute = async (signal?: AbortSignal) => {
    await withApp(
      {
        root,
        serve: config.serve,
        readyUrl: config.readyUrl,
        identityHeader: config.identityHeader,
        serverTimeoutMs: config.serverTimeoutMs,
        runId,
        explicitUrl: options.explicitUrl,
        signal,
      },
      async (baseURL) => {
        await fs.writeFile(
          overlayPath,
          buildOverlaySource({
            baseConfigPath: baseConfigAbs,
            testsDirAbs: inside(root, config.testsDir),
            outputDir: path.join(runDir, "playwright-output"),
            verdictsPath,
            reporterPath,
            baseURL,
            timeoutMs: config.caseTimeoutMs,
            ...(capMs !== null ? { globalTimeoutMs: capMs } : {}),
          }),
          { mode: 0o600 },
        );

        const runnerArgs = [
          pw.cliPath,
          "test",
          "--config",
          overlayPath,
          ...(options.files ?? []),
          ...(options.grep ? ["--grep", options.grep] : []),
        ];

        const runner = spawnOwned({
          command: ["node", ...runnerArgs],
          cwd: root,
          env: {
            ...process.env,
            UI_VERIFY_RUN_ID: runId,
            UI_VERIFY_RUN_DIR: runDir,
            UI_VERIFY_BASE_URL: baseURL,
            UI_VERIFY_TESTED_HEAD: identity.head ?? "",
            UI_VERIFY_TESTED_IDENTITY: JSON.stringify(identity),
            CI: "1",
            FORCE_COLOR: "0",
          },
          stdio: "pipe",
        });
        try {
          const exit = await runner.wait();
          runnerExitCode = exit.code;
          runnerOutput = runner.tail();
          if (exit.code !== 0 && exit.code !== 1) {
            errors.push(
              `Playwright runner exited with ${exit.code ?? exit.signal ?? "unknown"}`,
            );
          }
        } finally {
          await runner.stop();
        }
      },
    );
  };

  const unregisterInterruptCleanup = registerInterruptCleanup(async () => {
    await fs.rm(overlayPath, { force: true });
    await writeResult({
      runDir,
      runId,
      root,
      startedAt,
      identity,
      testFiles: {},
      playwrightVersion: pw.version,
      rrwebVersion: assets.version,
      executionStatus: "unverified",
      evidenceStatus: "incomplete",
      counts: { passed: 0, failed: 0, skipped: 0 },
      cases: [],
    });
  });

  try {
    await withCap(capMs, (signal) => execute(signal));
  } catch (error) {
    if (error instanceof CapError) {
      capped = true;
      errors.push(error.message);
    } else {
      errors.push(errorMessage(error));
    }
  } finally {
    await fs.rm(overlayPath, { force: true });
    unregisterInterruptCleanup();
  }

  if (isShuttingDown()) {
    return {
      exitCode: 2,
      runId,
      runDir,
      lines: ["RESULT interrupted"],
      text: "RESULT interrupted",
      counts: { passed: 0, failed: 0, skipped: 0 },
      identity,
      verdicts: [],
    };
  }

  const parsedVerdicts = await readVerdictsFile(verdictsPath);
  if (parsedVerdicts.missing && !capped && errors.length === 0) {
    errors.push(
      `Test runner produced no verdicts.jsonl${runnerOutput ? `:\n${runnerOutput}` : ""}`,
    );
  } else if (parsedVerdicts.missing && runnerOutput && errors.length > 0) {
    errors.push(runnerOutput);
  } else if (runnerExitCode === 1 && !capped && errors.length === 0) {
    const hasProblemVerdict = parsedVerdicts.records.some(
      (record) => record.kind === "error" || record.status !== "passed",
    );
    if (!hasProblemVerdict) {
      errors.push(runnerOutput || "Playwright runner exited with status 1");
    }
  }

  const summarized = await summarizeCheckCases(parsedVerdicts.records, runDir);
  errors.push(...summarized.errors);

  const runDirDisplay = path.relative(root, runDir) || runDir;
  const rendered = renderCheckVerdicts({
    records: parsedVerdicts.records,
    bundles: summarized.bundles,
    runDirDisplay,
    errors,
  });

  const testFiles: Record<string, string> = {};
  for (const record of parsedVerdicts.records) {
    if (record.kind !== "test" || !record.file) continue;
    const resolved = path.resolve(root, record.file);
    const rel = path.relative(root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel) || Object.hasOwn(testFiles, rel)) continue;
    testFiles[rel] = hash(await fs.readFile(resolved));
  }

  await writeResult({
    runDir,
    runId,
    root,
    startedAt,
    identity,
    testFiles,
    playwrightVersion: pw.version,
    rrwebVersion: assets.version,
    executionStatus:
      rendered.exitCode === 0
        ? "passed"
        : rendered.exitCode === 1
          ? "incomplete-or-failed"
          : "unverified",
    counts: rendered.counts,
    cases: summarized.cases,
  });

  return {
    exitCode: rendered.exitCode,
    runId,
    runDir,
    lines: rendered.lines,
    text: rendered.text,
    counts: rendered.counts,
    identity,
    verdicts: parsedVerdicts.records,
  };
}

export interface LookOptions {
  root?: string;
  configPath?: string;
  targetPath: string;
  maxLines?: number;
  explicitUrl?: string;
  capMs?: number | null;
}

export interface LookResult {
  url: string;
  grids: Array<{ name: string; rows: string | null; columns: string[] }>;
  snapshotLines: string[];
  truncatedCount: number;
  lines: string[];
  text: string;
}

/** Opens `targetPath` against the owned app server and prints its ARIA snapshot and grid summary. */
export async function runLook(options: LookOptions): Promise<LookResult> {
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.look : options.capMs;
  const maxLines = options.maxLines ?? 120;
  const { root, config } = await resolveTargetConfig(options);
  const runId = formatRunId();

  return withCap(capMs, async (signal) =>
    withApp(
      {
        root,
        serve: config.serve,
        readyUrl: config.readyUrl,
        identityHeader: config.identityHeader,
        serverTimeoutMs: config.serverTimeoutMs,
        runId,
        explicitUrl: options.explicitUrl,
        signal,
      },
      async (baseURL) => {
        const browser = await launchChromium(root);
        try {
          const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
          await page.goto(new URL(options.targetPath, baseURL).href, { waitUntil: "load" });
          let networkIdleTimedOut = false;
          try {
            await page.waitForLoadState("networkidle", { timeout: 2500 });
          } catch (error) {
            if (error instanceof Error && error.name === "TimeoutError") {
              networkIdleTimedOut = true;
            } else {
              throw error;
            }
          }
          const rawGrids: unknown = await page.evaluate(() =>
            [...document.querySelectorAll('[role="grid"]')].map((g) => ({
              name: g.getAttribute("aria-label") ?? "",
              rows: g.getAttribute("aria-rowcount"),
              columns: [...g.querySelectorAll('[role="columnheader"]')].map((h) =>
                h instanceof HTMLElement ? h.innerText.trim() : (h.textContent ?? "").trim(),
              ),
            })),
          );
          const grids: LookResult["grids"] = Array.isArray(rawGrids)
            ? rawGrids.flatMap((item) => {
                if (!isRecord(item) || typeof item.name !== "string") return [];
                const rows = typeof item.rows === "string" ? item.rows : null;
                const columns = Array.isArray(item.columns)
                  ? item.columns.filter((c): c is string => typeof c === "string")
                  : [];
                return [{ name: item.name, rows, columns }];
              })
            : [];

          const tree = (await page.locator("body").ariaSnapshot()).split("\n");
          const shown = tree.slice(0, maxLines);
          const truncatedCount = Math.max(0, tree.length - shown.length);
          const lines = [
            `PAGE ${page.url()}`,
            ...grids.map(
              (g) =>
                `GRID${g.name ? ` "${g.name}"` : ""}: ${g.rows ?? "unknown"} rows including the header; columns ${g.columns.join(", ")}.`,
            ),
            ...shown,
            ...(truncatedCount > 0
              ? [`NOTE ${truncatedCount} more lines; pass --max-lines to see them.`]
              : []),
            ...(networkIdleTimedOut
              ? ["NOTE networkidle wait timed out after 2500 ms; page may still have open requests."]
              : []),
            `RESULT 1 page, ${grids.length} ${grids.length === 1 ? "grid" : "grids"}`,
          ];
          return {
            url: page.url(),
            grids,
            snapshotLines: shown,
            truncatedCount,
            lines,
            text: lines.join("\n"),
          };
        } finally {
          await browser.close();
        }
      },
    ),
  );
}

export interface RecordOptions {
  url: string;
  outDir?: string;
  root?: string;
  configPath?: string;
  headless?: boolean;
  capMs?: number | null;
}

export interface RecordResult {
  runId: string;
  runDir?: string;
  bundleDir: string;
  url: string;
  events: number;
  documents: number;
  status: string;
  lines: string[];
  text: string;
}

/** Launches Chromium with the unmasked recorder attached and records until closed or signalled. */
export async function runRecord(options: RecordOptions): Promise<RecordResult> {
  const parsedUrl = new URL(options.url);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("record --url requires an http:// or https:// URL");
  }
  const { root, config } = await resolveTargetConfig({
    root: options.root,
    configPath: options.configPath,
    explicitUrl: options.url,
  });
  const pw = resolvePlaywright(root);
  const assets = rrwebAssets();
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.record : options.capMs;
  const runId = formatRunId();
  let runDir: string | undefined;
  let bundleDir: string;
  if (options.outDir) {
    bundleDir = path.resolve(options.outDir);
  } else {
    runDir = inside(root, path.join(config.artifactsDir, runId));
    bundleDir = path.join(runDir, "cases/manual");
  }
  const startedAt = new Date().toISOString();
  const identity = await gitIdentity(root);

  return withCap(capMs, async (signal) => {
    const browser = await launchChromium(root, {
      headless: options.headless ?? false,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    const context = await browser.newContext();
    const capture = await attachCapture(context, {
      bundleDir,
      caseId: "manual",
      runId,
      source: "manual",
      head: identity.head ?? undefined,
      testedIdentity: identity,
    });

    let disconnected = false;
    let resolveDone: (() => void) | undefined;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const finish = () => {
      resolveDone?.();
    };
    browser.once("disconnected", () => {
      disconnected = true;
      finish();
    });

    let interrupted = false;
    let finalizing = false;
    const notes: string[] = [];
    const handleInterrupt = (label: string) => {
      if (finalizing) {
        notes.push(`NOTE Finalizing recording; ignoring ${label}.`);
        return;
      }
      interrupted = true;
      finish();
    };
    const onAbort = () => handleInterrupt("abort");
    const onRecordSignal = (sig: NodeJS.Signals) => handleInterrupt(sig);
    signal.addEventListener("abort", onAbort, { once: true });
    const recordSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const sig of recordSignals) {
      process.on(sig, onRecordSignal);
    }

    const page = await context.newPage();
    const checkPagesClosed = () => {
      if (context.pages().length === 0) finish();
    };
    context.on("page", (p) => {
      p.once("close", checkPagesClosed);
    });
    page.once("close", checkPagesClosed);

    let failed = false;
    let finalMeta: BundleMeta | undefined;
    try {
      let navError: unknown;
      const gotoPromise = page.goto(parsedUrl.href).catch((error: unknown) => {
        navError = error;
      });
      await Promise.race([gotoPromise, donePromise]);
      if (navError !== undefined && !interrupted) {
        throw navError;
      }
      if (!interrupted && !disconnected) {
        await donePromise;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      finalizing = true;
      try {
        finalMeta = await capture.stop({
          skipPageEvaluate: disconnected || !browser.isConnected(),
        });
        if (!disconnected && browser.isConnected()) {
          await browser.close();
        }
        if (runDir) {
          const metaBytes = await fs.readFile(capture.metaPath);
          const built = buildCaseReplay({
            bundleDir,
            runDir,
            meta: finalMeta,
            metaBytes,
          });
          const ok = !failed && !signal.aborted && finalMeta.status === "recorded";
          await writeResult({
            runDir,
            runId,
            root,
            startedAt,
            identity,
            testFiles: {},
            playwrightVersion: pw.version,
            rrwebVersion: assets.version,
            executionStatus: ok ? "passed" : "unverified",
            counts: ok ? { passed: 1, failed: 0, skipped: 0 } : { passed: 0, failed: 1, skipped: 0 },
            cases: [
              {
                id: "manual",
                title: "manual",
                outcome: ok ? "passed" : "failed",
                evidenceStatus: built.evidenceStatus,
                replay: built.replay,
              },
            ],
          });
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        for (const sig of recordSignals) {
          process.off(sig, onRecordSignal);
        }
      }
    }

    if (!finalMeta) {
      throw new Error("Capture did not produce bundle metadata");
    }
    const totalEvents = finalMeta.documents.reduce((sum, d) => sum + d.events, 0);
    const totalBytes = finalMeta.documents.reduce((sum, d) => sum + d.bytes, 0);
    const lines = [
      ...notes,
      ...(runDir ? [`RUN ${path.relative(root, runDir) || runDir}  1 case, ${formatBytes(totalBytes)}`] : []),
      `FILE ${bundleDir}`,
      `RESULT ${finalMeta.status}: ${finalMeta.documents.length} documents, ${totalEvents} events`,
    ];
    return {
      runId,
      ...(runDir !== undefined ? { runDir } : {}),
      bundleDir,
      url: parsedUrl.href,
      events: totalEvents,
      documents: finalMeta.documents.length,
      status: finalMeta.status,
      lines,
      text: lines.join("\n"),
    };
  });
}
