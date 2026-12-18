import type { eventWithTime, record, recordOptions } from "rrweb";

// Serialized into the page alongside the pinned upstream rrweb bundle.
// It must stay self-contained: only browser globals and the injected `rrweb`.
declare const rrweb: {
  record: typeof record;
};

/** Installs the self-contained unmasked rrweb + checkpoint recorder into a browser document. */
export function installRecorder() {
  if (window !== window.top || window.uiVerifyReplay) return;
  if (location.href === "about:blank") return;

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

  const pending = new Set<Promise<void>>();
  const pendingBlobs = new Set<Promise<void>>();
  const bufferedBlobMarkers: unknown[] = [];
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
  let deliveryError: string | null = null;
  let stopRecord: (() => void) | undefined;
  let observer: MutationObserver | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastText: string | undefined;
  let lastURL: string | undefined;

  function flush(isFinal = false) {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (batchLines.length === 0 && !isFinal) return;
    const sendBatch = window.__uiVerifyReplayBatch;
    if (!sendBatch) {
      deliveryError ??= "Missing __uiVerifyReplayBatch sink";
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
      hasSnapshot,
      hasEnd,
      ...(isFinal ? { final: true } : {}),
    })
      .then((res) => {
        if (res && typeof res === "object" && "truncated" in res && res.truncated) {
          truncated = true;
        }
      })
      .catch((e: unknown) => {
        deliveryError ??= String(e);
        truncated = true;
      });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }

  function emit(raw: eventWithTime) {
    if (stopped || truncated) return;
    eventCount++;
    const line = JSON.stringify(raw);
    const size = line.length + 1;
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

  const toBase64 = (bytes: Uint8Array): string => {
    const chunkSize = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      parts.push(String.fromCharCode(...slice));
    }
    return btoa(parts.join(""));
  };

  const origCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = function createObjectURLWrapper(
    obj: Parameters<typeof URL.createObjectURL>[0],
  ): string {
    const url = origCreateObjectURL.call(URL, obj);
    if (obj instanceof Blob && !stopped && !truncated) {
      const mimeType = obj.type || "application/octet-stream";
      const sendBlob = window.__uiVerifyReplayBlob;
      if (sendBlob && typeof obj.arrayBuffer === "function") {
        const task = obj
          .arrayBuffer()
          .then((buf) => sendBlob({ dataBase64: toBase64(new Uint8Array(buf)), type: mimeType }))
          .then((res) => {
            if (stopped || truncated) return;
            if (res && typeof res === "object" && "truncated" in res && res.truncated) {
              truncated = true;
              return;
            }
            if (
              res &&
              typeof res === "object" &&
              "sha256" in res &&
              typeof res.sha256 === "string" &&
              res.sha256
            ) {
              const payload = {
                kind: "blob",
                url,
                sha256: res.sha256,
                type: mimeType,
              };
              if (booted) {
                marker(payload);
              } else {
                bufferedBlobMarkers.push(payload);
              }
            }
          })
          .catch((e: unknown) => {
            deliveryError ??= String(e);
            truncated = true;
          });
        pendingBlobs.add(task);
        void task.finally(() => pendingBlobs.delete(task));
      }
    }
    return url;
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
    for (const buffered of bufferedBlobMarkers.splice(0)) {
      marker(buffered);
    }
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

  let stopPromise:
    | Promise<{
        documentId: string;
        eventCount: number;
        truncated: boolean;
        deliveryError: string | null;
      }>
    | undefined;

  async function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      URL.createObjectURL = origCreateObjectURL;
      if (pendingBlobs.size > 0) {
        await Promise.all([...pendingBlobs]);
      }
      if (!stopped) {
        if (booted) {
          for (const buffered of bufferedBlobMarkers.splice(0)) {
            marker(buffered);
          }
          state();
          marker({ kind: "end" });
        }
        stopRecord?.();
        stopped = true;
        clearTimeout(timer);
        observer?.disconnect();
        for (const type of ["click", "input", "submit"]) {
          document.removeEventListener(type, action, true);
        }
        window.removeEventListener("error", error);
        window.removeEventListener("unhandledrejection", error);
        if (booted) {
          flush(true);
        }
      }
      await Promise.all(pending);
      return { documentId, eventCount, truncated, deliveryError };
    })();
    return stopPromise;
  }

  window.uiVerifyReplay = {
    stop,
    mark: marker,
  };

  window.addEventListener(
    "pagehide",
    () => {
      void stop();
    },
    { once: true },
  );

  function resume(event: PageTransitionEvent) {
    if (event.persisted) {
      window.removeEventListener("pageshow", resume);
      delete window.uiVerifyReplay;
      installRecorder();
    }
  }
  window.addEventListener("pageshow", resume);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}
