import fs from "node:fs/promises";
import path from "node:path";
import {
  buildCaseReplay,
  bundleHarPath,
  writeResult,
  type BundleMeta,
} from "./bundle.ts";
import { attachCapture } from "./capture/attach.ts";
import { VERB_CAPS_MS, formatBytes, formatRunId, withCap } from "./proc.ts";
import {
  gitIdentity,
  inside,
  launchChromium,
  resolvePlaywright,
  resolveTargetConfig,
  rrwebAssets,
} from "./project.ts";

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
    const context = await browser.newContext({
      bypassCSP: true,
      recordHar: {
        path: bundleHarPath(bundleDir),
        content: "attach",
        mode: "full",
      },
    });
    const capture = await attachCapture(context, {
      bundleDir,
      caseId: "manual",
      runId,
      source: "manual",
      head: identity.head ?? undefined,
      testedIdentity: identity,
      bypassCSP: true,
    });

    let disconnected = false;
    const { promise: donePromise, resolve: finish } = Promise.withResolvers<void>();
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
