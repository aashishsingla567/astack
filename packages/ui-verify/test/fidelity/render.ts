import type { Browser, BrowserContext } from "@playwright/test";
import { docStreamKey } from "../../src/render/frames.ts";
import { openRenderSession, prepareCaseRender } from "../../src/render/session.ts";
import type { Recording, RrwebEvent } from "../../src/schemas.ts";
import type { Point } from "./capture.ts";

/**
 * Every setting the exact-offset renderer uses. These match the production render page and
 * session (`src/render/page.ts`, `src/render/session.ts`) because `openRenderer` drives
 * them directly. The gate hides rrweb's fake cursor in pixel shots so cursor position is
 * checked separately from content pixels.
 */
export interface RenderOptions {
  /** "abort": every request outside the render origin and `/events/*` fails (`src/render/session.ts`). */
  network: "abort";
  /** Nonce CSP header from `renderPageDocument().csp` (`src/render/page.ts`). */
  csp: "production";
  /** rrweb `UNSAFE_replayCanvas: true`, guarded by nonce CSP, `stripHandlers`, and sealed routes. */
  replayCanvas: boolean;
  /** Production replay plugins (`src/render/plugins.ts`). */
  plugins: readonly ["stripHandlers", "canvasTouched"];
  /** No asset store exists yet, so recorded http(s) assets abort during offline replay. */
  assets: "none";
  /** "fixed-1": `prepareCaseRender` defaults DPR to 1 until capture emits `device` markers. "recorded" renders at the probe's DPR. */
  dpr: "fixed-1" | "recorded";
  /** Recorded viewport is used unclamped (`src/render/session.ts`). */
  viewportClamp: boolean;
  /** Settle wait from `src/render/page.ts`: `fonts.ready`, image decode, video `seeked`, and canvas rAF hash. */
  settle: "render-settle";
  /** Screenshot animation mode of the production render session (`src/render/session.ts`). */
  screenshotAnimations: "disabled" | "allow";
  /** The production render page hides rrweb's mouse tail (`src/render/page.ts`). */
  mouseTail: boolean;
  /**
   * The fake cursor is hidden in pixel shots, so it cannot count as a content difference.
   * Its position is compared with the real pointer as a separate row instead.
   */
  cursorInPixels: "hidden";
}

export const productionRenderOptions = {
  network: "abort",
  csp: "production",
  replayCanvas: true,
  plugins: ["stripHandlers", "canvasTouched"],
  assets: "none",
  dpr: "fixed-1",
  viewportClamp: false,
  settle: "render-settle",
  screenshotAnimations: "allow",
  mouseTail: false,
  cursorInPixels: "hidden",
} as const satisfies RenderOptions;

/** A change made inside the replayed document, for the negative controls only. */
export type ReplayEdit =
  | { kind: "hide"; selector: string }
  | { kind: "value"; selector: string; value: string }
  | { kind: "select-index"; selector: string; index: number }
  | { kind: "style"; selector: string; css: string };

export interface RenderShot {
  png: Buffer;
  unsettled: string | null;
}

export interface Renderer {
  /** DPR the frames are rendered at. */
  dpr: number;
  /** Content-Security-Policy HTTP header served by the gate's render-page route. */
  csp: string | null;
  /** Renders the replay at an absolute recording timestamp and returns a PNG plus any settle failure. */
  shotAt: (timestamp: number) => Promise<RenderShot>;
  /** Where rrweb's fake cursor is, in CSS pixels of the replay viewport, or null when it has none. */
  cursor: () => Promise<Point | null>;
  /** Applies edits inside the replayed document and screenshots it without seeking (negative controls only). */
  shotWithEdits: (edits: ReplayEdit[]) => Promise<Buffer>;
  close: () => Promise<void>;
}

/** The DPR a renderer with these options draws a recording made at `recordedDpr` at. */
export const renderDpr = (options: RenderOptions, recordedDpr: number): number =>
  options.dpr === "recorded" ? recordedDpr : 1;

/** Opens the production render page and session for one recorded document at exact offsets. */
export async function openRenderer({
  browser,
  events,
  recordedDpr,
  options = productionRenderOptions,
  settleTimeoutMs,
  installAssetRoutes,
}: {
  browser: Browser;
  events: RrwebEvent[];
  recordedDpr: number;
  options?: RenderOptions;
  settleTimeoutMs?: number;
  installAssetRoutes?: (context: BrowserContext) => Promise<void>;
}): Promise<Renderer> {
  const caseId = "FIDELITY";
  const recording: Recording = {
    version: 1,
    provider: "rrweb",
    documents: [{ documentId: "doc-0", events }],
  };
  const prepared = await prepareCaseRender([
    { caseId, outcome: "recorded", source: recording },
  ]);
  const dpr = renderDpr(options, recordedDpr);
  prepared.dpr = dpr;

  const docKey = docStreamKey(0, caseId, 0);
  const session = await openRenderSession(browser, prepared, {
    ...(settleTimeoutMs !== undefined ? { settleTimeoutMs } : {}),
    ...(installAssetRoutes !== undefined ? { installAssetRoutes } : {}),
  });
  try {
    // Hide the synthetic cursor so pixel diffs compare page content rather than pointer paint.
    await session.page.addStyleTag({
      content: ".replayer-mouse,.replayer-mouse-tail{visibility:hidden!important}",
    });
    const meta = await session.loadDocument(docKey);
    if (!meta.hasSnapshot) {
      throw new Error("Fidelity document missing full DOM snapshot");
    }

    return {
      dpr,
      csp: session.responseCsp,
      async shotAt(timestamp) {
        const offsetMs = Math.max(0, timestamp - meta.startTime);
        const { settleRes } = await session.seekAndSettle(offsetMs);
        return {
          png: await session.shoot(),
          unsettled: settleRes.settled ? null : (settleRes.reason ?? "settle timeout"),
        };
      },
      cursor: () =>
        session.page.evaluate(() => {
          const mouse = document.querySelector(".replayer-mouse");
          if (!(mouse instanceof HTMLElement) || !mouse.style.left || !mouse.style.top) return null;
          const x = Number.parseFloat(mouse.style.left);
          const y = Number.parseFloat(mouse.style.top);
          return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
        }),
      async shotWithEdits(edits) {
        await session.page.evaluate((list) => {
          const iframe = document.querySelector("#replayer-root iframe");
          const doc = iframe instanceof HTMLIFrameElement ? iframe.contentDocument : null;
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
        await session.awaitPaint();
        return session.shoot();
      },
      close: () => session.close(),
    };
  } catch (error) {
    await session.close();
    throw error;
  }
}
