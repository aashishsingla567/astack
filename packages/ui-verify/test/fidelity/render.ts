import fs from "node:fs/promises";
import path from "node:path";
import type { Browser } from "@playwright/test";
import assets from "../../src/replay-assets.ts";
import { recordedViewport } from "../../src/rrweb-events.ts";
import type { RrwebEvent } from "../../src/types.ts";
import type { Point } from "./capture.ts";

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
 * The Content-Security-Policy of the production player page (src/replay-player.ts:24),
 * which the MP4 path loads. The gate checks that the player still sends exactly this.
 */
export const playerCSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src about: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * Every setting the exact-offset renderer can change. The defaults mirror the MP4 path
 * (src/render-video.ts), so the gate measures the replays users watch. Step screenshots
 * (src/replay-steps.ts:372) differ in one setting: they use Playwright's default
 * `animations: "allow"`, so verdicts of CSS animation cells do not carry over to them.
 * A later change that improves rendering flips one field here and in production together.
 */
export interface RenderOptions {
  /** "abort": every request except the render page fails (render-video.ts:93-97, replay-steps.ts:318-322). */
  network: "abort";
  /** The render page sends the player's CSP (`playerCSP`, replay-player.ts:24). */
  csp: "player";
  /** rrweb `UNSAFE_replayCanvas`; neither player passes it, so it is off (replay-player.ts:54, replay.ts:339). */
  replayCanvas: boolean;
  /**
   * No asset store exists, so recorded http(s) assets cannot load. At capture, `sanitize()`
   * (replay-browser.ts:168-178) rewrites only the href, src, action, formaction, poster and
   * data keys to origin + path, which empties data: and blob: URLs there. data: URLs in
   * srcset, inline style and inlined stylesheet text are kept.
   */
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
  /**
   * The fake cursor is hidden in pixel shots, so it cannot count as a content difference.
   * Its position is compared with the real pointer as a separate row instead.
   */
  cursorInPixels: "hidden";
}

export const productionRenderOptions = {
  network: "abort",
  csp: "player",
  replayCanvas: false,
  assets: "none",
  dpr: "fixed-1",
  viewportClamp: true,
  settle: "double-raf",
  screenshotAnimations: "disabled",
  mouseTail: false,
  cursorInPixels: "hidden",
} as const satisfies RenderOptions;
// Not mirrored: production writes JPEG q92 frames (render-video.ts:161) through
// rrweb-player's wrapper. The gate needs lossless PNG to compare pixels and a bare
// Replayer for exact seeks, so JPEG loss and the player chrome are outside this measurement.

/** A change made inside the replayed document, for the negative controls only. */
export type ReplayEdit =
  | { kind: "hide"; selector: string }
  | { kind: "value"; selector: string; value: string }
  | { kind: "select-index"; selector: string; index: number }
  | { kind: "style"; selector: string; css: string };

export interface Renderer {
  /** DPR the frames are rendered at. */
  dpr: number;
  /** Renders the replay at an absolute recording timestamp and returns a PNG of the replay viewport. */
  shotAt: (timestamp: number) => Promise<Buffer>;
  /** Where rrweb's fake cursor is, in CSS pixels of the replay viewport, or null when it has none. */
  cursor: () => Promise<Point | null>;
  /** Applies edits inside the replayed document and screenshots it without seeking (negative controls only). */
  shotWithEdits: (edits: ReplayEdit[]) => Promise<Buffer>;
  close: () => Promise<void>;
}

/** The DPR a renderer with these options draws a recording made at `recordedDpr` at. */
export const renderDpr = (options: RenderOptions, recordedDpr: number): number =>
  options.dpr === "recorded" ? recordedDpr : 1;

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
  const dpr = renderDpr(options, recordedDpr);
  const script = await fs.readFile(path.join(assets.dist, "rrweb.umd.min.cjs"), "utf8");
  const css = await fs.readFile(path.join(assets.dist, "style.min.css"), "utf8");
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${playerCSP}"><style>${css}
html,body{margin:0;padding:0;background:#ffffff}#root{position:absolute;left:0;top:0}.replayer-wrapper iframe{border:0;display:block}
.replayer-mouse,.replayer-mouse-tail{visibility:hidden!important}</style></head>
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
    cursor: () =>
      page.evaluate(() => {
        const mouse = document.querySelector(".replayer-mouse");
        if (!(mouse instanceof HTMLElement) || !mouse.style.left || !mouse.style.top) return null;
        const x = Number.parseFloat(mouse.style.left);
        const y = Number.parseFloat(mouse.style.top);
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      }),
    async shotWithEdits(edits) {
      await page.evaluate((list) => {
        const replayer: unknown = Reflect.get(window, "fidelityReplayer");
        if (!(replayer instanceof rrweb.Replayer)) throw new Error("replayer missing");
        const doc = replayer.iframe.contentDocument;
        if (!doc) throw new Error("replay document missing");
        for (const edit of list) {
          const element = doc.querySelector(edit.selector);
          if (!element) throw new Error(`replay has no ${edit.selector}`);
          if (edit.kind === "hide") {
            element.setAttribute("style", `${element.getAttribute("style") ?? ""};visibility:hidden!important`);
          } else if (edit.kind === "value") {
            // The replay document is another realm, so check the property, not the class.
            if (!("value" in element)) throw new Error(`${edit.selector} has no value`);
            Reflect.set(element, "value", edit.value);
          } else if (edit.kind === "select-index") {
            if (!("selectedIndex" in element)) throw new Error(`${edit.selector} is not a select`);
            Reflect.set(element, "selectedIndex", edit.index);
          } else {
            element.setAttribute("style", edit.css);
          }
        }
      }, edits);
      return shot();
    },
    close: () => context.close(),
  };
}
