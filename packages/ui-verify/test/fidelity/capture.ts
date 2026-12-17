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
  x: number,
  y: number,
  width: number,
  height: number,
  /** Set by the page when the cell could not render on the real side. */
  error: nullable(string),
});
export const probePayloadSchema = object({
  id: string,
  dpr: number,
  viewport: object({ width: number, height: number }),
  cells: array(cellRectSchema),
});
export type CellRect = Infer<typeof cellRectSchema>;
export type ProbePayload = Infer<typeof probePayloadSchema>;

export interface ProbeShot {
  id: string;
  /** Node wall time when the probe marker was written. */
  wallTime: number;
  payload: ProbePayload;
  png: Buffer;
  /** Two screenshots of the frozen page were byte-identical. */
  frozenIdentical: boolean;
}

export interface Capture {
  spec: PageSpec;
  dpr: number;
  recording: Recording;
  shots: ProbeShot[];
}

export const captureViewport = { width: 960, height: 720 };

/**
 * Freezes the real page, writes a probe marker into the recording and screenshots it.
 * JS time stops through the page clock, CSS and WAAPI animations through the CDP
 * animation playback rate, and videos are paused and resumed around the shot.
 */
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

async function probe(
  page: Page,
  cdp: CDPSession,
  { id, dpr }: { id: string; dpr: number },
): Promise<ProbeShot> {
  const frozenAt = Date.now();
  await pauseClock(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  await page.evaluate(() => {
    for (const video of document.querySelectorAll("video")) {
      if (!video.paused) {
        video.dataset.fidResume = "1";
        video.pause();
      }
    }
  });
  const wallTime = Date.now();
  const raw = await page.evaluate(
    ({ id, dpr, tag }) => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const cells = [];
      for (const element of document.querySelectorAll("[data-fid-cell]")) {
        const rect = element.getBoundingClientRect();
        const x = Math.max(0, Math.floor(rect.left));
        const y = Math.max(0, Math.floor(rect.top));
        const right = Math.min(width, Math.ceil(rect.right));
        const bottom = Math.min(height, Math.ceil(rect.bottom));
        if (right - x < 4 || bottom - y < 4) continue;
        cells.push({
          name: element.getAttribute("data-fid-cell") ?? "",
          x,
          y,
          width: right - x,
          height: bottom - y,
          error: element.getAttribute("data-fid-error"),
        });
      }
      const payload = { id, dpr, viewport: { width, height }, cells };
      rrweb.record.addCustomEvent(tag, payload);
      return payload;
    },
    { id, dpr, tag: probeTag },
  );
  if (!probePayloadSchema.is(raw)) throw new Error(`Probe ${id} returned an invalid payload`);
  const options = { type: "png", scale: "device", animations: "allow", caret: "hide" } as const;
  const first = await page.screenshot(options);
  const second = await page.screenshot(options);
  await page.evaluate(() => {
    for (const video of document.querySelectorAll("video")) {
      if (video.dataset.fidResume) {
        delete video.dataset.fidResume;
        void video.play();
      }
    }
  });
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await page.clock.resume();
  // Catch the page clock up with wall time so later documents and timers do not lag.
  await page.clock.fastForward(Math.max(1, Date.now() - frozenAt));
  return { id, wallTime, payload: raw, png: first, frozenIdentical: first.equals(second) };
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
  try {
    // Production defaults: `{ provider: "rrweb" }` gives the 2 MB budget and masked inputs.
    const finish = await observeReplay(
      context,
      { title: `[FID-${spec.name.toUpperCase()}] fidelity corpus` },
      { provider: "rrweb" },
    );
    const page = await context.newPage();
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
    return { spec, dpr, recording, shots };
  } finally {
    await context.close();
  }
}
