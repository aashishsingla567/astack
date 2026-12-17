import fs from "node:fs/promises";
import path from "node:path";
import type { Browser } from "@playwright/test";
import assets from "../../src/replay-assets.ts";
import { recordedViewport } from "../../src/rrweb-events.ts";
import type { RrwebEvent } from "../../src/types.ts";

// The pinned rrweb bundle, loaded as a page global by the render page below.
declare const rrweb: {
  Replayer: new (
    events: RrwebEvent[],
    config: {
      root: Element;
      showWarning: boolean;
      showDebug: boolean;
      mouseTail: boolean;
      skipInactive: boolean;
      UNSAFE_replayCanvas: boolean;
    },
  ) => {
    pause: (offset?: number) => void;
    getMetaData: () => { startTime: number; totalTime: number };
    iframe: HTMLIFrameElement;
  };
};

/**
 * Every setting the exact-offset renderer can change. The defaults mirror what the
 * production renderers do today, so the gate measures the replays users get. A later
 * change that improves rendering flips one field here and in production together.
 */
export interface RenderOptions {
  /** "abort": every request except the render page fails (render-video.ts:93-97, replay-steps.ts:318-322). */
  network: "abort";
  /** rrweb `UNSAFE_replayCanvas`; neither player passes it, so it is off (replay-player.ts:54, replay.ts:339). */
  replayCanvas: boolean;
  /** No asset store exists; recorded http(s) assets cannot load and data:/blob: URLs were emptied at capture (replay-browser.ts:27-34, 168-178). */
  assets: "none";
  /** "fixed-1": contexts are created without deviceScaleFactor (render-video.ts:84-87, replay-steps.ts:311-314). "recorded" renders at the probe's DPR. */
  dpr: "fixed-1" | "recorded";
  /** Viewport from the first Meta event, clamped to 320-1920 x 240-1080 (render-video.ts:127-128). */
  viewportClamp: boolean;
  /** Settle after a seek: two animation frames (render-video.ts:151-158, replay-steps.ts:353-356). */
  settle: "double-raf";
  /** Screenshot animation mode of the MP4 path (render-video.ts:161). */
  screenshotAnimations: "disabled" | "allow";
  /** The players draw rrweb's fake cursor without a trail (replay-player.ts:54, replay.ts:339). */
  mouseTail: boolean;
}

export const productionRenderOptions = {
  network: "abort",
  replayCanvas: false,
  assets: "none",
  dpr: "fixed-1",
  viewportClamp: true,
  settle: "double-raf",
  screenshotAnimations: "disabled",
  mouseTail: false,
} as const satisfies RenderOptions;
// Not mirrored: production writes JPEG q92 frames (render-video.ts:161). The gate needs
// lossless PNG to compare pixels, so JPEG loss is outside this measurement.

export interface Renderer {
  /** DPR the frames are rendered at. */
  dpr: number;
  /** Renders the replay at an absolute recording timestamp and returns a PNG of the replay viewport. */
  shotAt: (timestamp: number) => Promise<Buffer>;
  /** Hides one cell in the replayed document and screenshots it without seeking (negative control only). */
  shotWithHiddenCell: (name: string) => Promise<Buffer>;
  close: () => Promise<void>;
}

const renderURL = "https://fidelity-render.invalid/render.html";

/** Opens an rrweb Replayer for one recorded document at exact offsets. */
export async function openRenderer({
  browser,
  events,
  recordedDpr,
  options = productionRenderOptions,
}: {
  browser: Browser;
  events: RrwebEvent[];
  recordedDpr: number;
  options?: RenderOptions;
}): Promise<Renderer> {
  const recorded = recordedViewport(events) ?? { width: 1280, height: 800 };
  const viewport = options.viewportClamp
    ? {
        width: Math.max(320, Math.min(1920, recorded.width)),
        height: Math.max(240, Math.min(1080, recorded.height)),
      }
    : recorded;
  const dpr = options.dpr === "recorded" ? recordedDpr : 1;
  const script = await fs.readFile(path.join(assets.dist, "rrweb.umd.min.cjs"), "utf8");
  const css = await fs.readFile(path.join(assets.dist, "style.min.css"), "utf8");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
html,body{margin:0;padding:0;background:#ffffff}#root{position:absolute;left:0;top:0}.replayer-wrapper iframe{border:0;display:block}</style></head>
<body><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: dpr,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    route.request().url() === renderURL
      ? route.fulfill({ contentType: "text/html", body: html })
      : route.abort(),
  );
  const page = await context.newPage();
  await page.goto(renderURL);
  await page.evaluate(
    ({ events, replayCanvas, mouseTail }) => {
      const root = document.getElementById("root");
      if (!root) throw new Error("render root missing");
      const replayer = new rrweb.Replayer(events, {
        root,
        showWarning: false,
        showDebug: false,
        mouseTail,
        skipInactive: false,
        UNSAFE_replayCanvas: replayCanvas,
      });
      Object.assign(window, { fidelityReplayer: replayer });
    },
    { events, replayCanvas: options.replayCanvas, mouseTail: options.mouseTail },
  );
  const shot = () =>
    page.screenshot({
      type: "png",
      scale: "device",
      caret: "hide",
      animations: options.screenshotAnimations,
      clip: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    });
  return {
    dpr,
    async shotAt(timestamp) {
      await page.evaluate(async (target) => {
        const replayer: unknown = Reflect.get(window, "fidelityReplayer");
        if (!(replayer instanceof rrweb.Replayer)) throw new Error("replayer missing");
        replayer.pause(Math.max(0, target - replayer.getMetaData().startTime));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, timestamp);
      return shot();
    },
    async shotWithHiddenCell(name) {
      await page.evaluate((cell) => {
        const replayer: unknown = Reflect.get(window, "fidelityReplayer");
        if (!(replayer instanceof rrweb.Replayer)) throw new Error("replayer missing");
        const doc = replayer.iframe.contentDocument;
        if (!doc) throw new Error("replay document missing");
        const style = doc.createElement("style");
        style.textContent = `[data-fid-cell="${cell}"]{visibility:hidden!important}`;
        doc.head.append(style);
      }, name);
      return shot();
    },
    close: () => context.close(),
  };
}
