import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import { hash, readJSON } from "./core.ts";
import { replayPlayerHTML } from "./replay-player.ts";
import { validateRecording } from "./replay.ts";
import { encodeClips, type Clip } from "./encode.ts";
import { frameOffsets, inactiveSpans, inactivePeriodThreshold, skipPlayMs } from "./replay-skip.ts";
import { recordedViewport } from "./rrweb-events.ts";
import type { Browser } from "@playwright/test";
import { isRecord, type Recording } from "./types.ts";

export const renderFps = 10;
// Ten minutes of output; a longer replay needs a narrower scope rather than a huge frame dump.
const maxFrames = 6000;

export interface RenderedClip {
  documentIndex: number;
  dir: string;
  frames: number;
  fps: number;
  duration: number;
  replayStart: number;
  replayEnd: number;
  skippedSeconds: number;
}

function isPlaywrightModule(
  value: unknown,
): value is { chromium: { launch: () => Promise<Browser> } } {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return false;
  }
  if (!("chromium" in value)) return false;
  const chromium = value.chromium;
  return (
    typeof chromium === "object" &&
    chromium !== null &&
    "launch" in chromium &&
    typeof chromium.launch === "function"
  );
}

/** Launches Chromium from the project's own `@playwright/test` dependency. */
export async function launchChromium(root = process.cwd()): Promise<Browser> {
  const require = createRequire(path.join(root, "package.json"));
  const mod: unknown = require("@playwright/test");
  if (!isPlaywrightModule(mod)) {
    throw new Error("Invalid @playwright/test module: missing chromium.launch");
  }
  return mod.chromium.launch();
}

/** Reads a replay file, verifying its hash when the run recorded one. */
export async function readRecording(
  file: string,
  sha256?: string,
  within?: string,
): Promise<Recording> {
  if (within && !file.startsWith(within + path.sep)) {
    throw new Error("Recording changed or leaves the bundle");
  }
  const bytes = await fs.readFile(file);
  if (bytes.length > 15_000_000) throw new Error("Recording exceeds 15MB");
  if (sha256 && hash(bytes) !== sha256) throw new Error("Replay changed after recording");
  const raw = file.endsWith(".gz") ? gunzipSync(bytes, { maxOutputLength: 15_000_000 }) : bytes;
  const parsed: unknown = JSON.parse(raw.toString());
  return validateRecording(parsed);
}

/**
 * Renders each document of a recording to numbered JPEGs.
 * Replay time is stepped explicitly so output never depends on wall-clock speed.
 */
export async function renderReplayFrames(
  browser: Browser,
  recording: Recording,
  outDir: string,
  { fps = renderFps }: { fps?: number } = {},
): Promise<RenderedClip[]> {
  validateRecording(recording);
  const html = await replayPlayerHTML();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "block",
  });
  const clips: RenderedClip[] = [];
  let frameCount = 0;
  try {
    // Serve only the packaged player; replayed pages may not reach the network.
    const playerURL = "https://replay-render.invalid/player.html#skipInactive=0";
    await context.route("**/*", (route) =>
      route.request().url().startsWith("https://replay-render.invalid/player.html")
        ? route.fulfill({ contentType: "text/html", body: html })
        : route.abort(),
    );
    const page = await context.newPage();
    // The page sizes the player from its layout; here the size is set per document.
    await page.addInitScript(() => {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    });
    await page.goto(playerURL);
    await page.addStyleTag({
      content:
        "body{max-width:none;margin:0;padding:0}body>*:not(.player-frame){display:none!important}.player-frame{border:0;border-radius:0}#playbackTools,.rr-controller{display:none!important}",
    });
    await page.setInputFiles("#file", {
      name: "replay.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(recording)),
    });
    await page.waitForFunction(() => Boolean(window.uiVerifyFilePlayer?.recording), null, {
      timeout: 30_000,
    });
    for (const [index, doc] of recording.documents.entries()) {
      const snapshot = doc.events.find((e) => e.type === 2);
      if (!snapshot) continue;
      const stamps = doc.events.map((e) => e.timestamp);
      const start = Math.min(...stamps);
      const total = Math.max(...stamps) - start;
      const viewport = recordedViewport(doc.events);
      const width = Math.max(320, Math.min(1920, viewport?.width || 1280));
      const height = Math.max(240, Math.min(1080, viewport?.height || 800));
      await page.setViewportSize({ width, height: height + 100 });
      await page.selectOption("#documents", String(index), { force: true });
      await page.evaluate(
        ({ width: w, height: h }) => {
          const player = window.uiVerifyFilePlayer?.player;
          if (!player) throw new Error("Player not initialized");
          player.$set({ width: w, height: h });
          player.triggerResize();
        },
        { width, height },
      );
      // Same first frame the player shows: after the snapshot has been applied.
      const from = Math.min(total, snapshot.timestamp - start + 1);
      const offsets = frameOffsets(doc.events, { from, to: total, fps });
      frameCount += offsets.length;
      if (frameCount > maxFrames) {
        throw new Error("Replay is too long to render; narrow the scope of the case");
      }
      const dir = path.join(outDir, `document-${index + 1}`);
      await fs.mkdir(dir, { recursive: true });
      const frame = page.locator(".rr-player__frame");
      for (const [n, offset] of offsets.entries()) {
        await page.evaluate(async (targetOffset) => {
          const player = window.uiVerifyFilePlayer?.player;
          if (!player) throw new Error("Player not initialized");
          player.getReplayer().pause(targetOffset);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        }, offset);
        await fs.writeFile(
          path.join(dir, `${String(n + 1).padStart(6, "0")}.jpg`),
          await frame.screenshot({ type: "jpeg", quality: 92, animations: "disabled" }),
        );
      }
      const skipped = inactiveSpans(doc.events, { from }).reduce((sum, [a, b]) => sum + b - a, 0);
      clips.push({
        documentIndex: index,
        dir,
        frames: offsets.length,
        fps,
        duration: offsets.length / fps,
        replayStart: from / 1000,
        replayEnd: total / 1000,
        skippedSeconds: skipped / 1000,
      });
    }
  } finally {
    await context.close();
  }
  return clips;
}

export const frameClip = (
  caseId: string,
  clip: RenderedClip,
  source: { path: string; sha256?: string },
): Clip => ({
  kind: "frames",
  caseId,
  input: ["-framerate", String(clip.fps), "-i", path.join(clip.dir, "%06d.jpg")],
  duration: clip.duration,
  details: {
    source: source.path,
    ...(source.sha256 !== undefined ? { sourceSha256: source.sha256 } : {}),
    documentIndex: clip.documentIndex,
    replayStart: clip.replayStart,
    replayEnd: clip.replayEnd,
    skippedSeconds: clip.skippedSeconds,
    frames: clip.frames,
  },
});

export const renderProvenance = {
  encoding: "H.264/yuv420p, no audio",
  processing: `rrweb replay rendered at ${renderFps} fps on a stepped replay clock, then one encode`,
  editing: `Reconstructed from the rrweb recording, not browser pixels; stretches with no user input for over ${inactivePeriodThreshold}ms are sampled over ${skipPlayMs}ms each`,
};

/** Renders a replay file or packaged run directory to one H.264 MP4. */
export async function renderVideo(
  replay: string,
  out: string,
  {
    caseId,
    browser,
    maxBytes = 8_000_000,
  }: { caseId?: string; browser: Browser; maxBytes?: number },
) {
  replay = path.resolve(replay);
  const sources: Array<{ caseId: string; label: string; file: string; sha256?: string }> = [];
  let size = { width: 1280, height: 800 };
  if ((await fs.stat(replay)).isDirectory()) {
    const rawResult = await readJSON(path.join(replay, "result.json"));
    if (!isRecord(rawResult) || !Array.isArray(rawResult.cases)) {
      throw new Error("Invalid result.json in run directory");
    }
    const rawContract = await readJSON(path.join(replay, "contract.json")).catch(() => null);
    if (
      isRecord(rawContract) &&
      isRecord(rawContract.profile) &&
      isRecord(rawContract.profile.viewport) &&
      typeof rawContract.profile.viewport.width === "number" &&
      typeof rawContract.profile.viewport.height === "number"
    ) {
      size = {
        width: rawContract.profile.viewport.width,
        height: rawContract.profile.viewport.height,
      };
    }
    for (const c of rawResult.cases) {
      if (!isRecord(c) || typeof c.id !== "string") continue;
      if (caseId && c.id !== caseId) continue;
      const eventsRelative =
        isRecord(c.replay) &&
        isRecord(c.replay.files) &&
        typeof c.replay.files.events === "string"
          ? c.replay.files.events
          : undefined;
      const file = eventsRelative ? path.resolve(replay, eventsRelative) : undefined;
      if (!file || !file.startsWith(replay + path.sep)) continue;
      const eventsSha =
        isRecord(c.replay) &&
        isRecord(c.replay.sha256) &&
        typeof c.replay.sha256.events === "string"
          ? c.replay.sha256.events
          : undefined;
      sources.push({
        caseId: c.id,
        label: typeof c.outcome === "string" ? c.outcome : "recorded",
        file,
        ...(eventsSha !== undefined ? { sha256: eventsSha } : {}),
      });
    }
    if (caseId && !sources.length) throw new Error("Case has no replay to render");
  } else {
    sources.push({ caseId: caseId ?? "REPLAY", label: "recorded", file: replay });
  }
  if (!sources.length) throw new Error("No replays to render");
  await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
  const tempDir = await fs.mkdtemp(`${path.resolve(out)}.work-`);
  try {
    const clips: Clip[] = [];
    let renderMs = 0;
    for (const source of sources) {
      const recording = await readRecording(source.file, source.sha256);
      clips.push({ kind: "card", caseId: source.caseId, lines: [source.caseId, source.label] });
      const began = Date.now();
      const rendered = await renderReplayFrames(
        browser,
        recording,
        path.join(tempDir, source.caseId),
      );
      renderMs += Date.now() - began;
      clips.push(
        ...rendered.map((clip) =>
          frameClip(source.caseId, clip, { path: source.file, sha256: source.sha256 }),
        ),
      );
    }
    const review = await encodeClips(clips, { tempDir, ...size, maxBytes });
    await fs.rename(review.candidate, path.resolve(out));
    const replaySeconds = review.mapping.reduce(
      (sum, m) => (m.kind === "replay-render" ? sum + m.replayEnd - m.replayStart : sum),
      0,
    );
    return {
      path: path.resolve(out),
      bytes: review.bytes,
      duration: review.duration,
      replaySeconds,
      renderSeconds: renderMs / 1000,
      ...renderProvenance,
      mapping: review.mapping,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
