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
  peek(): number[];
  clear(): void;
}

export interface StripHandlersController {
  readonly plugin: StripHandlersPlugin;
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
    peek() {
      return [...touched];
    },
    clear() {
      touched.clear();
    },
  };
}
