import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  bundleDigest,
  bundleDocumentPath,
  bundleMetaSchema,
  readBundleAsRecording,
  readBundleRecordingFromMeta,
  resolveBundleSource,
} from "./bundle.ts";
import { validateRecording } from "./replay.ts";
import { writeJSON } from "./fsutil.ts";
import { hash } from "./proc.ts";
import { parse } from "./schema.ts";
import type { Browser } from "@playwright/test";
import {
  actionPayload,
  isMarker,
  markerKind,
  recordedViewport,
  statePayload,
  type ActionPayload,
} from "./rrweb-events.ts";
import type { Recording, RrwebEvent } from "./types.ts";

interface StateCheckpoint {
  timestamp: number;
  text: string;
  bounded: boolean;
}

export interface StepFrame {
  timestamp: number;
  checkpoint: StateCheckpoint | null;
  available: boolean;
  reason?: string;
  image?: { path: string; sha256: string; bytes: number };
  viewport?: { width: number; height: number };
  renderedText?: string;
}

export interface ReplayStep {
  id: string;
  documentIndex: number;
  documentId: string;
  pageId: string | null;
  url: string;
  eventIndex: number;
  timestamp: number;
  action: ActionPayload;
  description: string;
  before: StepFrame;
  after: StepFrame;
  limitations: string[];
}

export interface ReplayStepPlan {
  version: number;
  source: string;
  runId: string | undefined;
  caseId: string | undefined;
  testedCommit: string;
  screenshotSource: string;
  selection: string;
  limitations: string[];
  totalMarkers: number;
  steps: ReplayStep[];
}

const htmlEscapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const quote = (value: unknown) => JSON.stringify(String(value ?? ""));
const escapeHTML = (value: unknown) =>
  String(value).replace(/[&<>"']/g, (c) => htmlEscapes[c] ?? c);

function actionText(payload: ActionPayload): string {
  switch (payload.kind) {
    case "navigation":
      return `Recorded page URL ${quote(payload.url)}.`;
    case "click":
      return `Clicked ${quote(payload.target)}.`;
    case "input":
      return payload.value !== undefined
        ? `Input ${quote(payload.value)} on ${quote(payload.target)}.`
        : `Input event on ${quote(payload.target)}.`;
    case "submit":
      return `Submit event on ${quote(payload.target)}.`;
    case "error":
      return `Recorded JavaScript error: ${quote(payload.message)}.`;
    case "http-error":
      return `Recorded HTTP status ${payload.status} for ${quote(payload.url)}.`;
    default: {
      const _exhaustive: never = payload;
      return _exhaustive;
    }
  }
}

function textChange(before: StateCheckpoint | null, after: StateCheckpoint | null): string {
  if (!before || !after) return "Page-text comparison unavailable: a checkpoint is missing.";
  if (before.text === after.text) return "No change between the available page-text checkpoints.";
  const a = before.text.split(" ");
  const b = after.text.split(" ");
  let start = 0;
  let end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end++;
  }
  const removed = a.slice(start, a.length - end).join(" ");
  const added = b.slice(start, b.length - end).join(" ");
  return [
    removed && `Recorded page text removed ${quote(removed)}.`,
    added && `Recorded page text added ${quote(added)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

interface IndexedEvent {
  event: RrwebEvent;
  eventIndex: number;
}

interface BoundaryEvent {
  eventIndex: number;
  timestamp: number;
  payload: ActionPayload;
}

interface StateEvent {
  timestamp: number;
  text: string;
  bounded: boolean;
}

/** Deterministic observations, not model-generated explanations or inferred causes. */
export function planReplaySteps(
  rawRecording: unknown,
  { maxSteps = 24 }: { maxSteps?: number } = {},
): ReplayStepPlan {
  const recording: Recording = validateRecording(rawRecording);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) {
    throw new Error("maxSteps must be 1-100");
  }
  const steps: Omit<ReplayStep, "id">[] = [];
  const gaps: string[] = [];
  if (recording.truncated) gaps.push("Recording reached its capture limit.");
  if (recording.missingPages?.length) {
    gaps.push(`Missing pages: ${recording.missingPages.join(", ")}.`);
  }
  for (const [documentIndex, doc] of recording.documents.entries()) {
    const events: IndexedEvent[] = doc.events
      .map((event, eventIndex) => ({ event, eventIndex }))
      .sort((a, b) => a.event.timestamp - b.event.timestamp || a.eventIndex - b.eventIndex);
    const boundaries: BoundaryEvent[] = [];
    const states: StateEvent[] = [];
    let hasEndMarker = false;
    for (const { event, eventIndex } of events) {
      if (!isMarker(event)) continue;
      const payload = event.data.payload;
      if (markerKind(event) === "end") {
        hasEndMarker = true;
      } else if (statePayload.is(payload)) {
        states.push({
          timestamp: event.timestamp,
          text: payload.text,
          bounded: Boolean(payload.bounded),
        });
      } else if (actionPayload.is(payload)) {
        boundaries.push({ eventIndex, timestamp: event.timestamp, payload });
      }
    }
    const snapshot = events.find((e) => e.event.type === 2)?.event;
    const lastTimestamp = events.at(-1)?.event.timestamp;
    const documentGaps: string[] = [];
    if (!snapshot) documentGaps.push("Full DOM snapshot missing.");
    if (!hasEndMarker) {
      documentGaps.push("Final flush not observed; later events may be missing.");
    }
    if (doc.truncated || doc.storageError) {
      documentGaps.push(doc.storageError || "Document reached its capture limit.");
    }
    if (!boundaries.length) {
      documentGaps.push("No supported action/error/navigation markers recorded.");
    }
    gaps.push(...documentGaps.map((g) => `Document ${documentIndex + 1}: ${g}`));

    const checkpoint = (time: number): StateCheckpoint | null => {
      let low = 0;
      let high = states.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const midState = states[mid];
        if (midState && midState.timestamp <= time) low = mid + 1;
        else high = mid;
      }
      const entry = states[low - 1];
      return entry
        ? { timestamp: entry.timestamp, text: entry.text, bounded: entry.bounded }
        : null;
    };

    for (const [i, boundary] of boundaries.entries()) {
      const next = boundaries[i + 1];
      const prev = boundaries[i - 1];
      const beforeTime = boundary.timestamp - 1;
      const afterTime = Math.max(
        boundary.timestamp,
        next ? next.timestamp - 1 : (lastTimestamp ?? boundary.timestamp),
      );
      const limitations = [...documentGaps];
      const sharedTimestamp =
        (next !== undefined && next.timestamp <= boundary.timestamp) ||
        prev?.timestamp === boundary.timestamp;
      if (sharedTimestamp) {
        limitations.push("Markers share a timestamp; their visual effects cannot be separated.");
      }

      const buildFrame = (timestamp: number): StepFrame => {
        const available = Boolean(snapshot) && (!snapshot || timestamp >= snapshot.timestamp) && !sharedTimestamp;
        if (available) {
          return { timestamp, checkpoint: checkpoint(timestamp), available: true };
        }
        const reason = !snapshot
          ? "Full DOM snapshot missing."
          : timestamp < snapshot.timestamp
            ? "Requested time precedes the first DOM snapshot."
            : "Marker timing is ambiguous.";
        return { timestamp, checkpoint: checkpoint(timestamp), available: false, reason };
      };

      const before = buildFrame(beforeTime);
      const after = buildFrame(afterTime);
      if (before.checkpoint?.bounded || after.checkpoint?.bounded) {
        limitations.push("Page-text checkpoint was limited to 2,000 characters.");
      }
      steps.push({
        documentIndex,
        documentId: doc.documentId,
        pageId: doc.pageId ?? null,
        url: doc.url ?? "",
        eventIndex: boundary.eventIndex,
        timestamp: boundary.timestamp,
        action: boundary.payload,
        description: `${actionText(boundary.payload)} ${textChange(before.checkpoint, after.checkpoint)}`,
        before,
        after,
        limitations,
      });
    }
  }

  steps.sort(
    (a, b) =>
      a.timestamp - b.timestamp || a.documentIndex - b.documentIndex || a.eventIndex - b.eventIndex,
  );
  const selected: ReplayStep[] = steps
    .slice(0, maxSteps)
    .map((s, i) => ({ id: `step-${String(i + 1).padStart(3, "0")}`, ...s }));
  if (steps.length > maxSteps) {
    gaps.push(`Step limit: showing ${maxSteps} of ${steps.length} markers.`);
  }
  return {
    version: 1,
    source: recording.source ?? "manual",
    runId: recording.runId,
    caseId: recording.caseId,
    testedCommit: recording.testedCommit ?? "unknown",
    screenshotSource: "rrweb reconstruction; not original browser pixels",
    selection:
      "Navigation, click, input, submit and error markers. Before = marker minus 1ms. After = the last millisecond before the next marker in the same document, or the last retained event. Page text comes from recorded checkpoints, whose timestamps are retained separately. Temporal proximity does not establish causality.",
    limitations: [
      ...gaps,
      "Network disabled. External assets, canvas, uninstrumented frames and other uncaptured visual state may be missing.",
    ],
    totalMarkers: steps.length,
    steps: selected,
  };
}

/** Generates deterministic before/after screenshots, `steps.md`, `steps.json`, and `index.html`. */
export async function writeReplaySteps(
  eventsFile: string,
  playerFile: string,
  outDir: string,
  {
    browser,
    maxSteps,
    details = {},
  }: { browser?: Browser; maxSteps?: number; details?: Record<string, unknown> } = {},
) {
  if (!browser) throw new Error("Replay screenshots require the project's Playwright browser");
  const resolved = await resolveBundleSource(eventsFile);
  const html = await fs.readFile(playerFile, "utf8");
  const embedded = html.match(/atob\('([A-Za-z0-9+/=]+)'\)/)?.[1];
  if (!embedded && !html.includes("uiVerifyFilePlayer")) {
    throw new Error("Player and recording data differ");
  }
  let recording: Recording;
  let recordingSha256: string;
  let bundleUploadPaths: string[] | undefined;
  if (resolved.kind === "bundle") {
    const recordingBytes = await fs.readFile(resolved.metaPath);
    const meta = parse(
      bundleMetaSchema,
      JSON.parse(recordingBytes.toString("utf8")),
      "bundle meta.json",
    );
    recording = await readBundleRecordingFromMeta(resolved.dir, meta);
    recordingSha256 = bundleDigest(recordingBytes, meta);
    bundleUploadPaths = [
      resolved.metaPath,
      ...meta.documents.map((doc) => bundleDocumentPath(resolved.dir, doc.n)),
    ];
    if (embedded) {
      const playerBundleSha = html.match(/<!-- ui-verify:bundle:([a-f0-9]{64}) -->/)?.[1];
      if (playerBundleSha !== recordingSha256) {
        throw new Error("Player and recording data differ");
      }
      const embeddedRecording = validateRecording(
        JSON.parse(gunzipSync(Buffer.from(embedded, "base64")).toString("utf8")),
      );
      if (
        embeddedRecording.documents.length !== recording.documents.length ||
        embeddedRecording.documents.some((doc, idx) => {
          const expectedDoc = recording.documents[idx];
          return (
            !expectedDoc ||
            doc.documentId !== expectedDoc.documentId ||
            (doc.url ?? "") !== (expectedDoc.url ?? "") ||
            hash(JSON.stringify(doc.events)) !== hash(JSON.stringify(expectedDoc.events))
          );
        })
      ) {
        throw new Error("Player and recording data differ");
      }
    }
  } else {
    recording = await readBundleAsRecording(resolved.filePath);
    recordingSha256 = hash(await fs.readFile(resolved.filePath));
    if (embedded && hash(Buffer.from(embedded, "base64")) !== recordingSha256) {
      throw new Error("Player and recording data differ");
    }
  }
  const report = {
    ...planReplaySteps(recording, { maxSteps }),
    context: details,
    recordingSha256,
  };
  await fs.mkdir(outDir, { recursive: true });
  if ((await fs.readdir(outDir)).length) throw new Error("Step evidence directory must be empty");
  await fs.mkdir(path.join(outDir, "screenshots"));

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "block",
  });
  try {
    // Serve only the packaged player. All replay resource requests are denied.
    const playerURL = "https://replay-evidence.invalid/player.html";
    await context.route("**/*", (route) =>
      route.request().url() === playerURL
        ? route.fulfill({ contentType: "text/html", body: html })
        : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(playerURL);
    const hasFilePlayer = await page.evaluate(() => Boolean(window.uiVerifyFilePlayer));
    if (hasFilePlayer) {
      const uploadAndWait = async (files: string | string[]) => {
        await page.setInputFiles("#file", files);
        await page.waitForFunction(
          () => {
            const statusText = document.querySelector("#status")?.textContent ?? "";
            if (statusText.startsWith("Cannot load replay:")) {
              throw new Error(statusText);
            }
            const loaded = window.uiVerifyFilePlayer?.recording;
            if (!loaded) return false;
            const firstHasSnapshot = loaded.documents[0]?.events.some((e) => e.type === 2) ?? false;
            return !firstHasSnapshot || Boolean(window.uiVerifyFilePlayer?.player);
          },
          null,
          { timeout: 10_000 },
        );
      };
      if (bundleUploadPaths && recording.documents.length > 0) {
        await uploadAndWait(bundleUploadPaths);
      } else if (!bundleUploadPaths) {
        const tempUploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-steps-upload-"));
        try {
          const uploadPath = path.join(tempUploadDir, "replay.json");
          await fs.writeFile(uploadPath, JSON.stringify(recording), { mode: 0o600 });
          await uploadAndWait(uploadPath);
        } finally {
          await fs.rm(tempUploadDir, { recursive: true, force: true });
        }
      }
    } else {
      await page.waitForFunction(() => Boolean(window.uiVerifyReplayPlayer), null, {
        timeout: 10_000,
      });
    }
    await page.addStyleTag({
      content: hasFilePlayer
        ? "#screen{overflow:visible;border:0}body{margin:0}body>*:not(.player-frame){display:none!important}.player-frame{border:0;border-radius:0}#empty,#playbackTools,.rr-controller{display:none!important}"
        : "#screen{overflow:visible;border:0}body{margin:0}body>*:not(#screen){display:none!important}",
    });
    let imageBytes = 0;
    for (const step of report.steps) {
      const doc = recording.documents[step.documentIndex];
      if (!doc) throw new Error(`Missing document ${step.documentIndex}`);
      const viewport = recordedViewport(doc.events);
      const width = Math.max(320, Math.min(1920, viewport?.width || 1280));
      const height = Math.max(240, Math.min(1080, viewport?.height || 800));
      await page.setViewportSize({ width: width + 64, height: height + 200 });
      await page.selectOption("#documents", String(step.documentIndex), { force: true });
      for (const [phase, frame] of [
        ["before", step.before],
        ["after", step.after],
      ] as const) {
        if (!frame.available) continue;
        const view = await page.evaluate(
          async ({ timestamp }: { timestamp: number }) => {
            const player =
              window.uiVerifyReplayPlayer?.player ??
              window.uiVerifyFilePlayer?.player?.getReplayer();
            if (!player) {
              return { width: undefined, height: undefined, rendered: false, text: "" };
            }
            const start = player.getMetaData().startTime;
            player.pause(timestamp - start);
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
            const iframe = document.querySelector<HTMLIFrameElement>("#screen iframe");
            return {
              width: iframe?.width,
              height: iframe?.height,
              rendered: Boolean(iframe?.contentDocument?.body),
              text: iframe?.contentDocument?.body?.innerText?.slice(0, 2000) ?? "",
            };
          },
          { timestamp: frame.timestamp },
        );
        if (!view.rendered) throw new Error(`Replay frame unavailable for ${step.id} ${phase}`);
        const relative = `screenshots/${step.id}-${phase}.png`;
        const iframe = page.locator("#screen iframe");
        const bounds = await iframe.boundingBox();
        if (!bounds) throw new Error(`Replay iframe bounds unavailable for ${step.id} ${phase}`);
        const image = await page.screenshot({
          clip: {
            x: bounds.x,
            y: bounds.y,
            width: Math.min(width, bounds.width),
            height: Math.min(height, bounds.height),
          },
          timeout: 10_000,
        });
        if (imageBytes + image.length > 16_000_000) {
          frame.available = false;
          frame.reason = "Screenshot bundle reached its 16MB limit.";
          continue;
        }
        imageBytes += image.length;
        await fs.writeFile(path.join(outDir, relative), image);
        frame.image = { path: relative, sha256: hash(image), bytes: image.length };
        frame.viewport = {
          width: Math.min(width, bounds.width),
          height: Math.min(height, bounds.height),
        };
        frame.renderedText = view.text;
        if (Number(view.width) > width || Number(view.height) > height) {
          step.limitations.push("Screenshot cropped to the 1920x1080 viewport limit.");
        }
      }
    }
  } finally {
    await context.close();
  }

  await writeJSON(path.join(outDir, "steps.json"), report);
  const intro = `Source: ${report.source}; build: ${report.testedCommit}; recording SHA-256: ${report.recordingSha256}.\n${Object.entries(
    details,
  )
    .map(([key, value]) => `${key}: ${value}`)
    .join(
      "\n",
    )}\nScreenshots: ${report.screenshotSource}.\n${report.selection}\n${report.limitations.join("\n")}`;
  const time = (t: number) => new Date(t).toISOString();
  const markdown =
    `# Replay step evidence\n\n${intro}\n\n` +
    report.steps
      .map(
        (s) =>
          `## ${s.id}\n\n${s.description}\n\nDocument ${s.documentIndex + 1}, event ${s.eventIndex}, ${time(s.timestamp)}.\n${s.limitations.join("\n")}\n\n` +
          ([
            ["before", s.before],
            ["after", s.after],
          ] as const)
            .map(
              ([phase, frame]) =>
                `${phase}: ${time(frame.timestamp)}. Checkpoint: ${frame.checkpoint ? time(frame.checkpoint.timestamp) : "unavailable"}.\n\n${frame.image ? `![${phase} reconstructed frame](${frame.image.path})` : `Screenshot unavailable: ${frame.reason}`}\n`,
            )
            .join("\n"),
      )
      .join("\n");
  await fs.writeFile(path.join(outDir, "steps.md"), markdown);

  const cards = report.steps
    .map(
      (s) =>
        `<article><h2>${escapeHTML(s.id)}</h2><p>${escapeHTML(s.description)}</p><small>Document ${s.documentIndex + 1} · event ${s.eventIndex} · ${time(s.timestamp)}</small><p>${escapeHTML(s.limitations.join(" "))}</p><div class="pair">` +
        ([
          ["before", s.before],
          ["after", s.after],
        ] as const)
          .map(
            ([phase, frame]) =>
              `<figure><figcaption>${phase} · ${time(frame.timestamp)}</figcaption>${frame.image ? `<img loading="lazy" alt="${phase} reconstructed frame" src="${frame.image.path}">` : `<p>${escapeHTML(frame.reason)}</p>`}</figure>`,
          )
          .join("") +
        "</div></article>",
    )
    .join("");
  await fs.writeFile(
    path.join(outDir, "index.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"><title>Replay step evidence</title><style>body{overflow-wrap:anywhere;font:16px system-ui;margin:2rem auto;padding:0 1rem;max-width:1300px;color:#172033;background:#f5f6f8}article{background:white;padding:1rem;margin:1rem 0;border:1px solid #ccd3dc;border-radius:8px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:1rem}figure{margin:0;min-width:0}img{box-sizing:border-box;width:100%;border:1px solid #ccd3dc}small,figcaption{color:#4d5768}pre{white-space:pre-wrap}@media(max-width:700px){.pair{grid-template-columns:1fr}}</style><h1>Replay step evidence</h1><pre>${escapeHTML(intro)}</pre>${cards}</html>`,
  );

  const files: Array<{ path: string; sha256: string; bytes: number }> = [];
  const relativePaths = [
    "steps.json",
    "steps.md",
    "index.html",
    ...report.steps.flatMap((s) =>
      [s.before.image?.path, s.after.image?.path].filter((p): p is string => typeof p === "string"),
    ),
  ];
  for (const relative of relativePaths) {
    const data = await fs.readFile(path.join(outDir, relative));
    files.push({ path: relative, sha256: hash(data), bytes: data.length });
  }
  return {
    steps: report.steps.length,
    totalMarkers: report.totalMarkers,
    recordingSha256: report.recordingSha256,
    files,
  };
}
