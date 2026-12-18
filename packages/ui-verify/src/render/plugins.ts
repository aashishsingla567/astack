import type { ReplayPlugin, eventWithTime } from "rrweb";

export interface PluginMirrorLike {
  getNode(id: number): unknown;
}

export interface PluginReplayerLike {
  usingVirtualDom?: boolean;
  virtualDom?: { mirror: PluginMirrorLike };
  getMirror(): PluginMirrorLike;
  on(event: string, handler: () => void): unknown;
}

export interface StripHandlersPlugin extends ReplayPlugin {
  onBuild(node: unknown, context: { id: number; replayer: PluginReplayerLike }): void;
  handler(event: eventWithTime, isSync: boolean, context: { replayer: PluginReplayerLike }): void;
}

export interface CanvasTouchedPlugin extends ReplayPlugin {
  onBuild(node: unknown, context: { id: number; replayer: PluginReplayerLike }): void;
  handler(event: eventWithTime, isSync: boolean, context: { replayer: PluginReplayerLike }): void;
}

export interface CanvasTouchedController {
  readonly plugin: CanvasTouchedPlugin;
  consume(): number[];
  clear(): void;
}

export interface StripHandlersController {
  readonly plugin: StripHandlersPlugin;
}

export interface BlobEventLike {
  type: number;
  timestamp: number;
  data?: unknown;
}

export interface BlobRewritePlugin extends ReplayPlugin {
  onBuild(node: unknown, context: { id: number; replayer: PluginReplayerLike }): void;
  handler(event: eventWithTime, isSync: boolean, context: { replayer: PluginReplayerLike }): void;
}

export interface BlobRewriteController {
  readonly plugin: BlobRewritePlugin;
  indexEvents(events: readonly BlobEventLike[]): void;
  prepareEvents(events: readonly BlobEventLike[]): BlobEventLike[];
  clear(): void;
}

/**
 * Strips `on*` event handler attributes and `javascript:`/`vbscript:` URLs on snapshot
 * build and subsequent attribute mutations. Self-contained so `page.ts` can serialize it.
 */
export function createStripHandlersPlugin(): StripHandlersController {
  const EVENT_INCREMENTAL = 3;
  const SOURCE_MUTATION = 0;
  const URL_ATTRS = new Set([
    "href",
    "src",
    "xlink:href",
    "action",
    "formaction",
    "data",
    "poster",
    "cite",
    "background",
    "longdesc",
    "codebase",
    "usemap",
    "ping",
    "icon",
    "manifest",
    "archive",
  ]);

  interface DomAttrLike {
    readonly name: string;
    readonly value: string;
  }
  interface DomAttrMapLike {
    readonly length: number;
    item(index: number): DomAttrLike | null;
  }
  interface DomElementLike {
    readonly nodeType: number;
    readonly attributes: DomAttrMapLike;
    removeAttribute(name: string): void;
  }
  interface RrElementLike {
    readonly attributes: object;
    removeAttribute(name: string): void;
  }

  function isDomAttrMapLike(value: unknown): value is DomAttrMapLike {
    return (
      typeof value === "object" &&
      value !== null &&
      "length" in value &&
      typeof value.length === "number" &&
      "item" in value &&
      typeof value.item === "function"
    );
  }

  function isDomElementLike(node: unknown): node is DomElementLike {
    return (
      typeof node === "object" &&
      node !== null &&
      "nodeType" in node &&
      node.nodeType === 1 &&
      "removeAttribute" in node &&
      typeof node.removeAttribute === "function" &&
      "attributes" in node &&
      isDomAttrMapLike(node.attributes)
    );
  }

  function isRrElementLike(node: unknown): node is RrElementLike {
    return (
      typeof node === "object" &&
      node !== null &&
      "removeAttribute" in node &&
      typeof node.removeAttribute === "function" &&
      "attributes" in node &&
      typeof node.attributes === "object" &&
      node.attributes !== null &&
      !isDomAttrMapLike(node.attributes)
    );
  }

  function isUnsafeAttribute(name: string, value: string): boolean {
    const lowerName = name.toLowerCase();
    if (lowerName.startsWith("on")) return true;
    if (!URL_ATTRS.has(lowerName)) return false;
    const normalized = value.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
    return normalized.startsWith("javascript:") || normalized.startsWith("vbscript:");
  }

  function sanitizeNode(node: unknown): void {
    if (isDomElementLike(node)) {
      const toRemove: string[] = [];
      for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes.item(i);
        if (attr && isUnsafeAttribute(attr.name, attr.value)) {
          toRemove.push(attr.name);
        }
      }
      for (const name of toRemove) {
        node.removeAttribute(name);
      }
      return;
    }
    if (isRrElementLike(node)) {
      for (const [name, rawVal] of Object.entries(node.attributes)) {
        if (typeof rawVal === "string" && isUnsafeAttribute(name, rawVal)) {
          node.removeAttribute(name);
        }
      }
    }
  }

  const flushListeners = new WeakMap<PluginReplayerLike, Set<number>>();

  function ensureFlushListener(replayer: PluginReplayerLike): Set<number> {
    let pending = flushListeners.get(replayer);
    if (!pending) {
      pending = new Set<number>();
      const queue = pending;
      flushListeners.set(replayer, queue);
      replayer.on("flush", () => {
        if (queue.size === 0) return;
        const mirror = replayer.getMirror();
        for (const id of queue) {
          sanitizeNode(mirror.getNode(id));
        }
        queue.clear();
      });
    }
    return pending;
  }

  const plugin: StripHandlersPlugin = {
    onBuild(node, { replayer }) {
      ensureFlushListener(replayer);
      sanitizeNode(node);
    },
    handler(event: eventWithTime, _isSync, { replayer }) {
      if (event.type !== EVENT_INCREMENTAL) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      if (!("source" in data) || data.source !== SOURCE_MUTATION) return;
      if (!("attributes" in data) || !Array.isArray(data.attributes)) return;

      const pending = ensureFlushListener(replayer);
      const domMirror = replayer.getMirror();
      const vdomMirror = replayer.virtualDom?.mirror;

      for (const entry of data.attributes) {
        if (typeof entry !== "object" || entry === null) continue;
        if (!("id" in entry) || typeof entry.id !== "number") continue;
        if (replayer.usingVirtualDom && vdomMirror) {
          sanitizeNode(vdomMirror.getNode(entry.id));
          pending.add(entry.id);
        } else {
          sanitizeNode(domMirror.getNode(entry.id));
        }
      }
    },
  };

  return { plugin };
}

/**
 * Records mirror node IDs of `<canvas>` elements built or mutated during replay seeks.
 * Self-contained so `page.ts` can serialize it.
 */
export function createCanvasTouchedPlugin(): CanvasTouchedController {
  const EVENT_INCREMENTAL = 3;
  const SOURCE_MUTATION = 0;
  const SOURCE_CANVAS = 9;
  const touched = new Set<number>();

  const plugin: CanvasTouchedPlugin = {
    onBuild(node, { id }) {
      if (
        typeof node === "object" &&
        node !== null &&
        "nodeType" in node &&
        node.nodeType === 1 &&
        "tagName" in node &&
        typeof node.tagName === "string" &&
        node.tagName.toUpperCase() === "CANVAS"
      ) {
        touched.add(id);
      }
    },
    handler(event: eventWithTime) {
      if (event.type !== EVENT_INCREMENTAL) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null || !("source" in data)) return;

      if (data.source === SOURCE_CANVAS) {
        if ("id" in data && typeof data.id === "number") {
          touched.add(data.id);
        }
        return;
      }

      if (
        data.source === SOURCE_MUTATION &&
        "attributes" in data &&
        Array.isArray(data.attributes)
      ) {
        for (const entry of data.attributes) {
          if (typeof entry !== "object" || entry === null) continue;
          if (!("id" in entry) || typeof entry.id !== "number") continue;
          if (
            "attributes" in entry &&
            typeof entry.attributes === "object" &&
            entry.attributes !== null &&
            "rr_dataURL" in entry.attributes
          ) {
            touched.add(entry.id);
          }
        }
      }
    },
  };

  return {
    plugin,
    consume() {
      const ids = [...touched];
      touched.clear();
      return ids;
    },
    clear() {
      touched.clear();
    },
  };
}

/**
 * Rewrites recorded `blob:` URLs to offline `blobOrigin/<sha256>` sidecar URLs across
 * DOM nodes, inline/adopted stylesheets, `_cssText`, and `Font` events. Self-contained
 * so `page.ts` can serialize it.
 */
export function createBlobRewritePlugin(
  blobOrigin = "http://uv-assets.invalid",
): BlobRewriteController {
  const EVENT_FULL_SNAPSHOT = 2;
  const EVENT_INCREMENTAL = 3;
  const EVENT_CUSTOM = 5;
  const SOURCE_MUTATION = 0;
  const SOURCE_FONT = 8;
  const SOURCE_STYLESHEET_RULE = 10;
  const SOURCE_ADOPTED_STYLESHEET = 11;
  const SOURCE_STYLE_DECLARATION = 12;
  const NODE_ELEMENT = 2;
  const NODE_TEXT = 3;
  const baseOrigin = blobOrigin.replace(/\/+$/, "");

  const REWRITE_ATTRS = new Set([
    "href",
    "src",
    "xlink:href",
    "action",
    "formaction",
    "data",
    "poster",
    "cite",
    "background",
    "longdesc",
    "codebase",
    "usemap",
    "ping",
    "icon",
    "manifest",
    "archive",
    "srcset",
    "style",
    "_cssText",
    "_csstext",
  ]);

  const blobMap = new Map<string, string>();
  const flushListeners = new WeakMap<PluginReplayerLike, Set<number>>();

  interface DomAttrLike {
    readonly name: string;
    readonly value: string;
  }
  interface DomAttrMapLike {
    readonly length: number;
    item(index: number): DomAttrLike | null;
  }
  interface DomElementLike {
    readonly nodeType: number;
    readonly attributes: DomAttrMapLike;
    readonly tagName?: unknown;
    readonly childNodes?: { readonly length: number; item?(index: number): unknown; [index: number]: unknown };
    setAttribute(name: string, value: string): void;
  }
  interface RrElementLike {
    readonly attributes: object;
    readonly tagName?: unknown;
    readonly childNodes?: { readonly length: number; [index: number]: unknown };
    setAttribute(name: string, value: string): void;
  }
  interface TextNodeLike {
    readonly nodeType: number;
    textContent: string | null;
    readonly parentNode?: unknown;
  }

  function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = v;
    }
    return out;
  }

  function isDomAttrMapLike(value: unknown): value is DomAttrMapLike {
    return (
      typeof value === "object" &&
      value !== null &&
      "length" in value &&
      typeof value.length === "number" &&
      "item" in value &&
      typeof value.item === "function"
    );
  }

  function isDomElementLike(node: unknown): node is DomElementLike {
    return (
      typeof node === "object" &&
      node !== null &&
      "nodeType" in node &&
      node.nodeType === 1 &&
      "setAttribute" in node &&
      typeof node.setAttribute === "function" &&
      "attributes" in node &&
      isDomAttrMapLike(node.attributes)
    );
  }

  function isRrElementLike(node: unknown): node is RrElementLike {
    return (
      typeof node === "object" &&
      node !== null &&
      "setAttribute" in node &&
      typeof node.setAttribute === "function" &&
      "attributes" in node &&
      typeof node.attributes === "object" &&
      node.attributes !== null &&
      !isDomAttrMapLike(node.attributes)
    );
  }

  function isTextNodeLike(node: unknown): node is TextNodeLike {
    return (
      typeof node === "object" &&
      node !== null &&
      "nodeType" in node &&
      node.nodeType === 3 &&
      "textContent" in node &&
      (typeof node.textContent === "string" || node.textContent === null)
    );
  }

  function isStyleTag(node: unknown): boolean {
    if (typeof node !== "object" || node === null) return false;
    if ("tagName" in node && typeof node.tagName === "string") {
      return node.tagName.toUpperCase() === "STYLE";
    }
    if ("nodeName" in node && typeof node.nodeName === "string") {
      return node.nodeName.toUpperCase() === "STYLE";
    }
    return false;
  }

  function isRewritableAttr(name: string): boolean {
    return REWRITE_ATTRS.has(name) || REWRITE_ATTRS.has(name.toLowerCase());
  }

  function rewriteBlobText(text: string): string {
    if (blobMap.size === 0 || !text.includes("blob:")) return text;
    return text.replace(/blob:[^\s"'()<>;,]+/g, (candidate) => {
      const direct = blobMap.get(candidate);
      if (direct !== undefined) return direct;
      const hashIdx = candidate.indexOf("#");
      if (hashIdx !== -1) {
        const base = blobMap.get(candidate.slice(0, hashIdx));
        if (base !== undefined) return `${base}${candidate.slice(hashIdx)}`;
      }
      return candidate;
    });
  }

  function learnFromEvent(event: BlobEventLike): void {
    if (event.type !== EVENT_CUSTOM || !isPlainRecord(event.data)) return;
    if (event.data.tag !== "ui-verify" || !isPlainRecord(event.data.payload)) return;
    const payload = event.data.payload;
    if (
      payload.kind === "blob" &&
      typeof payload.url === "string" &&
      typeof payload.sha256 === "string" &&
      payload.sha256.length > 0
    ) {
      blobMap.set(payload.url, `${baseOrigin}/${payload.sha256}`);
    }
  }

  function rewriteLiveNode(node: unknown): void {
    if (isDomElementLike(node)) {
      const updates: Array<[string, string]> = [];
      for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes.item(i);
        if (!attr || !isRewritableAttr(attr.name)) continue;
        const rewritten = rewriteBlobText(attr.value);
        if (rewritten !== attr.value) updates.push([attr.name, rewritten]);
      }
      for (const [name, value] of updates) {
        node.setAttribute(name, value);
      }
      if (isStyleTag(node) && node.childNodes && typeof node.childNodes.length === "number") {
        for (let i = 0; i < node.childNodes.length; i++) {
          const child =
            typeof node.childNodes.item === "function"
              ? node.childNodes.item(i)
              : node.childNodes[i];
          if (isTextNodeLike(child) && typeof child.textContent === "string") {
            const rewritten = rewriteBlobText(child.textContent);
            if (rewritten !== child.textContent) child.textContent = rewritten;
          }
        }
      }
      return;
    }

    if (isRrElementLike(node)) {
      for (const [name, rawVal] of Object.entries(node.attributes)) {
        if (!isRewritableAttr(name) || typeof rawVal !== "string") continue;
        const rewritten = rewriteBlobText(rawVal);
        if (rewritten !== rawVal) node.setAttribute(name, rewritten);
      }
      if (isStyleTag(node) && node.childNodes && typeof node.childNodes.length === "number") {
        for (let i = 0; i < node.childNodes.length; i++) {
          const child = node.childNodes[i];
          if (isTextNodeLike(child) && typeof child.textContent === "string") {
            const rewritten = rewriteBlobText(child.textContent);
            if (rewritten !== child.textContent) child.textContent = rewritten;
          }
        }
      }
      return;
    }

    if (isTextNodeLike(node) && typeof node.textContent === "string" && isStyleTag(node.parentNode)) {
      const rewritten = rewriteBlobText(node.textContent);
      if (rewritten !== node.textContent) node.textContent = rewritten;
    }
  }

  function ensureFlushListener(replayer: PluginReplayerLike): Set<number> {
    let pending = flushListeners.get(replayer);
    if (!pending) {
      pending = new Set<number>();
      const queue = pending;
      flushListeners.set(replayer, queue);
      replayer.on("flush", () => {
        if (queue.size === 0) return;
        const mirror = replayer.getMirror();
        for (const id of queue) {
          rewriteLiveNode(mirror.getNode(id));
        }
        queue.clear();
      });
    }
    return pending;
  }

  function rewriteAttrsRecord(rawAttrs: Record<string, unknown>): Record<string, unknown> | null {
    let nextAttrs: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (typeof v !== "string" || !isRewritableAttr(k)) continue;
      const rewritten = rewriteBlobText(v);
      if (rewritten !== v) {
        if (!nextAttrs) nextAttrs = cloneRecord(rawAttrs);
        nextAttrs[k] = rewritten;
      }
    }
    return nextAttrs;
  }

  function rewriteSerializedNode(rawNode: unknown, inStyle: boolean): unknown {
    if (!isPlainRecord(rawNode)) return rawNode;
    const nodeType = rawNode.type;
    const childInStyle =
      inStyle ||
      (nodeType === NODE_ELEMENT &&
        typeof rawNode.tagName === "string" &&
        rawNode.tagName.toUpperCase() === "STYLE");

    let changed = false;
    let nextAttrs: unknown = rawNode.attributes;
    if (nodeType === NODE_ELEMENT && isPlainRecord(rawNode.attributes)) {
      const updated = rewriteAttrsRecord(rawNode.attributes);
      if (updated) {
        nextAttrs = updated;
        changed = true;
      }
    }

    let nextText: unknown = rawNode.textContent;
    if (childInStyle && nodeType === NODE_TEXT && typeof rawNode.textContent === "string") {
      const rewritten = rewriteBlobText(rawNode.textContent);
      if (rewritten !== rawNode.textContent) {
        nextText = rewritten;
        changed = true;
      }
    }

    let nextChildren: unknown = rawNode.childNodes;
    if (Array.isArray(rawNode.childNodes)) {
      let childChanged = false;
      const mapped = rawNode.childNodes.map((child) => {
        const updatedChild = rewriteSerializedNode(child, childInStyle);
        if (updatedChild !== child) childChanged = true;
        return updatedChild;
      });
      if (childChanged) {
        nextChildren = mapped;
        changed = true;
      }
    }

    if (!changed) return rawNode;
    const out = cloneRecord(rawNode);
    if (nextAttrs !== rawNode.attributes) out.attributes = nextAttrs;
    if (nextText !== rawNode.textContent) out.textContent = nextText;
    if (nextChildren !== rawNode.childNodes) out.childNodes = nextChildren;
    return out;
  }

  function rewriteRuleList(rawList: unknown): unknown {
    if (!Array.isArray(rawList)) return rawList;
    let changed = false;
    const mapped = rawList.map((entry) => {
      if (!isPlainRecord(entry) || typeof entry.rule !== "string") return entry;
      const rewritten = rewriteBlobText(entry.rule);
      if (rewritten === entry.rule) return entry;
      changed = true;
      const next = cloneRecord(entry);
      next.rule = rewritten;
      return next;
    });
    return changed ? mapped : rawList;
  }

  function rewriteEvent(ev: BlobEventLike): BlobEventLike {
    if (ev.type === EVENT_FULL_SNAPSHOT && isPlainRecord(ev.data)) {
      const updatedNode = rewriteSerializedNode(ev.data.node, false);
      if (updatedNode === ev.data.node) return ev;
      const nextData = cloneRecord(ev.data);
      nextData.node = updatedNode;
      return { ...ev, data: nextData };
    }
    if (ev.type !== EVENT_INCREMENTAL || !isPlainRecord(ev.data)) return ev;

    const src = ev.data.source;
    if (src === SOURCE_MUTATION) {
      let changed = false;
      const nextData = cloneRecord(ev.data);

      if (Array.isArray(ev.data.adds)) {
        let addsChanged = false;
        const mappedAdds = ev.data.adds.map((entry) => {
          if (!isPlainRecord(entry)) return entry;
          const updatedNode = rewriteSerializedNode(entry.node, false);
          if (updatedNode === entry.node) return entry;
          addsChanged = true;
          const nextEntry = cloneRecord(entry);
          nextEntry.node = updatedNode;
          return nextEntry;
        });
        if (addsChanged) {
          nextData.adds = mappedAdds;
          changed = true;
        }
      }

      if (Array.isArray(ev.data.attributes)) {
        let attrsChanged = false;
        const mappedAttrs = ev.data.attributes.map((entry) => {
          if (!isPlainRecord(entry) || !isPlainRecord(entry.attributes)) return entry;
          const updated = rewriteAttrsRecord(entry.attributes);
          if (!updated) return entry;
          attrsChanged = true;
          const nextEntry = cloneRecord(entry);
          nextEntry.attributes = updated;
          return nextEntry;
        });
        if (attrsChanged) {
          nextData.attributes = mappedAttrs;
          changed = true;
        }
      }

      if (Array.isArray(ev.data.texts)) {
        let textsChanged = false;
        const mappedTexts = ev.data.texts.map((entry) => {
          if (!isPlainRecord(entry) || typeof entry.value !== "string") return entry;
          const rewritten = rewriteBlobText(entry.value);
          if (rewritten === entry.value) return entry;
          textsChanged = true;
          const nextEntry = cloneRecord(entry);
          nextEntry.value = rewritten;
          return nextEntry;
        });
        if (textsChanged) {
          nextData.texts = mappedTexts;
          changed = true;
        }
      }

      return changed ? { ...ev, data: nextData } : ev;
    }

    if (src === SOURCE_FONT && typeof ev.data.fontSource === "string") {
      const rewritten = rewriteBlobText(ev.data.fontSource);
      if (rewritten === ev.data.fontSource) return ev;
      const nextData = cloneRecord(ev.data);
      nextData.fontSource = rewritten;
      return { ...ev, data: nextData };
    }

    if (src === SOURCE_STYLESHEET_RULE) {
      let changed = false;
      const nextData = cloneRecord(ev.data);
      const nextAdds = rewriteRuleList(ev.data.adds);
      if (nextAdds !== ev.data.adds) {
        nextData.adds = nextAdds;
        changed = true;
      }
      if (typeof ev.data.replace === "string") {
        const rewritten = rewriteBlobText(ev.data.replace);
        if (rewritten !== ev.data.replace) {
          nextData.replace = rewritten;
          changed = true;
        }
      }
      if (typeof ev.data.replaceSync === "string") {
        const rewritten = rewriteBlobText(ev.data.replaceSync);
        if (rewritten !== ev.data.replaceSync) {
          nextData.replaceSync = rewritten;
          changed = true;
        }
      }
      return changed ? { ...ev, data: nextData } : ev;
    }

    if (src === SOURCE_ADOPTED_STYLESHEET && Array.isArray(ev.data.styles)) {
      let changed = false;
      const mappedStyles = ev.data.styles.map((style) => {
        if (!isPlainRecord(style)) return style;
        const nextRules = rewriteRuleList(style.rules);
        if (nextRules === style.rules) return style;
        changed = true;
        const nextStyle = cloneRecord(style);
        nextStyle.rules = nextRules;
        return nextStyle;
      });
      if (!changed) return ev;
      const nextData = cloneRecord(ev.data);
      nextData.styles = mappedStyles;
      return { ...ev, data: nextData };
    }

    if (
      src === SOURCE_STYLE_DECLARATION &&
      isPlainRecord(ev.data.set) &&
      typeof ev.data.set.value === "string"
    ) {
      const rewritten = rewriteBlobText(ev.data.set.value);
      if (rewritten === ev.data.set.value) return ev;
      const nextSet = cloneRecord(ev.data.set);
      nextSet.value = rewritten;
      const nextData = cloneRecord(ev.data);
      nextData.set = nextSet;
      return { ...ev, data: nextData };
    }

    return ev;
  }

  const plugin: BlobRewritePlugin = {
    onBuild(node, { replayer }) {
      ensureFlushListener(replayer);
      rewriteLiveNode(node);
    },
    handler(event: eventWithTime, _isSync, { replayer }) {
      learnFromEvent(event);
      if (event.type !== EVENT_INCREMENTAL) return;
      const data: unknown = event.data;
      if (!isPlainRecord(data) || data.source !== SOURCE_MUTATION) return;

      const pending = ensureFlushListener(replayer);
      const domMirror = replayer.getMirror();
      const vdomMirror = replayer.virtualDom?.mirror;

      const touchId = (id: number) => {
        if (replayer.usingVirtualDom && vdomMirror) {
          rewriteLiveNode(vdomMirror.getNode(id));
          pending.add(id);
        } else {
          rewriteLiveNode(domMirror.getNode(id));
        }
      };

      if (Array.isArray(data.attributes)) {
        for (const entry of data.attributes) {
          if (isPlainRecord(entry) && typeof entry.id === "number") {
            touchId(entry.id);
          }
        }
      }
      if (Array.isArray(data.texts)) {
        for (const entry of data.texts) {
          if (isPlainRecord(entry) && typeof entry.id === "number") {
            touchId(entry.id);
          }
        }
      }
    },
  };

  return {
    plugin,
    indexEvents(events) {
      for (const ev of events) learnFromEvent(ev);
    },
    prepareEvents(events) {
      for (const ev of events) learnFromEvent(ev);
      if (blobMap.size === 0) return [...events];
      return events.map(rewriteEvent);
    },
    clear() {
      blobMap.clear();
    },
  };
}
