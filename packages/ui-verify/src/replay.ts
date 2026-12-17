import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  bundleDigest,
  writeBundleFromRecording,
} from "./bundle.ts";
import { rrwebAssets } from "./project.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  isRecord,
  parseIdentity,
  rrwebEventSchema,
  type Identity,
  type Recording,
  type ReplayDocument,
  type ReplayFiles,
  type ReplaySummary,
  type RrwebEvent,
} from "./types.ts";

export {
  observeReplay,
  replayConfig,
  type ObserveReplayIdentity,
  type ReplayBrowserContext,
  type ReplayPageLike,
} from "./capture/attach.ts";

const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

async function script(): Promise<string> {
  const assets = rrwebAssets();
  const notices = await fs.readFile(assets.notices, "utf8");
  const umd = await fs.readFile(assets.scriptPath, "utf8");
  return `/*! ${notices} */\n${umd}`;
}

function isRrwebEvent(value: unknown): value is RrwebEvent {
  return rrwebEventSchema.is(value);
}

/** Validates untrusted JSON into a typed rrweb Recording (no document or event caps). */
export function validateRecording(raw: unknown): Recording {
  const assets = rrwebAssets();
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
  const assets = rrwebAssets();
  const css = await fs.readFile(assets.stylePath, "utf8");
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
