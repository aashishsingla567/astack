import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import type { ReplayPlugin, Replayer, playerConfig } from "rrweb";
import { rrwebAssets } from "../project.ts";
import {
  createCanvasTouchedPlugin,
  createStripHandlersPlugin,
  type CanvasTouchedController,
  type StripHandlersController,
} from "./plugins.ts";

export const RENDER_ORIGIN = "http://uv-render.invalid";
export const RENDER_PAGE_URL = `${RENDER_ORIGIN}/`;
export const DEFAULT_SETTLE_TIMEOUT_MS = 2000;

export interface RenderRrwebEvent {
  type: number;
  timestamp: number;
  data?: unknown;
}

declare const rrweb: {
  Replayer: new (
    events: RenderRrwebEvent[],
    config: Partial<Omit<playerConfig, "plugins">> & { plugins?: ReplayPlugin[] },
  ) => Replayer;
};

declare global {
  interface Window {
    uiVerifyRender?: RenderPageApi;
  }
}

export interface RenderCardPayload {
  caseId: string;
  outcome: string;
  note?: string;
}

export interface RenderDocMeta {
  startTime: number;
  endTime: number;
  totalTime: number;
  eventCount: number;
  hasSnapshot: boolean;
}

export interface RenderSeekResult {
  castEvents: number;
  touchedCanvases: number[];
}

export interface RenderSettleResult {
  settled: boolean;
  reason?: string;
}

export interface RenderPageState {
  loaded: boolean;
  docKey: string | null;
  currentTimeMs: number;
  cardActive: boolean;
  skipBadge: string | null;
}

export interface RenderPageApi {
  loadDocument(docKey: string): Promise<RenderDocMeta>;
  seek(offsetMs: number): RenderSeekResult;
  settle(touchedCanvasIds: number[], timeoutMs?: number): Promise<RenderSettleResult>;
  showCard(card: RenderCardPayload | null): void;
  setSkipBadge(text: string | null): void;
  awaitPaint(): Promise<void>;
  state(): RenderPageState;
}

export interface RenderPageBundle {
  html: string;
  csp: string;
  nonce: string;
}

/** Builds the strict nonce Content-Security-Policy header for the render page. */
export function buildRenderPageCsp(nonce: string): string {
  return (
    `default-src 'none'; ` +
    `script-src 'nonce-${nonce}'; ` +
    `style-src 'unsafe-inline' *; ` +
    `img-src * data: blob:; ` +
    `font-src * data:; ` +
    `media-src * data: blob:; ` +
    `connect-src 'self'`
  );
}

// Serialized into the render page inside `<script nonce="...">`. Must stay self-contained
// with zero runtime references to outer Node/module variables.
function installRenderPageRuntime(
  makeStripHandlers: () => StripHandlersController,
  makeCanvasTouched: () => CanvasTouchedController,
  defaultSettleTimeoutMs: number,
): void {
  const EVENT_FULL_SNAPSHOT = 2;
  if (typeof rrweb !== "object" || rrweb === null || typeof rrweb.Replayer !== "function") {
    throw new Error("rrweb.Replayer runtime missing on render page");
  }

  const replayerRootEl = document.getElementById("replayer-root");
  const skipBadgeEl = document.getElementById("skip-badge");
  const caseCardEl = document.getElementById("case-card");
  const caseCardIdEl = document.getElementById("case-card-id");
  const caseCardOutcomeEl = document.getElementById("case-card-outcome");
  const caseCardNoteEl = document.getElementById("case-card-note");
  if (
    !replayerRootEl ||
    !skipBadgeEl ||
    !caseCardEl ||
    !caseCardIdEl ||
    !caseCardOutcomeEl ||
    !caseCardNoteEl
  ) {
    throw new Error("Render page DOM containers missing");
  }

  const replayerRoot = replayerRootEl;
  const skipBadgeNode = skipBadgeEl;
  const caseCardNode = caseCardEl;
  const caseCardIdNode = caseCardIdEl;
  const caseCardOutcomeNode = caseCardOutcomeEl;
  const caseCardNoteNode = caseCardNoteEl;

  const stripHandlers = makeStripHandlers();
  const canvasTouched = makeCanvasTouched();

  let replayer: Replayer | null = null;
  let currentDocKey: string | null = null;
  let castCount = 0;
  let currentTimeMs = 0;

  function isRenderRrwebEvent(value: unknown): value is RenderRrwebEvent {
    return (
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      typeof value.type === "number" &&
      "timestamp" in value &&
      typeof value.timestamp === "number"
    );
  }

  function collectDocuments(rootDoc: Document | null | undefined, out: Document[]): void {
    if (!rootDoc || out.includes(rootDoc)) return;
    out.push(rootDoc);
    const iframes = rootDoc.querySelectorAll("iframe");
    for (const iframe of iframes) {
      try {
        if (iframe.contentDocument) {
          collectDocuments(iframe.contentDocument, out);
        }
      } catch {
        // Cross-origin iframe contentDocument is unreadable; ignore.
      }
    }
  }

  function isShadowRootLike(value: unknown): value is ShadowRoot {
    return (
      typeof value === "object" &&
      value !== null &&
      "nodeType" in value &&
      value.nodeType === 11 &&
      "ownerDocument" in value &&
      value.ownerDocument !== null
    );
  }

  function collectShadowAndDocumentRoots(
    root: Document | ShadowRoot,
    out: Array<Document | ShadowRoot>,
  ): void {
    out.push(root);
    const owner = "createTreeWalker" in root ? root : root.ownerDocument;
    if (!owner) return;
    const walker = owner.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let current = walker.nextNode();
    while (current) {
      if ("shadowRoot" in current && isShadowRootLike(current.shadowRoot)) {
        collectShadowAndDocumentRoots(current.shadowRoot, out);
      }
      current = walker.nextNode();
    }
  }

  function nextAnimationFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  function waitMediaSettled(video: HTMLVideoElement): Promise<void> {
    if (!video.seeking) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        video.removeEventListener("seeked", done);
        video.removeEventListener("error", done);
        resolve();
      };
      video.addEventListener("seeked", done, { once: true });
      video.addEventListener("error", done, { once: true });
    });
  }

  function waitImageSettled(img: HTMLImageElement): Promise<void> {
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        img.removeEventListener("load", done);
        img.removeEventListener("error", done);
        resolve();
      };
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
      if (typeof img.decode === "function") {
        void img.decode().then(done, done);
      }
    });
  }

  function hashCanvas(canvas: HTMLCanvasElement): string {
    if (canvas.width === 0 || canvas.height === 0) return "0x0";
    const ctx = canvas.getContext("2d");
    if (ctx) {
      try {
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const words = new Uint32Array(
          pixels.buffer,
          pixels.byteOffset,
          pixels.byteLength >>> 2,
        );
        let h = 2166136261;
        for (let i = 0; i < words.length; i++) {
          h ^= words[i] ?? 0;
          h = Math.imul(h, 16777619) >>> 0;
        }
        return `${canvas.width}x${canvas.height}:${h}`;
      } catch {
        // Fall through to toDataURL if canvas readback throws.
      }
    }
    try {
      return canvas.toDataURL();
    } catch {
      return `${canvas.width}x${canvas.height}:tainted`;
    }
  }

  function isCanvasLike(node: unknown): node is HTMLCanvasElement {
    return (
      typeof node === "object" &&
      node !== null &&
      "nodeType" in node &&
      node.nodeType === 1 &&
      "tagName" in node &&
      typeof node.tagName === "string" &&
      node.tagName.toUpperCase() === "CANVAS" &&
      "isConnected" in node &&
      node.isConnected === true &&
      "getContext" in node &&
      typeof node.getContext === "function"
    );
  }

  const api: RenderPageApi = {
    async loadDocument(docKey: string): Promise<RenderDocMeta> {
      replayer?.destroy();
      replayer = null;
      replayerRoot.replaceChildren();
      currentDocKey = null;
      currentTimeMs = 0;
      canvasTouched.clear();

      const response = await fetch(`/events/${encodeURIComponent(docKey)}`);
      if (!response.ok) {
        throw new Error(`Failed to fetch events for ${docKey}: HTTP ${response.status}`);
      }
      const ndjson = await response.text();
      const events: RenderRrwebEvent[] = [];
      for (const rawLine of ndjson.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        const parsed: unknown = JSON.parse(line);
        if (!isRenderRrwebEvent(parsed)) {
          throw new Error("Invalid rrweb event in /events stream");
        }
        events.push(parsed);
      }

      const hasSnapshot = events.some((e) => e.type === EVENT_FULL_SNAPSHOT);
      if (!hasSnapshot || events.length < 2) {
        const startTime = events[0]?.timestamp ?? 0;
        const endTime = events[events.length - 1]?.timestamp ?? startTime;
        return {
          startTime,
          endTime,
          totalTime: Math.max(0, endTime - startTime),
          eventCount: events.length,
          hasSnapshot: false,
        };
      }

      const instance = new rrweb.Replayer(events, {
        root: replayerRoot,
        UNSAFE_replayCanvas: true,
        pauseAnimation: false,
        mouseTail: false,
        showWarning: false,
        insertStyleRules: ["*{scroll-behavior:auto!important}"],
        plugins: [stripHandlers.plugin, canvasTouched.plugin],
      });

      instance.on("event-cast", () => {
        castCount++;
      });

      replayer = instance;
      currentDocKey = docKey;
      const meta = instance.getMetaData();
      return {
        startTime: meta.startTime,
        endTime: meta.endTime,
        totalTime: meta.totalTime,
        eventCount: events.length,
        hasSnapshot: true,
      };
    },

    seek(offsetMs: number): RenderSeekResult {
      if (!replayer) {
        throw new Error("No document loaded in render page");
      }
      castCount = 0;
      canvasTouched.clear();
      replayer.pause(offsetMs + 1);
      currentTimeMs = offsetMs;
      return {
        castEvents: castCount,
        touchedCanvases: canvasTouched.consume(),
      };
    },

    async settle(
      touchedCanvasIds: number[],
      timeoutMs = defaultSettleTimeoutMs,
    ): Promise<RenderSettleResult> {
      let phase = "fonts.ready";
      let timedOut = false;

      const run = async (): Promise<RenderSettleResult> => {
        const docs: Document[] = [];
        collectDocuments(replayer?.iframe.contentDocument, docs);

        phase = "fonts.ready";
        await Promise.all(docs.map((doc) => (doc.fonts ? doc.fonts.ready : Promise.resolve())));
        if (timedOut) return { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` };

        phase = "image decode";
        const trees: Array<Document | ShadowRoot> = [];
        for (const doc of docs) {
          collectShadowAndDocumentRoots(doc, trees);
        }

        const images: Promise<void>[] = [];
        for (const tree of trees) {
          for (const img of tree.querySelectorAll("img")) {
            if (!img.complete) {
              images.push(waitImageSettled(img));
            }
          }
        }
        await Promise.all(images);
        if (timedOut) return { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` };

        phase = "video seeked";
        const videos: Promise<void>[] = [];
        for (const tree of trees) {
          for (const video of tree.querySelectorAll("video")) {
            if (video.seeking) {
              videos.push(waitMediaSettled(video));
            }
          }
        }
        await Promise.all(videos);
        if (timedOut) return { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` };

        const canvases: HTMLCanvasElement[] = [];
        if (replayer && touchedCanvasIds.length > 0) {
          const mirror = replayer.getMirror();
          const seen = new Set<HTMLCanvasElement>();
          for (const id of touchedCanvasIds) {
            const node = mirror.getNode(id);
            if (isCanvasLike(node) && !seen.has(node)) {
              seen.add(node);
              canvases.push(node);
            }
          }
        }

        if (canvases.length > 0) {
          phase = "canvas rAF hash";
          await nextAnimationFrame();
          if (timedOut) return { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` };
          let prevHash = canvases.map(hashCanvas).join("|");
          while (!timedOut) {
            await nextAnimationFrame();
            if (timedOut) return { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` };
            const currHash = canvases.map(hashCanvas).join("|");
            if (currHash === prevHash) break;
            prevHash = currHash;
          }
        } else {
          phase = "animation frame";
          await nextAnimationFrame();
        }
        return timedOut
          ? { settled: false, reason: `${phase} timed out after ${timeoutMs}ms` }
          : { settled: true };
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<RenderSettleResult>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ settled: false, reason: `${phase} timed out after ${timeoutMs}ms` });
        }, timeoutMs);
      });

      try {
        return await Promise.race([
          run().catch((err: unknown): RenderSettleResult => ({
            settled: false,
            reason: `settle error in ${phase}: ${err instanceof Error ? err.message : String(err)}`,
          })),
          timeoutPromise,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },

    showCard(card: RenderCardPayload | null): void {
      if (card === null) {
        caseCardNode.hidden = true;
        replayerRoot.hidden = false;
        return;
      }
      skipBadgeNode.hidden = true;
      skipBadgeNode.textContent = "";
      replayerRoot.hidden = true;
      caseCardIdNode.textContent = card.caseId;
      caseCardOutcomeNode.textContent = card.outcome;
      if (card.note) {
        caseCardNoteNode.textContent = card.note;
        caseCardNoteNode.hidden = false;
      } else {
        caseCardNoteNode.textContent = "";
        caseCardNoteNode.hidden = true;
      }
      caseCardNode.hidden = false;
    },

    setSkipBadge(text: string | null): void {
      if (text) {
        skipBadgeNode.textContent = text;
        skipBadgeNode.hidden = false;
      } else {
        skipBadgeNode.textContent = "";
        skipBadgeNode.hidden = true;
      }
    },

    async awaitPaint(): Promise<void> {
      await nextAnimationFrame();
    },

    state(): RenderPageState {
      return {
        loaded: replayer !== null,
        docKey: currentDocKey,
        currentTimeMs,
        cardActive: !caseCardNode.hidden,
        skipBadge: skipBadgeNode.hidden ? null : (skipBadgeNode.textContent || null),
      };
    },
  };

  window.uiVerifyRender = api;
}

/** Builds the render page HTML document, nonce, and CSP header for `http://uv-render.invalid/`. */
export async function renderPageDocument({
  width = 1280,
  height = 800,
}: {
  width?: number;
  height?: number;
} = {}): Promise<RenderPageBundle> {
  const assets = rrwebAssets();
  const [rrwebUmd, rrwebCss, notices] = await Promise.all([
    fs.readFile(assets.scriptPath, "utf8"),
    fs.readFile(assets.stylePath, "utf8"),
    fs.readFile(assets.notices, "utf8"),
  ]);
  const nonce = randomBytes(16).toString("base64url");
  const csp = buildRenderPageCsp(nonce);
  const shellCss = `
html,body{margin:0;padding:0;overflow:hidden;background:#ffffff}
#stage{position:relative;width:${width}px;height:${height}px;overflow:hidden;background:#ffffff}
#replayer-root{position:absolute;inset:0;overflow:hidden}
#replayer-root[hidden]{display:none}
.replayer-wrapper{position:relative}
.replayer-wrapper iframe{border:0;display:block}
.replayer-mouse{transition:none!important}
#overlay{position:absolute;inset:0;pointer-events:none;z-index:10}
#skip-badge[hidden],#case-card[hidden],#case-card-note[hidden]{display:none}
#skip-badge{position:absolute;top:12px;right:12px;padding:6px 11px;border-radius:999px;background:rgba(15,23,42,0.88);color:#f8fafc;font:600 13px/1.2 system-ui,-apple-system,sans-serif;letter-spacing:0.01em;border:1px solid rgba(255,255,255,0.18)}
#case-card{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:32px;box-sizing:border-box;background:#111827;color:#f0f9ff;font-family:system-ui,-apple-system,sans-serif;text-align:center}
#case-card-id{font-size:28px;font-weight:700;letter-spacing:-0.02em;word-break:break-word}
#case-card-outcome{font-size:16px;font-weight:600;text-transform:uppercase;letter-spacing:0.08em;color:#93c5fd}
#case-card-note{font-size:14px;color:#cbd5e1}
`.trim();

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><link rel="icon" href="data:,"><title>ui-verify render</title><style>${rrwebCss}
${shellCss}</style></head><body><div id="stage"><div id="replayer-root"></div><div id="overlay"><div id="skip-badge" hidden></div><div id="case-card" hidden><div id="case-card-id"></div><div id="case-card-outcome"></div><div id="case-card-note" hidden></div></div></div></div><!-- ${notices.replace(/--/g, "—")} --><script nonce="${nonce}">${rrwebUmd.replace(/<\/script/gi, "<\\/script")}</script><script nonce="${nonce}">(${installRenderPageRuntime.toString()})(${createStripHandlersPlugin.toString()},${createCanvasTouchedPlugin.toString()},${DEFAULT_SETTLE_TIMEOUT_MS});</script></body></html>`;

  return { html, csp, nonce };
}

/** Temporary shim for `test/fidelity` until job B switches the gate to `renderPageDocument`. */
export async function replayPlayerHTML(): Promise<string> {
  return (await renderPageDocument()).html;
}
