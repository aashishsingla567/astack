import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  createCanvasTouchedPlugin,
  createStripHandlersPlugin,
  type PluginReplayerLike,
} from "../../src/render/plugins.ts";

class FakeDomElement {
  readonly nodeType = 1;
  private readonly store = new Map<string, string>();
  readonly attributes: {
    readonly length: number;
    item(index: number): { readonly name: string; readonly value: string } | null;
  };

  constructor(initial: Record<string, string>) {
    for (const [k, v] of Object.entries(initial)) {
      this.store.set(k, v);
    }
    const store = this.store;
    this.attributes = {
      get length() {
        return store.size;
      },
      item(index: number) {
        const entry = [...store.entries()][index];
        return entry ? { name: entry[0], value: entry[1] } : null;
      },
    };
  }

  setAttribute(name: string, value: string): void {
    this.store.set(name, value);
  }

  removeAttribute(name: string): void {
    this.store.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.store.get(name) ?? null;
  }
}

class FakeRrElement {
  readonly tagName: string;
  readonly attributes: Record<string, string>;

  constructor(tagName: string, initial: Record<string, string>) {
    this.tagName = tagName;
    this.attributes = { ...initial };
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }
}

function createTestReplayer({ usingVirtualDom = false } = {}) {
  const domNodes = new Map<number, unknown>();
  const vdomNodes = new Map<number, unknown>();
  const listeners = new Map<string, Array<() => void>>();

  const replayer: PluginReplayerLike = {
    usingVirtualDom,
    virtualDom: {
      mirror: {
        getNode: (id: number) => vdomNodes.get(id) ?? null,
      },
    },
    getMirror: () => ({
      getNode: (id: number) => domNodes.get(id) ?? null,
    }),
    on(event: string, handler: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return replayer;
    },
  };

  return {
    replayer,
    domNodes,
    vdomNodes,
    emitFlush() {
      for (const handler of listeners.get("flush") ?? []) {
        handler();
      }
    },
  };
}

test("stripHandlers strips on* and javascript/vbscript URLs on build and incremental mutations", () => {
  const { plugin } = createStripHandlersPlugin();
  const { replayer, domNodes, vdomNodes, emitFlush } = createTestReplayer({
    usingVirtualDom: false,
  });

  const domImg = new FakeDomElement({
    src: "https://example.test/ok.png",
    onerror: "window.__canary('img')",
    ONCLICK: "alert(1)",
    "data-safe": "kept",
  });
  domNodes.set(1, domImg);
  plugin.onBuild(domImg, { id: 1, replayer });
  assert.equal(domImg.getAttribute("src"), "https://example.test/ok.png");
  assert.equal(domImg.getAttribute("onerror"), null);
  assert.equal(domImg.getAttribute("ONCLICK"), null);
  assert.equal(domImg.getAttribute("data-safe"), "kept");

  const rrLink = new FakeRrElement("a", {
    href: "  \u0000JaVaScRiPt:alert(1)",
    poster: "vbscript:msgbox(1)",
    id: "safe-link",
  });
  plugin.onBuild(rrLink, { id: 2, replayer });
  assert.equal("href" in rrLink.attributes, false);
  assert.equal("poster" in rrLink.attributes, false);
  assert.equal(rrLink.attributes.id, "safe-link");

  // Incremental mutation adds onerror and javascript: href on DOM node (usingVirtualDom=false).
  domImg.setAttribute("onerror", "window.__canary('mut')");
  domImg.setAttribute("href", "javascript:void(0)");
  plugin.handler(
    {
      type: 3,
      timestamp: 1000,
      data: {
        source: 0,
        texts: [],
        attributes: [{ id: 1, attributes: { onerror: "window.__canary('mut')", href: "javascript:void(0)" } }],
        removes: [],
        adds: [],
      },
    },
    false,
    { replayer },
  );
  assert.equal(domImg.getAttribute("onerror"), null);
  assert.equal(domImg.getAttribute("href"), null);

  // Virtual DOM path sanitizes both virtual node immediately and materialized DOM node on flush.
  const vdomHarness = createTestReplayer({ usingVirtualDom: true });
  const vNode = new FakeRrElement("img", { onmouseenter: "bad()" });
  const flushedDomNode = new FakeDomElement({ onmouseenter: "bad()", alt: "ok" });
  vdomHarness.vdomNodes.set(7, vNode);
  vdomHarness.domNodes.set(7, flushedDomNode);
  plugin.handler(
    {
      type: 3,
      timestamp: 1100,
      data: {
        source: 0,
        texts: [],
        attributes: [{ id: 7, attributes: { onmouseenter: "bad()" } }],
        removes: [],
        adds: [],
      },
    },
    true,
    { replayer: vdomHarness.replayer },
  );
  assert.equal("onmouseenter" in vNode.attributes, false);
  assert.equal(flushedDomNode.getAttribute("onmouseenter"), "bad()");
  vdomHarness.emitFlush();
  assert.equal(flushedDomNode.getAttribute("onmouseenter"), null);
  assert.equal(flushedDomNode.getAttribute("alt"), "ok");

  // Ensure vdomNodes unused reference in first harness is clean.
  assert.equal(vdomNodes.size, 0);
  emitFlush();
});

test("canvasTouched records canvas builds, canvas mutations, and rr_dataURL mutations", () => {
  const { plugin, consume, clear } = createCanvasTouchedPlugin();
  const { replayer } = createTestReplayer();

  const canvasNode = { nodeType: 1, tagName: "CANVAS" };
  const divNode = { nodeType: 1, tagName: "DIV" };
  plugin.onBuild(canvasNode, { id: 10, replayer });
  plugin.onBuild(divNode, { id: 11, replayer });
  assert.deepEqual(consume(), [10]);
  assert.deepEqual(consume(), []);

  plugin.handler(
    {
      type: 3,
      timestamp: 100,
      data: { source: 9, id: 12, type: 0, commands: [] },
    },
    false,
    { replayer },
  );
  plugin.handler(
    {
      type: 3,
      timestamp: 110,
      data: {
        source: 0,
        texts: [],
        attributes: [
          { id: 13, attributes: { class: "active" } },
          { id: 14, attributes: { rr_dataURL: "data:image/png;base64,AAAA" } },
        ],
        removes: [],
        adds: [],
      },
    },
    false,
    { replayer },
  );
  assert.deepEqual(consume(), [12, 14]);
  plugin.onBuild(canvasNode, { id: 15, replayer });
  clear();
  assert.deepEqual(consume(), []);
});
