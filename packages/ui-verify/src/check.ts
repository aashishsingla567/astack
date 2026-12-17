import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readBundleMeta, type BundleMeta } from "./bundle.ts";
import type { OverlayConfigOptions } from "./capture/overlay.ts";
import { trimErrorDetail } from "./capture/reporter.ts";
import { writeJSON } from "./fsutil.ts";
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
} from "./proc.ts";
import {
  expandCommand,
  findPlaywrightConfig,
  gitIdentity,
  inside,
  loadProjectConfig,
  parseProjectConfig,
  resolvePlaywright,
  resolveReadyUrl,
  rrwebAssets,
  type ProjectConfig,
} from "./project.ts";
import { errorMessage, parse } from "./schema.ts";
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

export function formatRunId(now = new Date()): string {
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
  let totalBytes = 0;
  const titlesByCaseId = new Map<string, string[]>();
  const duplicateIds = new Set<string>();
  const bundleProblems: string[] = [];

  const pushBlock = (text: string | undefined, headPrefix?: string) => {
    if (!text) return;
    const blockLines = trimErrorDetail(text).split("\n").filter(Boolean);
    if (blockLines.length === 0) return;
    if (headPrefix) {
      lines.push(`${headPrefix} ${blockLines[0] ?? ""}`);
      for (const extra of blockLines.slice(1)) lines.push(`    ${extra}`);
    } else {
      for (const detailLine of blockLines) lines.push(`    ${detailLine}`);
    }
  };

  for (const t of tests) {
    const existing = titlesByCaseId.get(t.caseId);
    if (existing) {
      existing.push(t.title);
      duplicateIds.add(t.caseId);
    } else {
      titlesByCaseId.set(t.caseId, [t.title]);
    }

    const bundle = options.bundles.get(t.caseId);
    if (bundle) {
      totalBytes += bundle.bytes;
      if (bundle.status === "truncated") {
        const at = bundle.atMs !== undefined ? ` at ${bundle.atMs} ms` : "";
        bundleProblems.push(`Capture bundle for ${t.title} was truncated${at}`);
      } else if (bundle.status === "error") {
        const detail = bundle.captureErrors.join("; ") || "capture error";
        bundleProblems.push(`Capture error for ${t.title}: ${detail}`);
      }
    }

    if (t.status === "passed") {
      passed++;
      lines.push(`PASS ${t.title} (${(t.durationMs / 1000).toFixed(1)} s)`);
      continue;
    }
    if (t.status === "skipped") {
      skipped++;
      lines.push(`SKIP ${t.title}`);
      pushBlock(t.error);
      continue;
    }
    if (t.status === "interrupted") {
      interrupted = true;
    }
    failed++;
    const suffix = t.status === "timedOut" ? " (timed out)" : "";
    lines.push(`FAIL ${t.title}${suffix}`);
    pushBlock(t.error);
  }

  const duplicateProblems = [...duplicateIds].map(
    (caseId) =>
      `Duplicate case id "${caseId}" shared by: ${(titlesByCaseId.get(caseId) ?? []).join(", ")}`,
  );
  const allErrors = [...runnerErrors, ...duplicateProblems, ...bundleProblems];
  if (tests.length === 0 && allErrors.length === 0) allErrors.push("no tests found");
  if (interrupted) allErrors.push("test run was interrupted");

  for (const err of allErrors) {
    pushBlock(err, "ERROR");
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

export function appTargetForConfig(options: {
  root: string;
  config: ProjectConfig;
  runId: string;
  explicitUrl?: string;
  signal?: AbortSignal;
}): AppTarget {
  return {
    root: options.root,
    serve: options.config.serve,
    readyUrl: options.config.readyUrl,
    identityHeader: options.config.identityHeader,
    serverTimeoutMs: options.config.serverTimeoutMs,
    runId: options.runId,
    ...(options.explicitUrl !== undefined ? { explicitUrl: options.explicitUrl } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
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
      let response: Response | undefined;
      try {
        response = await fetch(readyURL, {
          signal: AbortSignal.timeout(1500),
          redirect: "error",
        });
      } catch (error) {
        lastProbeError = errorMessage(error);
      }
      if (response) {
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

export async function resolveTargetConfig(options: {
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
  overlayModulePath: string;
  configOptions: OverlayConfigOptions;
}): string {
  const baseImport = options.baseConfigPath
    ? `import base from ${JSON.stringify(options.baseConfigPath)};`
    : "const base = undefined;";
  return `${baseImport}
import { buildOverlayConfig } from ${JSON.stringify(options.overlayModulePath)};
export default buildOverlayConfig(base, ${JSON.stringify(options.configOptions)});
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

const VERDICT_OUTCOME = {
  passed: "passed",
  skipped: "skipped",
  interrupted: "cancelled",
  failed: "failed",
  timedOut: "failed",
} as const satisfies Record<VerdictTestRecord["status"], string>;

const EXIT_EXECUTION_STATUS = {
  0: "passed",
  1: "incomplete-or-failed",
  2: "unverified",
} as const satisfies Record<0 | 1 | 2, "passed" | "incomplete-or-failed" | "unverified">;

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
    cases.push({
      id: record.caseId,
      title: record.title,
      outcome: VERDICT_OUTCOME[record.status],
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

export async function writeResult(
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
  const overlayModulePath = path.join(here, "capture", `overlay${ext}`);

  const errors: string[] = [];
  let runnerOutput = "";
  let runnerExitCode: number | null = null;
  let capped = false;

  const execute = async (signal?: AbortSignal) => {
    await withApp(
      appTargetForConfig({
        root,
        config,
        runId,
        explicitUrl: options.explicitUrl,
        signal,
      }),
      async (baseURL) => {
        await fs.writeFile(
          overlayPath,
          buildOverlaySource({
            baseConfigPath: baseConfigAbs,
            overlayModulePath,
            configOptions: {
              testsDirAbs: inside(root, config.testsDir),
              outputDir: path.join(runDir, "playwright-output"),
              verdictsPath,
              reporterPath,
              baseURL,
              timeoutMs: config.caseTimeoutMs,
              ...(capMs !== null ? { globalTimeoutMs: capMs } : {}),
              ...(config.playwrightProject !== undefined
                ? { playwrightProject: config.playwrightProject }
                : {}),
            },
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
          if (exit.code !== 0 && exit.code !== 1 && !signal?.aborted) {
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

  const saveResult = (extra: {
    testFiles: Record<string, string>;
    executionStatus: "passed" | "incomplete-or-failed" | "unverified";
    evidenceStatus?: "complete-per-page" | "incomplete";
    counts: { passed: number; failed: number; skipped: number };
    cases: ResultCaseEntry[];
  }) =>
    writeResult({
      runDir,
      runId,
      root,
      startedAt,
      identity,
      playwrightVersion: pw.version,
      rrwebVersion: assets.version,
      ...extra,
    });

  const unregisterInterruptCleanup = registerInterruptCleanup(async () => {
    await fs.rm(overlayPath, { force: true });
    await saveResult({
      testFiles: {},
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
  } else if (parsedVerdicts.missing && !capped && runnerOutput && errors.length > 0) {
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

  await saveResult({
    testFiles,
    executionStatus: EXIT_EXECUTION_STATUS[rendered.exitCode],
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
