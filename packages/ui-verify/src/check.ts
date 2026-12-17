import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCaseReplay,
  buildResultPayload,
  readBundleMeta,
  writeResult,
  type CheckBundleInfo,
} from "./bundle.ts";
import type { OverlayConfigOptions } from "./capture/overlay.ts";
import { trimErrorDetail } from "./capture/reporter.ts";
import {
  CapError,
  VERB_CAPS_MS,
  formatBytes,
  formatRunId,
  hash,
  isErrnoCode,
  registerInterruptCleanup,
  spawnOwned,
  withCap,
} from "./proc.ts";
import {
  appTargetForConfig,
  findPlaywrightConfig,
  gitIdentity,
  inside,
  resolvePlaywright,
  resolveTargetConfig,
  rrwebAssets,
  withApp,
} from "./project.ts";
import {
  parse,
  verdictRecordSchema,
  type Identity,
  type ResultCaseEntry,
  type VerdictRecord,
  type VerdictTestRecord,
} from "./schemas.ts";
import { errorMessage } from "./util.ts";

export { buildResultPayload, type CheckBundleInfo };

const here = path.dirname(fileURLToPath(import.meta.url));
const ext = path.extname(fileURLToPath(import.meta.url));

export interface RenderedVerdicts {
  exitCode: 0 | 1 | 2;
  lines: string[];
  text: string;
  counts: { passed: number; failed: number; skipped: number };
}

export type { ResultCaseEntry };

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

export function createInterruptibleResultSaver<T>(save: (data: T) => Promise<void>): {
  markInterrupted: () => void;
  saveFinal: (data: T) => Promise<void>;
  saveInterrupted: (data: T) => Promise<void>;
} {
  let interrupted = false;
  let inFlight: Promise<void> | undefined;

  return {
    markInterrupted() {
      interrupted = true;
    },
    saveFinal(data) {
      if (interrupted) return Promise.resolve();
      const next = save(data);
      inFlight = next;
      return next;
    },
    saveInterrupted(data) {
      interrupted = true;
      const run = () => save(data);
      const next = inFlight ? inFlight.then(run, run) : run();
      inFlight = next;
      return next;
    },
  };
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

  const resultSaver = createInterruptibleResultSaver(saveResult);
  const unregisterInterruptCleanup = registerInterruptCleanup(async () => {
    resultSaver.markInterrupted();
    await fs.rm(overlayPath, { force: true });
    await resultSaver.saveInterrupted({
      testFiles: {},
      executionStatus: "unverified",
      evidenceStatus: "incomplete",
      counts: { passed: 0, failed: 0, skipped: 0 },
      cases: [],
    });
  });

  try {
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

    await resultSaver.saveFinal({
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
  } finally {
    unregisterInterruptCleanup();
  }
}
