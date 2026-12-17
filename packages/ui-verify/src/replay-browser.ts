import type { eventWithTime, record, recordOptions } from "rrweb";
import type { RecorderOptions, Recording, ReplayDocument, RrwebEvent } from "./types.ts";

// Serialized into the page alongside the pinned upstream rrweb bundle.
// It must stay self-contained: only browser globals and the injected `rrweb`.
declare const rrweb: {
  record: typeof record;
};

/** Installs the self-contained unmasked rrweb + checkpoint recorder into a browser document. */
export function installRecorder(options: RecorderOptions) {
  if (window !== window.top || window.uiVerifyReplay) return;
  if (location.href === "about:blank") return;

  const version = 1;
  const provider = "rrweb";
  const uuid = (): string => {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const documentId = uuid();

  const FLUSH_INTERVAL_MS = 100;
  const FLUSH_BATCH_BYTES = 256 * 1024;
  const encoder = new TextEncoder();

  const events: RrwebEvent[] = [];
  const pending = new Set<Promise<void>>();
  const storageKey = "ui-verify-replay-v1";
  let batchLines: string[] = [];
  let batchBytes = 0;
  let batchHasSnapshot = false;
  let batchHasEnd = false;
  let batchFirstTs: number | undefined;
  let batchLastTs: number | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  let eventCount = 0;
  let truncated = false;
  let booted = false;
  let stopped = false;
  let cleared = false;
  let storageError: string | null = null;
  let stopRecord: (() => void) | undefined;
  let observer: MutationObserver | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastText: string | undefined;
  let lastURL: string | undefined;

  let earlierRunId: string | undefined;
  const earlierDocuments: ReplayDocument[] = [];
  if (options.persist) {
    try {
      const stored = sessionStorage.getItem(storageKey);
      if (stored) {
        const parsed: unknown = JSON.parse(stored);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          "version" in parsed &&
          parsed.version === 1 &&
          "provider" in parsed &&
          parsed.provider === provider &&
          "documents" in parsed &&
          Array.isArray(parsed.documents)
        ) {
          const validDocs: ReplayDocument[] = [];
          let allValid = true;
          for (const doc of parsed.documents) {
            if (
              typeof doc === "object" &&
              doc !== null &&
              "documentId" in doc &&
              typeof doc.documentId === "string" &&
              "events" in doc &&
              Array.isArray(doc.events)
            ) {
              const docEvents: RrwebEvent[] = [];
              for (const ev of doc.events) {
                if (
                  typeof ev === "object" &&
                  ev !== null &&
                  "type" in ev &&
                  typeof ev.type === "number" &&
                  "timestamp" in ev &&
                  typeof ev.timestamp === "number"
                ) {
                  docEvents.push({
                    type: ev.type,
                    timestamp: ev.timestamp,
                    ...("data" in ev ? { data: ev.data } : {}),
                  });
                }
              }
              validDocs.push({
                documentId: doc.documentId,
                url: "url" in doc && typeof doc.url === "string" ? doc.url : "",
                events: docEvents,
                ...("truncated" in doc && typeof doc.truncated === "boolean"
                  ? { truncated: doc.truncated }
                  : {}),
                ...("storageError" in doc &&
                (doc.storageError === null || typeof doc.storageError === "string")
                  ? { storageError: doc.storageError }
                  : {}),
              });
            } else {
              allValid = false;
              break;
            }
          }
          if (allValid) {
            earlierDocuments.push(...validDocs);
            if ("runId" in parsed && typeof parsed.runId === "string") {
              earlierRunId = parsed.runId;
            }
          }
        }
      }
    } catch {
      storageError = "Tab storage unavailable; navigation history may be missing";
    }
  }

  const metadata: Omit<Recording, "documents" | "truncated" | "missingPages"> = {
    version,
    provider,
    recorderVersion: options.recorderVersion,
    testedIdentity: options.testedIdentity,
    runId: options.runId || earlierRunId || uuid(),
    caseId: options.caseId || "manual",
    source: options.source,
    testedCommit: options.testedCommit || "unknown",
  };
  const current: ReplayDocument = {
    documentId,
    url: location.href,
    events,
    truncated: false,
    storageError,
  };
  const documents: ReplayDocument[] = [...earlierDocuments, current];
  for (const doc of documents) {
    eventCount += doc.events.length;
  }

  function persist() {
    if (!options.persist || cleared) return;
    current.truncated = truncated;
    current.storageError = storageError;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ ...metadata, documents }));
    } catch {
      current.storageError = storageError =
        "Saving tab storage failed; later navigation may lose this document";
    }
  }

  function flush(isFinal = false) {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (options.persist) return;
    if (batchLines.length === 0 && !isFinal) return;
    const sendBatch = window.__uiVerifyReplayBatch;
    if (!sendBatch) {
      truncated = true;
      return;
    }
    const lines = batchLines;
    const count = lines.length;
    const ndjson = count > 0 ? `${lines.join("\n")}\n` : "";
    const firstTs = batchFirstTs;
    const lastTs = batchLastTs;
    const hasSnapshot = batchHasSnapshot;
    const hasEnd = batchHasEnd;
    batchLines = [];
    batchBytes = 0;
    batchHasSnapshot = false;
    batchHasEnd = false;
    batchFirstTs = undefined;
    batchLastTs = undefined;
    if (count === 0 && !isFinal) return;
    const task = sendBatch({
      documentId,
      url: location.href,
      ndjson,
      count,
      ...(firstTs !== undefined ? { firstTs } : {}),
      ...(lastTs !== undefined ? { lastTs } : {}),
      ...(hasSnapshot ? { hasSnapshot: true } : {}),
      ...(hasEnd ? { hasEnd: true } : {}),
      ...(isFinal ? { final: true } : {}),
    })
      .then((res) => {
        if (res && typeof res === "object" && "truncated" in res && res.truncated) {
          truncated = true;
        }
      })
      .catch(() => {
        // Ignore promise rejection when page unloads mid-ack; CDP already emitted the binding call.
      });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }

  function emit(raw: eventWithTime) {
    if (stopped || truncated) return;
    eventCount++;
    if (options.persist) {
      events.push({
        type: raw.type,
        timestamp: raw.timestamp,
        ...("data" in raw ? { data: raw.data } : {}),
      });
      return;
    }
    const line = JSON.stringify(raw);
    const size = encoder.encode(line).length + 1;
    batchLines.push(line);
    batchBytes += size;
    if (raw.type === 2) batchHasSnapshot = true;
    if (
      raw.type === 5 &&
      typeof raw.data === "object" &&
      raw.data !== null &&
      "tag" in raw.data &&
      raw.data.tag === "ui-verify" &&
      "payload" in raw.data &&
      typeof raw.data.payload === "object" &&
      raw.data.payload !== null &&
      "kind" in raw.data.payload &&
      raw.data.payload.kind === "end"
    ) {
      batchHasEnd = true;
    }
    if (batchFirstTs === undefined) batchFirstTs = raw.timestamp;
    batchLastTs = raw.timestamp;
    if (batchBytes >= FLUSH_BATCH_BYTES) {
      flush(false);
    } else if (flushTimer === undefined) {
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        flush(false);
      }, FLUSH_INTERVAL_MS);
    }
  }

  const clip = (value: unknown, max = 300): string =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  function textOf(root: Element | null, limit = 2000): string {
    if (!root) return "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    let node: Node | null;
    let count = 0;
    let length = 0;
    while ((node = walker.nextNode()) && count++ < 2000 && length < limit) {
      const element = node.parentElement;
      if (
        !element ||
        element.closest("script,style,noscript,input,textarea,select") ||
        element.closest('[hidden],[aria-hidden="true"]')
      ) {
        continue;
      }
      const style = getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        !element.getClientRects().length
      ) {
        continue;
      }
      const text = clip(node.textContent, limit - length);
      if (text) {
        parts.push(text);
        length += text.length + 1;
      }
    }
    return parts.join(" ").slice(0, limit);
  }

  const marker = (data: unknown) => {
    if (!stopped && booted) rrweb.record.addCustomEvent("ui-verify", data);
  };

  function state() {
    const url = location.href;
    if (url !== lastURL) {
      lastURL = url;
      marker({ kind: "navigation", url });
    }
    const text = textOf(document.querySelector("main") || document.body);
    if (text !== lastText) {
      lastText = text;
      marker({ kind: "state", text, bounded: text.length >= 2000, url: location.href });
    }
  }

  const targetOf = (target: EventTarget | null): string => {
    if (!(target instanceof Element)) return "";
    const label =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
        ? target.labels?.[0]
        : undefined;
    return clip(
      target.getAttribute("aria-label") ||
        (label ? textOf(label, 100) : "") ||
        textOf(target, 100) ||
        target.tagName,
      100,
    );
  };

  const inputValue = (target: EventTarget | null): string => {
    if (
      !(
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      )
    ) {
      return "";
    }
    return clip(target.value, 100);
  };

  function action(event: Event) {
    marker({
      kind: event.type,
      target: targetOf(event.target),
      ...(event.type === "input" ? { value: inputValue(event.target) } : {}),
    });
    setTimeout(state, 0);
  }

  function error(event: Event) {
    let message = "Unhandled error";
    if (event instanceof ErrorEvent && event.message) {
      message = event.message;
    } else if (
      event instanceof PromiseRejectionEvent &&
      event.reason &&
      typeof event.reason === "object" &&
      "message" in event.reason &&
      typeof event.reason.message === "string"
    ) {
      message = event.reason.message;
    }
    marker({ kind: "error", message: clip(message) });
  }

  function boot() {
    if (stopped || booted) return;
    const neverMatch = /(?!)/;
    const nonceBytes = crypto.getRandomValues(new Uint32Array(2));
    const ignoreClass = `uv-never-${(nonceBytes[0] ?? 0).toString(36)}${(nonceBytes[1] ?? 0).toString(36)}`;
    const recordConfig = {
      emit,
      maskInputOptions: {},
      blockClass: neverMatch,
      maskTextClass: neverMatch,
      ignoreClass,
      inlineStylesheet: true,
      recordCanvas: false,
      collectFonts: false,
      recordAfter: "DOMContentLoaded",
      sampling: { mousemove: 100, scroll: 150 },
    } satisfies recordOptions<eventWithTime>;
    stopRecord = rrweb.record(recordConfig);
    booted = true;
    state();
    observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(state, 150);
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "class", "style"],
    });
  }

  for (const type of ["click", "input", "submit"]) document.addEventListener(type, action, true);
  window.addEventListener("error", error);
  window.addEventListener("unhandledrejection", error);

  const resourceObserver =
    typeof PerformanceObserver === "function"
      ? new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (
              "responseStatus" in entry &&
              typeof entry.responseStatus === "number" &&
              entry.responseStatus >= 400
            ) {
              marker({
                kind: "http-error",
                url: entry.name,
                status: entry.responseStatus,
              });
            }
          }
        })
      : null;
  try {
    resourceObserver?.observe({ type: "resource", buffered: true });
  } catch {
    /* Not supported in every browser. */
  }

  const interval = options.persist
    ? setInterval(() => {
        persist();
      }, 500)
    : null;

  async function stop() {
    if (!stopped) {
      if (booted) {
        state();
        marker({ kind: "end" });
      }
      stopRecord?.();
      stopped = true;
      clearTimeout(timer);
      clearInterval(interval ?? undefined);
      observer?.disconnect();
      resourceObserver?.disconnect();
      for (const type of ["click", "input", "submit"]) {
        document.removeEventListener(type, action, true);
      }
      window.removeEventListener("error", error);
      window.removeEventListener("unhandledrejection", error);
      if (!options.persist && booted) {
        flush(true);
      }
    }
    persist();
    await Promise.all(pending);
    return { documentId, eventCount, truncated, storageError };
  }

  async function exportReplay(): Promise<Recording> {
    await stop();
    return { ...metadata, documents, truncated };
  }

  window.uiVerifyReplay = {
    stop,
    export: exportReplay,
    async download() {
      const data = await exportReplay();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(data)], { type: "application/json" }),
      );
      link.download = "manual-replay.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    },
    async clear() {
      await stop();
      cleared = true;
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* Storage may be disabled. */
      }
      documents.length = 0;
      events.length = 0;
    },
  };

  window.addEventListener(
    "pagehide",
    () => {
      void stop();
    },
    { once: true },
  );

  function resume(event: PageTransitionEvent) {
    if (event.persisted && !cleared) {
      window.removeEventListener("pageshow", resume);
      delete window.uiVerifyReplay;
      installRecorder(options);
    }
  }
  window.addEventListener("pageshow", resume);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}
