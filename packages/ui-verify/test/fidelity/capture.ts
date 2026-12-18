import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Browser, Page, Request } from "@playwright/test";
import { bundleHarPath, readBundleAsRecording } from "../../src/bundle.ts";
import { attachCapture } from "../../src/capture/attach.ts";
import { parse, z, type Recording } from "../../src/schemas.ts";
import type { PageSpec } from "../../examples/deviations/corpus.ts";

// The production recorder injects the pinned rrweb bundle as a page global.
declare const rrweb: { record: { addCustomEvent: (tag: string, payload: unknown) => void } };

export const probeTag = "fidelity-probe";
/** Written into the recording right before a page-level `fidelityFreeze` hook runs. */
export const freezeTag = "fidelity-freeze";
/** Written into the recording right before a probe seeks the page's animations. */
export const seekTag = "fidelity-seek";
/** Written into the recording before pausing and after resuming videos during a probe. */
export const mediaFreezeTag = "fidelity-media-freeze";

export const cellRectSchema = z.strictObject({
  name: z.string(),
  /** The measured rect: the cell's `[data-fid-target]` element, or the cell itself. */
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  /** Set by the page when the cell could not render on the real side. */
  error: z.string().nullable(),
  /** First readiness check that failed on the real page (`data-fid-ready`), or null. */
  notReady: z.string().nullable(),
  /** `currentTime` of the first video in the cell, so the gate can see it advance. */
  mediaTime: z.number().nullable(),
});
export const pointSchema = z.strictObject({ x: z.number(), y: z.number() });
export const probePayloadSchema = z.strictObject({
  id: z.string(),
  dpr: z.number(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }),
  cells: z.array(cellRectSchema),
  /** Last real pointer position in CSS pixels, or null before the mouse moved. */
  pointer: pointSchema.nullable(),
});
/** What the probe writes into the recording: only what the renderer needs. */
export const probeMarkerSchema = z.strictObject({
  id: z.string(),
  dpr: z.number(),
  viewport: z.strictObject({ width: z.number(), height: z.number() }),
});
/** What the freeze marker writes before calling `window.fidelityFreeze`. */
export const freezeMarkerSchema = z.strictObject({ id: z.string() });
/** What the seek writes into the recording before it moves any animation. */
export const seekMarkerSchema = z.strictObject({ id: z.string() });
/** What the media-freeze marker writes before pausing and after resuming videos. */
export const mediaFreezeMarkerSchema = z.strictObject({
  id: z.string(),
  phase: z.enum(["start", "end"]),
});
export type CellRect = z.infer<typeof cellRectSchema>;
export type ProbePayload = z.infer<typeof probePayloadSchema>;
export type Point = z.infer<typeof pointSchema>;

export interface ProbeShot {
  id: string;
  /** Node wall time when the probe marker was written. */
  wallTime: number;
  payload: ProbePayload;
  png: Buffer;
  /** Two screenshots of the frozen page were byte-identical. */
  frozenIdentical: boolean;
  /**
   * How many videos the probe paused and resumed around the shot. The probe brackets the
   * pause/resume with `mediaFreezeTag` start and end markers so the gate removes those
   * media events by event order before rendering.
   */
  mediaFreeze: { videos: number };
  /**
   * The seek of CSS and Web Animations to `atMs` (see `probeScheduleMs`) and how many
   * animations it set, plus whether a page-level `fidelityFreeze` hook ran before it.
   * Each writes a custom marker (`freezeTag` before the hook, `seekTag` before the seek)
   * so event order separates hook writes from animation seeks without relying on clocks.
   */
  seek: { atMs: number; animations: number; freezeHook: boolean };
}

export interface Capture {
  spec: PageSpec;
  dpr: number;
  recording: Recording;
  shots: ProbeShot[];
  /** Page errors, failed requests and 4xx/5xx responses seen during capture. */
  problems: string[];
  /** Captured bundle directory (holding network.har and blobs) for fidelity rendering; caller cleans up. */
  bundleDir?: string;
}

export const captureViewport = { width: 960, height: 720 };

/** Real milliseconds the page runs after load, with the page clock installed, before the first step. */
export const startWaitMs = 300;

/**
 * The time a probe puts every CSS animation, CSS transition and Web Animation at: the
 * scheduled milliseconds since the page clock was installed, `startWaitMs` plus the
 * `settleMs` of every step up to and including this one. It is set as each animation's
 * `currentTime`, so an animation reads as if it had started when the clock was installed.
 * The document timeline is held at playback rate 0 from that point on, so no animation
 * advances or finishes with wall time, and the same probe sees the same phase on any host.
 */
export function probeScheduleMs(steps: ReadonlyArray<{ settleMs: number }>, index: number): number {
  return steps.slice(0, index + 1).reduce((sum, step) => sum + step.settleMs, startWaitMs);
}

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
 * JS time stops through the page clock and videos are paused and resumed around the shot.
 * CSS and Web Animations stay frozen through the CDP animation playback rate, which
 * `capturePage` holds at 0, and are sought to `seekMs`. A page that animates in script on
 * its own schedule (Lottie) defines page-scope `fidelityFreeze(ms)` and `fidelityResume()`;
 * the probe calls them so that animation also shows a fixed frame. The list of paused
 * videos stays in a page-scope handle, never in the DOM, so the recorder sees no mutation
 * from the probe.
 */
async function probe(
  page: Page,
  { id, dpr, seekMs }: { id: string; dpr: number; seekMs: number },
): Promise<ProbeShot> {
  const frozenAt = Date.now();
  await pauseClock(page);
  const freezeHook = await page.evaluate(
    ({ ms, id, tag }) => {
      const freeze: unknown = Reflect.get(window, "fidelityFreeze");
      if (typeof freeze !== "function") return false;
      rrweb.record.addCustomEvent(tag, { id });
      Reflect.apply(freeze, window, [ms]);
      return true;
    },
    { ms: seekMs, id, tag: freezeTag },
  );
  // Seeking changes no DOM node, so rrweb must record nothing from the seek marker to the
  // probe marker.
  const animations = await page.evaluate(({ ms, id, tag }) => {
    rrweb.record.addCustomEvent(tag, { id });
    // document.getAnimations() leaves out animations inside shadow trees.
    const found = new Set<Animation>(document.getAnimations());
    const visit = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll("*")) {
        if (!element.shadowRoot) continue;
        for (const animation of element.shadowRoot.getAnimations()) found.add(animation);
        visit(element.shadowRoot);
      }
    };
    visit(document);
    for (const animation of found) animation.currentTime = ms;
    return found.size;
  }, { ms: seekMs, id, tag: seekTag });
  const paused = await page.evaluateHandle(
    async ({ id, tag }) => {
      const list: HTMLVideoElement[] = [];
      for (const video of document.querySelectorAll("video")) {
        if (!video.paused) list.push(video);
      }
      if (list.length > 0) {
        rrweb.record.addCustomEvent(tag, { id, phase: "start" });
      }
      const waiters = list.map((video) => {
        const pausedEvent = new Promise<void>((resolve) => {
          video.addEventListener("pause", () => resolve(), { once: true });
        });
        video.pause();
        return pausedEvent;
      });
      await Promise.all(waiters);
      return list;
    },
    { id, tag: mediaFreezeTag },
  );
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
            // document.fonts.check() is true when no face matches, so look for the face itself.
            const family = check.slice(5);
            let loaded = false;
            for (const face of document.fonts) {
              if (face.family.replace(/^["']|["']$/g, "") === family && face.status === "loaded") loaded = true;
            }
            if (!loaded) return `font ${family} is not a loaded FontFace in document.fonts`;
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
  const payload = parse(probePayloadSchema, raw, `probe ${id}`);
  const options = { type: "png", scale: "device", animations: "allow", caret: "hide" } as const;
  const first = await page.screenshot(options);
  const second = await page.screenshot(options);
  const videos = await paused.evaluate(
    async (list, { id, tag }) => {
      if (list.length === 0) return 0;
      await Promise.all(
        list.map(async (video) => {
          const playedEvent = new Promise<void>((resolve) => {
            video.addEventListener("play", () => resolve(), { once: true });
          });
          await video.play();
          await playedEvent;
        }),
      );
      rrweb.record.addCustomEvent(tag, { id, phase: "end" });
      return list.length;
    },
    { id, tag: mediaFreezeTag },
  );
  await paused.dispose();
  await page.evaluate(() => {
    const resume: unknown = Reflect.get(window, "fidelityResume");
    if (typeof resume === "function") Reflect.apply(resume, window, []);
  });
  await page.clock.resume();
  // Catch the page clock up with wall time so later documents and timers do not lag.
  await page.clock.fastForward(Math.max(1, Date.now() - frozenAt));
  return {
    id,
    wallTime,
    payload,
    png: first,
    frozenIdentical: first.equals(second),
    mediaFreeze: { videos },
    seek: { atMs: seekMs, animations, freezeHook },
  };
}

/** Records one corpus page through the production `attachCapture` capture path. */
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
  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-fidelity-"));
  const context = await browser.newContext({
    viewport: captureViewport,
    deviceScaleFactor: dpr,
    colorScheme: spec.colorScheme ?? "light",
    serviceWorkers: "block",
    bypassCSP: true,
    recordHar: {
      path: bundleHarPath(bundleDir),
      content: "attach",
      mode: "full",
    },
  });
  const problems: string[] = [];
  // The frame's URL when each request started, to tell a request cut off by navigation.
  const startedOn = new WeakMap<Request, string>();
  context.on("request", (request) => startedOn.set(request, request.frame().url()));
  context.on("requestfailed", (request) => {
    const errorText = request.failure()?.errorText ?? "unknown";
    if (errorText === "net::ERR_ABORTED") {
      // Chromium aborts media range requests once it has buffered enough, and every request
      // of a document that a navigation replaced. Both are expected; any other failure is not.
      if (request.resourceType() === "media") return;
      const started = startedOn.get(request);
      if (started !== undefined && request.frame().url() !== started) return;
    }
    problems.push(`request failed: ${request.url()} (${errorText})`);
  });
  context.on("response", (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });
  let contextClosed = false;
  let keepBundle = false;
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
    // Production defaults use unmasked streamed capture up to 1 GiB compressed.
    const capture = await attachCapture(context, {
      bundleDir,
      caseId: `FID-${spec.name.toUpperCase()}`,
      bypassCSP: true,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    const cdp = await context.newCDPSession(page);
    await page.goto(new URL(spec.path, origin).href, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    // Installed after load so rrweb keeps the real Date.now it captured at startup.
    await page.clock.install();
    // CSS and Web Animations move only when a probe seeks them (see `probeScheduleMs`).
    await cdp.send("Animation.enable");
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
    await page.waitForTimeout(startWaitMs);
    const shots: ProbeShot[] = [];
    for (const [index, step] of spec.probes.entries()) {
      await step.act?.(page);
      await page.waitForTimeout(step.settleMs);
      shots.push(await probe(page, { id: step.id, dpr, seekMs: probeScheduleMs(spec.probes, index) }));
    }
    await capture.stop();
    await context.close();
    contextClosed = true;
    const recording = await readBundleAsRecording(bundleDir);
    keepBundle = true;
    return { spec, dpr, recording, shots, problems, bundleDir };
  } finally {
    if (!contextClosed) await context.close();
    if (!keepBundle) await fs.rm(bundleDir, { recursive: true, force: true });
  }
}
