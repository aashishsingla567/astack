import type { Browser, BrowserContext } from "@playwright/test";
import { docStreamKey } from "../../src/render/frames.ts";
import { openRenderSession, prepareCaseRender } from "../../src/render/session.ts";
import type { Recording, RrwebEvent } from "../../src/schemas.ts";
import type { Point } from "./capture.ts";

/**
 * Settings the exact-offset renderer uses (`src/render/page.ts`, `src/render/session.ts`).
 * Recorded http(s) assets abort during offline replay; the fake cursor is hidden in pixel shots
 * so its position is checked separately from content pixels. Stored in `fidelity-report.json`.
 */
export const productionRenderOptions = {
  network: "abort",
  csp: "production",
  replayCanvas: true,
  plugins: ["stripHandlers", "canvasTouched", "blobRewrite"],
  assets: "har",
  dpr: "fixed-1",
  viewportClamp: false,
  settle: "render-settle",
  screenshotAnimations: "disabled",
  mouseTail: false,
  cursorInPixels: "hidden",
} as const;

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
  /** True when the production `window.uiVerifyRender` API was exposed on the page. */
  hasRenderApi: boolean;
  /** Renders the replay at an absolute recording timestamp and returns a PNG plus any settle failure. */
  shotAt: (timestamp: number) => Promise<RenderShot>;
  /** Where rrweb's fake cursor is, in CSS pixels of the replay viewport, or null when it has none. */
  cursor: () => Promise<Point | null>;
  /** Applies edits inside the replayed document and screenshots it without seeking (negative controls only). */
  shotWithEdits: (edits: ReplayEdit[]) => Promise<Buffer>;
  close: () => Promise<void>;
}

/** The DPR a renderer with this mode draws a recording made at `recordedDpr` at. */
export const renderDpr = (dpr: "fixed-1" | "recorded", recordedDpr: number): number =>
  dpr === "recorded" ? recordedDpr : 1;

/** Opens the production render page and session for one recorded document at exact offsets. */
export async function openRenderer({
  browser,
  events,
  recordedDpr,
  bundleDir,
  dpr = productionRenderOptions.dpr,
  settleTimeoutMs,
  installAssetRoutes,
}: {
  browser: Browser;
  events: RrwebEvent[];
  recordedDpr: number;
  bundleDir?: string;
  dpr?: "fixed-1" | "recorded";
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
    {
      caseId,
      outcome: "recorded",
      source: recording,
      ...(bundleDir !== undefined ? { bundleDir } : {}),
    },
  ]);
  const effectiveDpr = renderDpr(dpr, recordedDpr);
  prepared.dpr = effectiveDpr;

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
    const hasRenderApi = await session.page.evaluate(() => Boolean(window.uiVerifyRender));

    return {
      dpr: effectiveDpr,
      csp: session.responseCsp,
      hasRenderApi,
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
