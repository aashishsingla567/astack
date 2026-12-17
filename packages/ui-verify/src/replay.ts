import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  bundleDigest,
  copyBundle,
  DEFAULT_BUNDLE_MAX_BYTES,
  openBundleWriter,
  readableTimelineFromBundle,
  readBundleAsRecording,
  readBundleMeta,
  resolveBundleSource,
  writeBundleFromRecording,
  type BundleWriter,
} from "./bundle.ts";
import type { ReplayBatchPayload } from "./globals.d.ts";
import assets from "./replay-assets.ts";
import { installRecorder } from "./replay-browser.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import { boolean, errorMessage, integer, number, object, optional, string } from "./schema.ts";
import type { TestInfo } from "@playwright/test";
import {
  isRecord,
  parseIdentity,
  rrwebEventSchema,
  type Identity,
  type RecorderOptions,
  type Recording,
  type ReplayConfig,
  type ReplayDocument,
  type ReplayFiles,
  type ReplayOptions,
  type ReplaySummary,
  type RrwebEvent,
} from "./types.ts";

const dist = assets.dist;
const notice = () => fs.readFile(assets.notices, "utf8");
const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const script = async () =>
  `/*! ${await notice()} */\n${await fs.readFile(path.join(dist, "rrweb.umd.min.cjs"), "utf8")}`;

/** Validates and normalizes replay configuration from a profile or capture options. */
export function replayConfig(value: unknown): ReplayConfig | null {
  if (value === undefined) return null;
  if (!isRecord(value) || value.provider !== "rrweb" || Boolean(value.projectUrl)) {
    throw new Error("replay.provider must be rrweb; no dashboard/project URL is needed");
  }
  if (value.showInputValues !== undefined) {
    throw new Error("replay.showInputValues has been removed; recordings are always unmasked");
  }
  const maxBytes = value.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  if (
    typeof maxBytes !== "number" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 100_000 ||
    maxBytes > DEFAULT_BUNDLE_MAX_BYTES
  ) {
    throw new Error("replay.maxBytes must be 100KB-1GiB compressed per case");
  }
  return { provider: "rrweb", maxBytes };
}

/** Writes a self-contained manual browser recorder script to `outDir`. */
export async function writeRecorder(outDir: string, { testedCommit = "unknown" } = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const config: RecorderOptions = {
    recorderVersion: assets.version,
    persist: true,
    source: "manual",
    testedCommit,
  };
  const file = path.join(outDir, "recorder.js");
  await fs.writeFile(
    file,
    `${await script()}\n;(${installRecorder.toString()})(${JSON.stringify(config)});\n`,
    { mode: 0o600 },
  );
  return {
    recorder: file,
    usage:
      "Serve recorder.js from your app origin, load it only in an approved debug session, then call uiVerifyReplay.download()",
  };
}

function isRrwebEvent(value: unknown): value is RrwebEvent {
  return rrwebEventSchema.is(value);
}

const replayBatchMessageSchema = object({
  documentId: string,
  url: string,
  ndjson: string,
  count: integer,
  firstTs: optional(number),
  lastTs: optional(number),
  hasSnapshot: optional(boolean),
  hasEnd: optional(boolean),
  final: optional(boolean),
});

export interface ReplayPageLike {
  mainFrame(): unknown;
  evaluate<R>(fn: () => R): Promise<R>;
}

export interface ReplayBrowserContext {
  on(event: "page", listener: (page: ReplayPageLike) => void): unknown;
  exposeBinding(
    name: string,
    callback: (source: { page: ReplayPageLike; frame: unknown }, arg: unknown) => unknown,
  ): Promise<unknown>;
  addInitScript(script: { content: string }): Promise<unknown>;
  pages(): ReplayPageLike[];
}

export interface ObserveReplayIdentity {
  runId?: string;
  caseId?: string;
  testId?: string;
  contextId?: string;
  testedIdentity?: Identity;
  head?: string;
  bypassCSP?: boolean;
  bundle?: BundleWriter;
  bundleDir?: string;
}

/** Attaches automated unmasked streamed rrweb capture and semantic checkpoints to a Playwright context. */
export async function observeReplay(
  context: ReplayBrowserContext,
  testInfo: Pick<TestInfo, "title">,
  options: ReplayOptions | undefined,
  identity: ObserveReplayIdentity = {},
): Promise<() => Promise<Recording>> {
  const config = replayConfig(options);
  if (!config) throw new Error("replay configuration is required");
  const runId = identity.runId ?? process.env.UI_VERIFY_RUN_ID ?? "standalone";
  const caseId =
    identity.caseId ?? testInfo.title.match(/^\[([A-Z][A-Z0-9_-]+)\]/)?.[1] ?? "unlabelled";

  let ownedTempDir: string | undefined;
  const writer =
    identity.bundle ??
    (await (async () => {
      const targetDir =
        identity.bundleDir ??
        (ownedTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-")));
      return openBundleWriter(targetDir, {
        caseId,
        ...(identity.testId !== undefined ? { testId: identity.testId } : {}),
        runId,
        source: "automated",
        testedCommit: identity.head || "unknown",
        ...(identity.testedIdentity !== undefined
          ? { testedIdentity: identity.testedIdentity }
          : {}),
        recorderVersion: assets.version,
        ...(identity.bypassCSP !== undefined ? { bypassCSP: identity.bypassCSP } : {}),
        maxBytes: config.maxBytes,
      });
    })());

  const pages = new Map<ReplayPageLike, string>();
  const recordedDocPages = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  let truncated = false;

  const pageId = (page: ReplayPageLike) => {
    const existing = pages.get(page);
    if (existing) return existing;
    const assigned = `${identity.contextId ?? "context-1"}-page-${pages.size + 1}`;
    pages.set(page, assigned);
    return assigned;
  };
  context.on("page", (page) => {
    void pageId(page);
  });

  const recordFailure = async (message: string, atMs?: number) => {
    truncated = true;
    await writer.fail(message, atMs);
    return { truncated: true, ...(atMs !== undefined ? { atMs } : {}) };
  };

  await context.exposeBinding(
    "__uiVerifyReplayBatch",
    async ({ page, frame }, value: unknown) => {
      if (frame !== page.mainFrame()) {
        return { truncated };
      }
      const task = (async () => {
        const batchIssue = replayBatchMessageSchema.issue(value, "batch");
        if (batchIssue !== null || !replayBatchMessageSchema.is(value)) {
          return recordFailure(`Invalid replay batch: ${batchIssue ?? "schema mismatch"}`);
        }
        if (!/^[\da-f-]{36}$/.test(value.documentId)) {
          return recordFailure(`Invalid replay documentId: ${value.documentId}`);
        }
        const assignedPage = pageId(page);
        recordedDocPages.add(assignedPage);
        const batch: ReplayBatchPayload = value;
        try {
          const res = await writer.appendBatch({
            documentId: batch.documentId,
            pageId: assignedPage,
            url: batch.url,
            ndjson: batch.ndjson,
            count: batch.count,
            ...(batch.firstTs !== undefined ? { firstTs: batch.firstTs } : {}),
            ...(batch.lastTs !== undefined ? { lastTs: batch.lastTs } : {}),
            ...(batch.hasSnapshot !== undefined ? { hasSnapshot: batch.hasSnapshot } : {}),
            ...(batch.hasEnd !== undefined ? { hasEnd: batch.hasEnd } : {}),
            ...(batch.final ? { final: true } : {}),
          });
          if (res.truncated) truncated = true;
          return res;
        } catch (error) {
          const atMs = batch.lastTs ?? batch.firstTs ?? Date.now();
          return recordFailure(`Replay batch failed: ${errorMessage(error)}`, atMs);
        }
      })();
      inFlight.add(task);
      try {
        return await task;
      } finally {
        inFlight.delete(task);
      }
    },
  );

  const recorderOptions: RecorderOptions = {
    recorderVersion: assets.version,
    testedIdentity: identity.testedIdentity,
    source: "automated",
    runId,
    caseId,
    testedCommit: identity.head,
  };
  await context.addInitScript({
    content: `${await script()}\n;(${installRecorder.toString()})(${JSON.stringify(recorderOptions)});`,
  });

  return async () => {
    const final = await Promise.all(
      context.pages().map(async (page) => {
        try {
          return await page.evaluate(() => window.uiVerifyReplay?.stop());
        } catch (error) {
          await recordFailure(`Browser stop failed: ${errorMessage(error)}`, Date.now());
          return null;
        }
      }),
    );
    await Promise.all([...inFlight]);
    for (const doc of final) {
      if (doc?.deliveryError) {
        await recordFailure(`Browser batch delivery error: ${doc.deliveryError}`, Date.now());
      }
    }
    truncated ||= final.some((doc) => Boolean(doc?.truncated));
    const missingPages = [...pages.values()].filter((id) => !recordedDocPages.has(id));
    if (identity.bundle) {
      const meta = writer.meta();
      const documents: ReplayDocument[] = meta.documents.map((d) => ({
        documentId: d.documentId,
        ...(d.pageId !== undefined ? { pageId: d.pageId } : {}),
        url: d.url,
        events: [],
        ...(d.truncated ? { truncated: d.truncated } : {}),
      }));
      return {
        version: 1,
        provider: "rrweb",
        recorderVersion: assets.version,
        testedIdentity: identity.testedIdentity,
        runId,
        caseId,
        source: "automated",
        testedCommit: identity.head || "unknown",
        documents,
        truncated: truncated || meta.status === "truncated",
        missingPages,
        ...(meta.captureErrors?.length ? { captureErrors: meta.captureErrors } : {}),
      };
    }
    try {
      await writer.finalize({ missingPages, ...(truncated ? { truncated: true } : {}) });
      return await readBundleAsRecording(writer.dir);
    } finally {
      if (ownedTempDir) {
        await fs.rm(ownedTempDir, { recursive: true, force: true });
      }
    }
  };
}

/** Validates untrusted JSON into a typed rrweb Recording (no document or event caps). */
export function validateRecording(raw: unknown): Recording {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.provider !== "rrweb" ||
    !Array.isArray(raw.documents)
  ) {
    throw new Error("Invalid rrweb recording");
  }
  if (typeof raw.recorderVersion === "string" && raw.recorderVersion !== assets.version) {
    throw new Error(
      "Replay version mismatch; use the matching pinned rrweb version to import this recording",
    );
  }
  const documents: ReplayDocument[] = [];
  for (const doc of raw.documents) {
    if (
      !isRecord(doc) ||
      typeof doc.documentId !== "string" ||
      !Array.isArray(doc.events) ||
      !doc.events.every(isRrwebEvent)
    ) {
      throw new Error("Invalid rrweb document");
    }
    documents.push({
      documentId: doc.documentId,
      ...(typeof doc.pageId === "string" ? { pageId: doc.pageId } : {}),
      url: typeof doc.url === "string" ? doc.url : "",
      events: doc.events,
      ...(typeof doc.truncated === "boolean" ? { truncated: doc.truncated } : {}),
      ...(doc.storageError === null || typeof doc.storageError === "string"
        ? { storageError: doc.storageError }
        : {}),
    });
  }
  return {
    version: 1,
    provider: "rrweb",
    ...(typeof raw.recorderVersion === "string" ? { recorderVersion: raw.recorderVersion } : {}),
    ...(raw.testedIdentity !== undefined ? { testedIdentity: parseIdentity(raw.testedIdentity) } : {}),
    ...(typeof raw.runId === "string" ? { runId: raw.runId } : {}),
    ...(typeof raw.caseId === "string" ? { caseId: raw.caseId } : {}),
    source: typeof raw.source === "string" ? raw.source : "manual",
    ...(typeof raw.testedCommit === "string" ? { testedCommit: raw.testedCommit } : {}),
    documents,
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
    ...(Array.isArray(raw.missingPages)
      ? { missingPages: raw.missingPages.filter((p): p is string => typeof p === "string") }
      : {}),
  };
}

/** Builds a bounded 32KB text timeline of observed semantic checkpoints and gaps. */
export function readableTimeline(
  recording: Recording,
  {
    requirement,
    expected,
    outcome,
  }: { requirement?: string; expected?: string; outcome?: string } = {},
): string {
  const lines = [
    `Replay ${recording.runId || "manual"} / ${recording.caseId || "manual"}`,
    `Source: ${recording.source}; build: ${recording.testedCommit || "unknown"}; rrweb: ${recording.recorderVersion || "unknown"}`,
    ...(recording.testedIdentity?.dirty
      ? [`Local candidate; working diff: ${recording.testedIdentity.diffHash}`]
      : []),
    ...(requirement
      ? [`Requirement: ${requirement}`, `Expected: ${expected}`, `Outcome: ${outcome}`]
      : []),
    "Observed evidence follows. Missing data is unknown; a replay does not establish the code-level cause.",
  ];
  const events = recording.documents.flatMap((doc, index) =>
    doc.events.flatMap((event) =>
      isMarker(event) ? [{ doc, index, event, payload: event.data.payload }] : [],
    ),
  );
  events.sort((a, b) => a.event.timestamp - b.event.timestamp);
  const firstStamps = recording.documents.flatMap((d) =>
    d.events.slice(0, 1).map((e) => e.timestamp),
  );
  const start = firstStamps.length ? Math.min(...firstStamps) : 0;
  let used = lines.join("\n").length;
  let limited = false;
  for (const { doc, index, event, payload } of events) {
    const line = `${((event.timestamp - start) / 1000).toFixed(3)}s [${doc.pageId || `document-${index + 1}`}] ${JSON.stringify(payload)}`;
    if (used + line.length > 32_000) {
      limited = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (limited) lines.push("[Timeline limited to 32KB; inspect raw replay for remaining events.]");
  for (const [index, doc] of recording.documents.entries()) {
    if (!doc.events.some((e) => e.type === 2))
      lines.push(`[document-${index + 1}: missing full DOM snapshot]`);
    if (!doc.events.some((e) => markerKind(e) === "end"))
      lines.push(`[document-${index + 1}: final flush not observed; end may be missing]`);
    if (doc.truncated || doc.storageError)
      lines.push(`[document-${index + 1}: ${doc.storageError || "capture limit reached"}]`);
  }
  if (recording.truncated || recording.missingPages?.length) {
    lines.push(
      `[Partial recording: ${recording.truncated ? "capture limit reached; " : ""}missing pages: ${(recording.missingPages || []).join(", ")}]`,
    );
  }
  if (recording.captureErrors?.length) {
    lines.push(`[Capture errors: ${recording.captureErrors.join("; ")}]`);
  }
  return lines.join("\n") + "\n";
}

async function buildInlinePlayerHTML(
  compressed: Buffer,
  text: string,
  bundleSha256?: string,
): Promise<string> {
  const css = await fs.readFile(path.join(dist, "style.min.css"), "utf8");
  const data64 = compressed.toString("base64");
  const bundleMarker = bundleSha256 ? `\n<!-- ui-verify:bundle:${bundleSha256} -->` : "";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src about: blob:; connect-src 'none'">
<title>UI replay</title>${bundleMarker}<style>${css}\nbody{font:16px system-ui;margin:1rem;background:#f6f7f9;color:#152034}button,select,input{font:inherit;margin:.3rem;padding:.4rem}#screen{overflow:auto;background:white;border:1px solid #b9c4d4;min-height:10rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}a{color:inherit}</style>
<h1>UI replay</h1><p>Local rrweb playback. Network access is blocked. External assets, canvas and uninstrumented frames may be missing.</p>
<label>Document <select id="documents"></select></label><button id="play">Play</button><button id="pause">Pause</button><label>Seek <input id="seek" type="range" min="0" value="0" step="100"></label><output id="status">Loading…</output>
<div id="screen"></div><details open><summary>LLM-readable evidence</summary><pre id="evidence"></pre></details>
<script>${(await script()).replace(/<\/script/gi, "<\\/script")}</script>
<script>
(async()=>{const bytes=Uint8Array.from(atob('${data64}'),c=>c.charCodeAt(0));
const recording=JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
const timeline=${JSON.stringify(text).replace(/</g, "\\u003c")};document.querySelector('#evidence').textContent=timeline;
const select=document.querySelector('#documents'),screen=document.querySelector('#screen'),seek=document.querySelector('#seek'),status=document.querySelector('#status');let player;
for(const [i,doc]of recording.documents.entries()){const option=document.createElement('option');option.value=i;option.textContent=(doc.pageId||'Document '+(i+1))+' — '+doc.url;select.append(option);}
function load(){player?.pause();screen.replaceChildren();const doc=recording.documents[Number(select.value)||0];
if(!doc?.events.some(e=>e.type===2)){status.textContent='Full DOM snapshot missing';player=null;return;}
player=new rrweb.Replayer(doc.events,{root:screen,showWarning:false,showDebug:false,mouseTail:false});seek.max=player.getMetaData().totalTime;seek.value=0;player.pause(0);status.textContent=(doc.truncated?'Partial recording; ':'')+doc.events.length+' events';}
select.onchange=load;document.querySelector('#play').onclick=()=>player?.play(Number(seek.value));document.querySelector('#pause').onclick=()=>{if(player){seek.value=player.getCurrentTime();player.pause();}};seek.oninput=()=>player?.pause(Number(seek.value));load();
window.uiVerifyReplayPlayer={recording,get player(){return player;}};
})().catch(error=>{document.querySelector('#status').textContent='Cannot load replay: '+error.message;});
</script></html>`;
}

/** Writes offline bundle, `.json.gz`, `.txt`, and standalone `.html` replay artifacts. */
export async function writeReplay(
  rawRecording: unknown,
  outDir: string,
  name = "replay",
  details: { requirement?: string; expected?: string; outcome?: string; bundleDir?: string } = {},
): Promise<ReplaySummary & { files: ReplayFiles; sha256: ReplayFiles }> {
  const recording = validateRecording(rawRecording);
  if (!/^[\w-]+$/.test(name)) throw new Error("Invalid replay filename");
  await fs.mkdir(outDir, { recursive: true });
  const targetBundleDir = details.bundleDir ?? outDir;
  const bundleMeta = await writeBundleFromRecording(recording, targetBundleDir, {
    caseId: recording.caseId ?? name,
    ...(details.requirement !== undefined ? { requirement: details.requirement } : {}),
    ...(details.expected !== undefined ? { expected: details.expected } : {}),
    ...(details.outcome !== undefined ? { outcome: details.outcome } : {}),
  });
  const metaBytes = await fs.readFile(path.join(targetBundleDir, "meta.json"));
  const compressed = gzipSync(JSON.stringify(recording));
  const text = readableTimeline(recording, details);
  const html = await buildInlinePlayerHTML(compressed, text, bundleDigest(metaBytes, bundleMeta));
  await Promise.all([
    fs.writeFile(path.join(outDir, `${name}.json.gz`), compressed, { mode: 0o600 }),
    fs.writeFile(path.join(outDir, `${name}.txt`), text, { mode: 0o600 }),
    fs.writeFile(path.join(outDir, `${name}.html`), html, { mode: 0o600 }),
  ]);
  const hasSnapshots =
    recording.documents.length > 0 &&
    recording.documents.every((doc) => doc.events.some((e) => e.type === 2));
  const partial =
    Boolean(recording.truncated) ||
    Boolean(recording.missingPages?.length) ||
    recording.documents.some(
      (doc) =>
        Boolean(doc.truncated) ||
        Boolean(doc.storageError) ||
        !doc.events.some((e) => markerKind(e) === "end"),
    );
  return {
    provider: "rrweb",
    status: !hasSnapshots ? "unavailable" : partial ? "partial" : "recorded",
    documents: recording.documents.length,
    events: recording.documents.reduce((n, d) => n + d.events.length, 0),
    bytes: compressed.length,
    sha256: {
      bundle: digest(metaBytes),
      player: digest(html),
      events: digest(compressed),
      timeline: digest(text),
    },
    files: {
      bundle: "meta.json",
      player: `${name}.html`,
      events: `${name}.json.gz`,
      timeline: `${name}.txt`,
    },
  };
}

/** Reads, verifies, and stages a Playwright rrweb-replay attachment bundle or receipt. */
export async function readReplayReceipt(
  attachment: { path: string },
  runDir: string,
  expected: {
    runId: string;
    caseId: string;
    details?: { requirement?: string; expected?: string; outcome?: string };
  },
): Promise<ReplaySummary & { files: ReplayFiles; sha256: ReplayFiles }> {
  const file = await fs.realpath(attachment.path);
  const root = await fs.realpath(runDir);
  if (!file.startsWith(root + path.sep)) {
    throw new Error("Replay receipt is outside the bundle");
  }
  async function stageBundleDir(bundleDir: string): Promise<
    ReplaySummary & { files: ReplayFiles; sha256: ReplayFiles }
  > {
    const meta = await readBundleMeta(path.join(bundleDir, "meta.json"));
    if (meta.runId !== expected.runId || meta.case !== expected.caseId) {
      throw new Error("Replay receipt identity mismatch");
    }
    const caseDir = path.join(root, "cases", expected.caseId);
    const { meta: stagedMeta, metaBytes } = await copyBundle(
      bundleDir,
      caseDir,
      expected.details,
    );
    const text = await readableTimelineFromBundle(caseDir, expected.details);
    await fs.mkdir(path.join(root, "replays"), { recursive: true });
    const timelineRel = `replays/${expected.caseId}.txt`;
    await fs.writeFile(path.join(root, timelineRel), text, { mode: 0o600 });

    const totalEvents = stagedMeta.documents.reduce((n, d) => n + d.events, 0);
    const totalBytes = stagedMeta.documents.reduce((n, d) => n + d.bytes, 0);
    const bundleRel = `cases/${expected.caseId}/meta.json`;
    return {
      provider: "rrweb",
      status: stagedMeta.status,
      ...(stagedMeta.atMs !== undefined ? { atMs: stagedMeta.atMs } : {}),
      ...(stagedMeta.status === "truncated"
        ? {
            reason:
              stagedMeta.atMs !== undefined && stagedMeta.documents.some((d) => d.truncated)
                ? `Compressed capture budget exceeded at ${stagedMeta.atMs}ms`
                : "Capture truncated",
          }
        : stagedMeta.status === "error"
          ? {
              reason: stagedMeta.captureErrors?.length
                ? `Capture error: ${stagedMeta.captureErrors.join("; ")}`
                : "Capture error",
            }
          : {}),
      documents: stagedMeta.documents.length,
      events: totalEvents,
      bytes: totalBytes,
      files: {
        bundle: bundleRel,
        timeline: timelineRel,
      },
      sha256: {
        bundle: digest(metaBytes),
        timeline: digest(text),
      },
    };
  }

  const resolved = await resolveBundleSource(file);
  if (resolved.kind === "bundle") {
    return stageBundleDir(resolved.dir);
  }

  const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  if (
    isRecord(parsed) &&
    parsed.version === 1 &&
    parsed.kind === "bundle-receipt" &&
    typeof parsed.bundleDir === "string"
  ) {
    const bundleDir = await fs.realpath(parsed.bundleDir);
    if (!bundleDir.startsWith(root + path.sep)) {
      throw new Error("Replay receipt is outside the bundle");
    }
    return stageBundleDir(bundleDir);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Replay receipt identity mismatch");
  }
  const receipts = parsed.map(validateRecording);
  if (receipts.some((r) => r.runId !== expected.runId || r.caseId !== expected.caseId)) {
    throw new Error("Replay receipt identity mismatch");
  }
  const first = receipts[0];
  const recording: Recording = {
    version: 1,
    provider: "rrweb",
    runId: expected.runId,
    caseId: expected.caseId,
    source: "automated",
    testedCommit: first?.testedCommit,
    testedIdentity: first?.testedIdentity,
    recorderVersion: first?.recorderVersion,
    documents: receipts.flatMap((r) => r.documents),
    truncated: receipts.some((r) => Boolean(r.truncated)),
    missingPages: receipts.flatMap((r) => r.missingPages ?? []),
  };
  const replay = await writeReplay(recording, path.join(root, "replays"), expected.caseId, {
    ...expected.details,
    bundleDir: path.join(root, "cases", expected.caseId),
  });
  return {
    ...replay,
    files: {
      bundle: `cases/${expected.caseId}/meta.json`,
      ...(replay.files.player ? { player: `replays/${replay.files.player}` } : {}),
      ...(replay.files.events ? { events: `replays/${replay.files.events}` } : {}),
      timeline: `replays/${replay.files.timeline}`,
    },
  };
}

/** Imports an exported `.json`, `.json.gz`, or bundle recording into an offline replay directory. */
export async function importReplay(file: string, outDir: string) {
  const recording = await readBundleAsRecording(file);
  return writeReplay(recording, outDir);
}

/** Returns a compact index of per-case replay artifacts from a run result. */
export function replayIndex(result: {
  id: string;
  identity: Identity;
  executionStatus: string;
  cases: Array<{
    id: string;
    requirement?: string;
    expected?: string;
    outcome: string;
    replay?: ReplaySummary;
  }>;
}) {
  return {
    version: 1,
    runId: result.id,
    testedIdentity: result.identity,
    executionStatus: result.executionStatus,
    cases: result.cases.map((c) => ({
      caseId: c.id,
      requirement: c.requirement,
      expected: c.expected,
      outcome: c.outcome,
      replay: c.replay ?? { status: "not-configured" },
    })),
  };
}
