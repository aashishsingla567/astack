import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import type { ReplayPlugin, Replayer, playerConfig } from "rrweb";
import { rrwebAssets } from "../project.ts";
import {
  createBlobRewritePlugin,
  createCanvasTouchedPlugin,
  createStripHandlersPlugin,
  type BlobRewriteController,
  type CanvasTouchedController,
  type StripHandlersController,
} from "./plugins.ts";

export const RENDER_ORIGIN = "http://uv-render.invalid";
export const RENDER_PAGE_URL = `${RENDER_ORIGIN}/`;
export const BLOB_ASSETS_ORIGIN = "http://uv-assets.invalid";
export const DEFAULT_SETTLE_TIMEOUT_MS = 2000;
export const VIEWER_BAR_HEIGHT = 52;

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
  touchedCanvases: number[];
}

export interface RenderSettleResult {
  settled: boolean;
  reason?: string;
}

export interface RenderPageApi {
  loadDocument(docKey: string): Promise<RenderDocMeta>;
  seek(offsetMs: number): RenderSeekResult;
  settle(touchedCanvasIds: number[], timeoutMs?: number): Promise<RenderSettleResult>;
  showCard(card: RenderCardPayload | null): void;
  setSkipBadge(text: string | null): void;
  awaitPaint(): Promise<void>;
  initViewer(docKey: string): Promise<RenderDocMeta>;
}

export interface RenderPageBundle {
  html: string;
  csp: string;
}

function buildRenderPageCsp(nonce: string): string {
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
  makeBlobRewrite: (origin: string) => BlobRewriteController,
  blobOrigin: string,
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
  const blobRewrite = makeBlobRewrite(blobOrigin);

  // Blink intermittently fails to rasterize a FontFace constructed in the parent window and
  // added into the replay iframe's FontFaceSet; construct FontFaces in the replay iframe realm.
  const NativeFontFace = window.FontFace;
  if (typeof NativeFontFace === "function") {
    window.FontFace = new Proxy(NativeFontFace, {
      construct(target, args) {
        const iframe = replayerRoot.querySelector("iframe");
        const FrameFontFace = iframe?.contentWindow?.FontFace ?? target;
        const family = typeof args[0] === "string" ? args[0] : String(args[0]);
        const source: unknown = args[1];
        let fontSource: string | ArrayBuffer | Uint8Array<ArrayBuffer>;
        if (typeof source === "string" || source instanceof ArrayBuffer) {
          fontSource = source;
        } else if (ArrayBuffer.isView(source)) {
          const copy = new Uint8Array(new ArrayBuffer(source.byteLength));
          copy.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
          fontSource = copy;
        } else {
          fontSource = String(source);
        }
        const descriptors: unknown = args[2];
        if (descriptors !== undefined && typeof descriptors === "object" && descriptors !== null) {
          return new FrameFontFace(family, fontSource, descriptors);
        }
        return new FrameFontFace(family, fontSource);
      },
    });
  }

  let replayer: Replayer | null = null;
  let firstSnapshotOffsetMs = 0;
  let currentTotalMs = 0;
  let playing = false;
  let tickerRaf: number | null = null;

  const toggleBtnEl = document.getElementById("viewer-toggle");
  const scrubEl = document.getElementById("viewer-scrub");
  const timeOutputEl = document.getElementById("viewer-time");
  const toggleBtn = toggleBtnEl instanceof HTMLButtonElement ? toggleBtnEl : null;
  const scrubInput = scrubEl instanceof HTMLInputElement ? scrubEl : null;
  const timeOutput = timeOutputEl instanceof HTMLOutputElement ? timeOutputEl : null;

  function formatSec(ms: number): string {
    return `${(Math.max(0, ms) / 1000).toFixed(2)}s`;
  }

  function syncViewerTime(offsetMs: number): void {
    const clamped = Math.min(currentTotalMs, Math.max(0, Math.round(offsetMs)));
    if (scrubInput) scrubInput.value = String(clamped);
    if (timeOutput) timeOutput.textContent = `${formatSec(clamped)} / ${formatSec(currentTotalMs)}`;
  }

  function stopPlayback(): void {
    playing = false;
    if (tickerRaf !== null) {
      cancelAnimationFrame(tickerRaf);
      tickerRaf = null;
    }
    if (toggleBtn) toggleBtn.textContent = "Play";
  }

  function startTicker(): void {
    const tick = () => {
      if (!playing || !replayer) return;
      const nowMs = replayer.getCurrentTime();
      syncViewerTime(nowMs);
      if (nowMs >= currentTotalMs) {
        replayer.pause();
        stopPlayback();
        syncViewerTime(currentTotalMs);
        return;
      }
      tickerRaf = requestAnimationFrame(tick);
    };
    tickerRaf = requestAnimationFrame(tick);
  }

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
      if (iframe.contentDocument) {
        collectDocuments(iframe.contentDocument, out);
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

  function waitFor(
    el: EventTarget,
    events: string[],
    before?: (done: () => void) => void,
  ): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        for (const event of events) el.removeEventListener(event, done);
        resolve();
      };
      for (const event of events) el.addEventListener(event, done, { once: true });
      before?.(done);
    });
  }

  function hashCanvas(canvas: HTMLCanvasElement): string {
    if (canvas.width === 0 || canvas.height === 0) return "0x0";
    const ctx = canvas.getContext("2d");
    if (!ctx) return canvas.toDataURL();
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
      stopPlayback();
      replayer?.destroy();
      replayer = null;
      firstSnapshotOffsetMs = 0;
      currentTotalMs = 0;
      replayerRoot.replaceChildren();
      canvasTouched.clear();
      blobRewrite.clear();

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

      const firstSnapshot = events.find((e) => e.type === EVENT_FULL_SNAPSHOT);
      if (!firstSnapshot || events.length < 2) {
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

      blobRewrite.indexEvents(events);
      const preparedEvents = blobRewrite.prepareEvents(events);

      const instance = new rrweb.Replayer(preparedEvents, {
        root: replayerRoot,
        UNSAFE_replayCanvas: true,
        pauseAnimation: false,
        mouseTail: false,
        showWarning: false,
        insertStyleRules: ["*{scroll-behavior:auto!important}"],
        plugins: [stripHandlers.plugin, canvasTouched.plugin, blobRewrite.plugin],
      });

      replayer = instance;
      const meta = instance.getMetaData();
      firstSnapshotOffsetMs = Math.max(0, firstSnapshot.timestamp - meta.startTime);
      currentTotalMs = meta.totalTime;
      if (scrubInput) {
        scrubInput.max = String(Math.max(0, Math.round(meta.totalTime)));
        syncViewerTime(0);
      }
      instance.on("finish", () => {
        if (!playing) return;
        const at = instance.getCurrentTime();
        if (at >= currentTotalMs) {
          stopPlayback();
          syncViewerTime(currentTotalMs);
        } else {
          // A prior seek to the end can leave rrweb's 50ms finish timer pending after scrubbing back.
          instance.play(at);
        }
      });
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
      replayer.pause(offsetMs + 1);
      return {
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
        for (const doc of docs) {
          doc.documentElement?.getBoundingClientRect();
        }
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
              images.push(
                waitFor(img, ["load", "error"], (done) => {
                  if (typeof img.decode === "function") void img.decode().then(done, done);
                }),
              );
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
              videos.push(waitFor(video, ["seeked", "error"]));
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
        if (!timedOut && docs.some((doc) => doc.fonts && doc.fonts.status === "loading")) {
          phase = "fonts.ready";
          await Promise.all(docs.map((doc) => (doc.fonts ? doc.fonts.ready : Promise.resolve())));
          if (!timedOut) {
            phase = "animation frame";
            await nextAnimationFrame();
          }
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

    async initViewer(docKey: string): Promise<RenderDocMeta> {
      const meta = await api.loadDocument(docKey);
      if (meta.hasSnapshot) {
        api.seek(firstSnapshotOffsetMs);
        syncViewerTime(firstSnapshotOffsetMs);
      }
      return meta;
    },
  };

  if (scrubInput) {
    scrubInput.addEventListener("input", () => {
      if (playing && replayer) {
        replayer.pause();
        stopPlayback();
      }
      const offsetMs = Number(scrubInput.value);
      if (Number.isFinite(offsetMs) && replayer) {
        const clamped = Math.max(offsetMs, firstSnapshotOffsetMs);
        api.seek(clamped);
        syncViewerTime(clamped);
      }
    });
  }

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      if (!replayer) return;
      if (playing) {
        const at = replayer.getCurrentTime();
        replayer.pause();
        stopPlayback();
        syncViewerTime(at);
        return;
      }
      const selected = scrubInput ? Number(scrubInput.value) : 0;
      const startAt = Number.isFinite(selected) && selected < currentTotalMs ? selected : 0;
      playing = true;
      toggleBtn.textContent = "Pause";
      replayer.play(startAt);
      startTicker();
    });
  }

  window.uiVerifyRender = api;
}

/** Builds the render page HTML document, nonce, and CSP header for `http://uv-render.invalid/`. */
export async function renderPageDocument({
  width = 1280,
  height = 800,
  controls = false,
}: {
  width?: number;
  height?: number;
  controls?: boolean;
} = {}): Promise<RenderPageBundle> {
  const assets = rrwebAssets();
  const [rrwebUmd, rrwebCss, notices] = await Promise.all([
    fs.readFile(assets.scriptPath, "utf8"),
    fs.readFile(assets.stylePath, "utf8"),
    fs.readFile(assets.notices, "utf8"),
  ]);
  const nonce = randomBytes(16).toString("base64url");
  const csp = buildRenderPageCsp(nonce);
  const viewerCss = controls
    ? `\nhtml,body{overflow:auto;background:#0f172a}\n#viewer-controls{display:flex;align-items:center;gap:10px;width:${width}px;height:${VIEWER_BAR_HEIGHT}px;padding:8px 12px;box-sizing:border-box;background:#111827;color:#f8fafc;font:13px/1.2 system-ui,-apple-system,sans-serif}\n#viewer-controls button{background:#1f2937;color:#f8fafc;border:1px solid #374151;border-radius:6px;padding:5px 10px;font:inherit;cursor:pointer}\n#viewer-scrub{flex:1;min-width:120px;cursor:pointer}\n#viewer-time{font-variant-numeric:tabular-nums;color:#cbd5e1;white-space:nowrap}`
    : "";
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
#case-card-note{font-size:14px;color:#cbd5e1}${viewerCss}
`.trim();
  const controlsHtml = controls
    ? `<div id="viewer-controls"><button id="viewer-toggle" type="button">Play</button><input id="viewer-scrub" type="range" min="0" max="0" value="0" step="10" aria-label="Seek replay"><output id="viewer-time">0.00s / 0.00s</output></div>`
    : "";

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>ui-verify render</title><style>${rrwebCss}
${shellCss}</style></head><body><div id="stage"><div id="replayer-root"></div><div id="overlay"><div id="skip-badge" hidden></div><div id="case-card" hidden><div id="case-card-id"></div><div id="case-card-outcome"></div><div id="case-card-note" hidden></div></div></div></div>${controlsHtml}<!-- ${notices.replace(/--/g, "—")} --><script nonce="${nonce}">${rrwebUmd.replace(/<\/script/gi, "<\\/script")}</script><script nonce="${nonce}">(${installRenderPageRuntime.toString()})(${createStripHandlersPlugin.toString()},${createCanvasTouchedPlugin.toString()},${createBlobRewritePlugin.toString()},${JSON.stringify(BLOB_ASSETS_ORIGIN)},${DEFAULT_SETTLE_TIMEOUT_MS});</script></body></html>`;

  return { html, csp };
}
