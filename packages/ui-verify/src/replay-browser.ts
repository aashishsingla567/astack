import type { RecorderOptions, Recording, ReplayDocument, RrwebEvent } from "./types.ts";

// Serialized into the page alongside the pinned upstream rrweb bundle.
// It must stay self-contained: only browser globals and the injected `rrweb`.
declare const rrweb: {
  record: {
    (options: {
      emit: (event: RrwebEvent) => void;
      maskAllInputs: boolean;
      maskTextSelector: string;
      blockSelector: string;
      inlineStylesheet: boolean;
      recordCanvas: boolean;
      collectFonts: boolean;
      sampling: { mousemove: number; scroll: number };
    }): (() => void) | undefined;
    addCustomEvent: (tag: string, payload: unknown) => void;
  };
};

/** Installs the self-contained rrweb + checkpoint recorder into a browser document. */
export function installRecorder(options: RecorderOptions) {
  if (window !== window.top || window.uiVerifyReplay) return;
  const version = 1;
  const provider = "rrweb";
  const documentId = crypto.randomUUID();
  const cleanURL = (value: string): string => {
    try {
      const u = new URL(value, location.href);
      return ["http:", "https:"].includes(u.protocol) ? u.origin + u.pathname : "";
    } catch {
      return "";
    }
  };
  const privateSelector = ".rr-block,.rr-mask,[data-replay-private],[data-replay-block]";
  const events: RrwebEvent[] = [];
  const pending = new Set<Promise<void>>();
  const storageKey = "ui-verify-replay-v1";
  let bytes = 0;
  let eventCount = 0;
  let truncated = false;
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
      if (stored && stored.length <= options.maxBytes * 2) {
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
          Array.isArray(parsed.documents) &&
          parsed.documents.length <= 128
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
    runId: options.runId || earlierRunId || crypto.randomUUID(),
    caseId: options.caseId || "manual",
    source: options.source,
    testedCommit: options.testedCommit || "unknown",
  };
  const current: ReplayDocument = {
    documentId,
    url: cleanURL(location.href),
    events,
    truncated: false,
    storageError,
  };
  if (earlierDocuments.length === 128) truncated = true;
  const documents: ReplayDocument[] = [
    ...earlierDocuments,
    ...(truncated ? [] : [current]),
  ];
  for (const doc of documents) {
    bytes += new TextEncoder().encode(JSON.stringify(doc)).length;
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

  // Remove query strings and fragments from URLs in rrweb snapshots/mutations as well as metadata.
  function sanitize(value: unknown, key = ""): unknown {
    if (
      typeof value === "string" &&
      ["href", "src", "action", "formaction", "poster", "data"].includes(key)
    ) {
      return cleanURL(value);
    }
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => sanitize(item));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, k)]));
  }

  function emit(raw: RrwebEvent) {
    if (stopped || truncated) return;
    const event: RrwebEvent = {
      type: raw.type,
      timestamp: raw.timestamp,
      ...(raw.data !== undefined ? { data: sanitize(raw.data) } : {}),
    };
    const size = new TextEncoder().encode(JSON.stringify(event)).length;
    if (bytes + size > options.maxBytes || eventCount >= 20_000) {
      truncated = true;
      return;
    }
    bytes += size;
    eventCount++;
    if (options.persist) {
      events.push(event);
    } else {
      const sendEvent = window.__uiVerifyReplayEvent;
      if (!sendEvent) {
        truncated = true;
        return;
      }
      const task = sendEvent({ documentId, event, url: cleanURL(location.href) }).catch(() => {
        truncated = true;
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }
  }

  const clip = (value: unknown, max = 300): string =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);

  function textOf(root: Element | null, limit = 2000): string {
    if (!root || root.closest(privateSelector)) return "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    let node: Node | null;
    let count = 0;
    let length = 0;
    while ((node = walker.nextNode()) && count++ < 2000 && length < limit) {
      const element = node.parentElement;
      if (
        !element ||
        element.closest("script,style,noscript,input,textarea,select," + privateSelector) ||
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
    if (!stopped) rrweb.record.addCustomEvent("ui-verify", data);
  };

  function state() {
    const url = cleanURL(location.href);
    if (url !== lastURL) {
      lastURL = url;
      marker({ kind: "navigation", url });
    }
    const text = textOf(document.querySelector("main") || document.body);
    if (text !== lastText) {
      lastText = text;
      marker({ kind: "state", text, bounded: text.length >= 2000, url: cleanURL(location.href) });
    }
  }

  const targetOf = (target: EventTarget | null): string => {
    if (!(target instanceof Element)) return target ? "" : "[private element]";
    if (target.closest(privateSelector)) return "[private element]";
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

  // Typed values stay masked unless the profile opts in for disposable fixture data; passwords always stay masked.
  const inputValue = (target: EventTarget | null): string => {
    if (
      !options.showInputValues ||
      !(
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) ||
      target.closest(privateSelector)
    ) {
      return "[masked]";
    }
    if (target instanceof HTMLInputElement && target.type === "password") return "[masked]";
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
    if (stopped) return;
    stopRecord = rrweb.record({
      emit,
      maskAllInputs: !options.showInputValues,
      maskTextSelector: ".rr-mask,[data-replay-private]",
      blockSelector: "[data-replay-block]",
      inlineStylesheet: true,
      recordCanvas: false,
      collectFonts: false,
      sampling: { mousemove: 100, scroll: 150 },
    });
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
                url: cleanURL(entry.name),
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
      state();
      marker({ kind: "end" });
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
