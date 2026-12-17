import type { Browser, CDPSession, Page } from "@playwright/test";
import { observeReplay } from "../../src/replay.ts";
import { array, nullable, number, object, string, type Infer } from "../../src/schema.ts";
import type { Recording } from "../../src/types.ts";
import type { PageSpec } from "../../examples/deviations/corpus.ts";

// The production recorder injects the pinned rrweb bundle as a page global.
declare const rrweb: { record: { addCustomEvent: (tag: string, payload: unknown) => void } };

export const probeTag = "fidelity-probe";

export const cellRectSchema = object({
  name: string,
  /** The measured rect: the cell's `[data-fid-target]` element, or the cell itself. */
  x: number,
  y: number,
  width: number,
  height: number,
  /** Set by the page when the cell could not render on the real side. */
  error: nullable(string),
  /** First readiness check that failed on the real page (`data-fid-ready`), or null. */
  notReady: nullable(string),
  /** `currentTime` of the first video in the cell, so the gate can see it advance. */
  mediaTime: nullable(number),
});
export const pointSchema = object({ x: number, y: number });
export const probePayloadSchema = object({
  id: string,
  dpr: number,
  viewport: object({ width: number, height: number }),
  cells: array(cellRectSchema),
  /** Last real pointer position in CSS pixels, or null before the mouse moved. */
  pointer: nullable(pointSchema),
});
/** What the probe writes into the recording: only what the renderer needs. */
export const probeMarkerSchema = object({
  id: string,
  dpr: number,
  viewport: object({ width: number, height: number }),
});
export type CellRect = Infer<typeof cellRectSchema>;
export type ProbePayload = Infer<typeof probePayloadSchema>;
export type Point = Infer<typeof pointSchema>;

export interface ProbeShot {
  id: string;
  /** Node wall time when the probe marker was written. */
  wallTime: number;
  payload: ProbePayload;
  png: Buffer;
  /** Two screenshots of the frozen page were byte-identical. */
  frozenIdentical: boolean;
  /**
   * Wall-time span in which the probe itself paused and resumed videos. rrweb records
   * those as media events; the gate removes them before rendering.
   */
  mediaFreeze: { from: number; to: number; videos: number };
}

export interface Capture {
  spec: PageSpec;
  dpr: number;
  recording: Recording;
  shots: ProbeShot[];
  /** Page errors, failed requests and 4xx/5xx responses seen during capture. */
  problems: string[];
}

export const captureViewport = { width: 960, height: 720 };

/** rrweb emits a media event once the element fires `pause`/`play`; this covers the delay. */
const mediaEventSlackMs = 250;

/**
 * Pauses the page clock just ahead of its current time. The clock keeps flowing between
 * reading it and pausing it, and a busy host can pass a small margin, so the margin grows
 * on each "fast-forward to the past" refusal. Any other error, or the last refusal, throws.
 */
async function pauseClock(page: Page): Promise<void> {
  const margins = [50, 250, 1000];
  for (const [attempt, margin] of margins.entries()) {
    const fakeNow = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(fakeNow + margin);
      return;
    } catch (error) {
      const past = error instanceof Error && error.message.includes("fast-forward to the past");
      if (!past || attempt === margins.length - 1) throw error;
    }
  }
}

/**
 * Freezes the real page, writes a probe marker into the recording and screenshots it.
 * JS time stops through the page clock, CSS and WAAPI animations through the CDP
 * animation playback rate, and videos are paused and resumed around the shot. The list of
 * paused videos stays in a page-scope handle, never in the DOM, so the recorder sees no
 * mutation from the probe.
 */
async function probe(
  page: Page,
  cdp: CDPSession,
  { id, dpr }: { id: string; dpr: number },
): Promise<ProbeShot> {
  const frozenAt = Date.now();
  await pauseClock(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  const mediaFrom = Date.now();
  const paused = await page.evaluateHandle(() => {
    const list: HTMLVideoElement[] = [];
    for (const video of document.querySelectorAll("video")) {
      if (!video.paused) {
        video.pause();
        list.push(video);
      }
    }
    return list;
  });
  const wallTime = Date.now();
  const raw = await page.evaluate(
    ({ id, dpr, tag }) => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      /**
       * The cell and the open shadow roots inside it. Frame documents are left out: their
       * elements belong to another realm, so the frame signals readiness itself.
       */
      const scopes = (cell: Element): ParentNode[] => {
        const found: ParentNode[] = [cell];
        for (const element of cell.querySelectorAll("*")) {
          if (element.shadowRoot) found.push(element.shadowRoot);
        }
        return found;
      };
      const all = <T extends Element>(cell: Element, type: { new (): T; prototype: T }, selector: string): T[] =>
        scopes(cell).flatMap((scope) => [...scope.querySelectorAll(selector)].filter((e): e is T => e instanceof type));
      const uniform = (canvas: HTMLCanvasElement): boolean => {
        const scratch = document.createElement("canvas");
        scratch.width = canvas.width;
        scratch.height = canvas.height;
        const context = scratch.getContext("2d", { willReadFrequently: true });
        if (!context || !canvas.width || !canvas.height) return true;
        context.drawImage(canvas, 0, 0);
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 4; i < data.length; i += 4) {
          if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2] || data[i + 3] !== data[3]) {
            return false;
          }
        }
        return true;
      };
      const signals: unknown = Reflect.get(window, "fidelityReady");
      const readiness = (cell: Element, name: string): string | null => {
        for (const check of (cell.getAttribute("data-fid-ready") ?? "").split(/\s+/).filter(Boolean)) {
          if (check === "img") {
            for (const img of all(cell, HTMLImageElement, "img")) {
              if (!img.complete || img.naturalWidth === 0) return `image ${img.alt || img.src} not loaded`;
            }
          } else if (check.startsWith("font:")) {
            const family = check.slice(5);
            if (!document.fonts.check(`16px "${family}"`)) return `font ${family} not loaded`;
          } else if (check === "signal") {
            if (!(signals instanceof Set) || !signals.has(name)) return "page did not signal ready";
          } else if (check === "video") {
            const videos = all(cell, HTMLVideoElement, "video");
            if (!videos.length) return "no video";
            for (const video of videos) {
              if (video.readyState < 2) return `video readyState ${video.readyState}`;
            }
          } else if (check === "canvas") {
            const canvases = all(cell, HTMLCanvasElement, "canvas");
            if (!canvases.length) return "no canvas";
            for (const canvas of canvases) if (uniform(canvas)) return "canvas is one flat colour";
          } else {
            return `unknown readiness check ${check}`;
          }
        }
        return null;
      };
      const cells = [];
      for (const element of document.querySelectorAll("[data-fid-cell]")) {
        const name = element.getAttribute("data-fid-cell") ?? "";
        const rect = (element.querySelector("[data-fid-target]") ?? element).getBoundingClientRect();
        const x = Math.max(0, Math.floor(rect.left));
        const y = Math.max(0, Math.floor(rect.top));
        const right = Math.min(width, Math.ceil(rect.right));
        const bottom = Math.min(height, Math.ceil(rect.bottom));
        if (right - x < 4 || bottom - y < 4) continue;
        const video = all(element, HTMLVideoElement, "video")[0];
        cells.push({
          name,
          x,
          y,
          width: right - x,
          height: bottom - y,
          error: element.getAttribute("data-fid-error"),
          notReady: readiness(element, name),
          mediaTime: video ? video.currentTime : null,
        });
      }
      const tracked: unknown = Reflect.get(window, "fidelityPointer");
      const px: unknown = tracked instanceof Object ? Reflect.get(tracked, "x") : null;
      const py: unknown = tracked instanceof Object ? Reflect.get(tracked, "y") : null;
      const pointer =
        typeof px === "number" && typeof py === "number" && Number.isFinite(px) && Number.isFinite(py)
          ? { x: px, y: py }
          : null;
      const payload = { id, dpr, viewport: { width, height }, cells, pointer };
      // The marker carries what the renderer needs; readiness stays out of the recording.
      rrweb.record.addCustomEvent(tag, { id, dpr, viewport: payload.viewport });
      return payload;
    },
    { id, dpr, tag: probeTag },
  );
  if (!probePayloadSchema.is(raw)) throw new Error(`Probe ${id} returned an invalid payload`);
  const options = { type: "png", scale: "device", animations: "allow", caret: "hide" } as const;
  const first = await page.screenshot(options);
  const second = await page.screenshot(options);
  const videos = await paused.evaluate((list) => {
    for (const video of list) void video.play();
    return list.length;
  });
  await paused.dispose();
  const mediaTo = Date.now() + mediaEventSlackMs;
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await page.clock.resume();
  // Catch the page clock up with wall time so later documents and timers do not lag.
  await page.clock.fastForward(Math.max(1, Date.now() - frozenAt));
  return {
    id,
    wallTime,
    payload: raw,
    png: first,
    frozenIdentical: first.equals(second),
    mediaFreeze: { from: mediaFrom, to: mediaTo, videos },
  };
}

/** Records one corpus page through the production `observeReplay` capture path. */
export async function capturePage({
  browser,
  spec,
  origin,
  dpr,
}: {
  browser: Browser;
  spec: PageSpec;
  origin: string;
  dpr: number;
}): Promise<Capture> {
  const context = await browser.newContext({
    viewport: captureViewport,
    deviceScaleFactor: dpr,
    colorScheme: spec.colorScheme ?? "light",
    serviceWorkers: "block",
  });
  const problems: string[] = [];
  context.on("requestfailed", (request) => {
    problems.push(`request failed: ${request.url()} (${request.failure()?.errorText ?? "unknown"})`);
  });
  context.on("response", (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });
  try {
    // The real pointer position, kept in page scope so the recording does not change.
    await context.addInitScript(() => {
      const pointer = { x: Number.NaN, y: Number.NaN };
      window.addEventListener(
        "mousemove",
        (event) => {
          pointer.x = event.clientX;
          pointer.y = event.clientY;
        },
        { capture: true, passive: true },
      );
      Object.defineProperty(window, "fidelityPointer", { value: pointer });
    });
    // Production defaults: `{ provider: "rrweb" }` gives the 2 MB budget and masked inputs.
    const finish = await observeReplay(
      context,
      { title: `[FID-${spec.name.toUpperCase()}] fidelity corpus` },
      { provider: "rrweb" },
    );
    const page = await context.newPage();
    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    const cdp = await context.newCDPSession(page);
    await page.goto(new URL(spec.path, origin).href, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    // Installed after load so rrweb keeps the real Date.now it captured at startup.
    await page.clock.install();
    await page.waitForTimeout(300);
    const shots: ProbeShot[] = [];
    for (const step of spec.probes) {
      await step.act?.(page);
      await page.waitForTimeout(step.settleMs);
      shots.push(await probe(page, cdp, { id: step.id, dpr }));
    }
    const recording = await finish();
    return { spec, dpr, recording, shots, problems };
  } finally {
    await context.close();
  }
}
