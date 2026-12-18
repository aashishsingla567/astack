import { test } from "bun:test";
import assert from "node:assert/strict";
import { IncrementalSource } from "rrweb";
import {
  createBlobRewritePlugin,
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

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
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

test("blobRewrite plugin rewrites blob URLs across attributes, srcset, inline/adopted CSS, Font events, and vdom flush", () => {
  const controller = createBlobRewritePlugin("http://uv-assets.invalid");
  const sha1 = "a".repeat(64);
  const sha2 = "b".repeat(64);
  const blob1 = "blob:http://127.0.0.1:4100/11111111-1111-4111-8111-111111111111";
  const blob2 = "blob:http://127.0.0.1:4100/22222222-2222-4222-8222-222222222222";
  const target1 = `http://uv-assets.invalid/${sha1}`;
  const target2 = `http://uv-assets.invalid/${sha2}`;

  const events = [
    {
      type: 2,
      timestamp: 1000,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              tagName: "head",
              attributes: {},
              id: 2,
              childNodes: [
                {
                  type: 2,
                  tagName: "style",
                  attributes: { _cssText: `.bg{background-image:url("${blob2}")}` },
                  id: 3,
                  childNodes: [{ type: 3, textContent: `.bg2{background:url(${blob1})}`, id: 4 }],
                },
              ],
            },
            {
              type: 2,
              tagName: "body",
              attributes: {},
              id: 5,
              childNodes: [
                {
                  type: 2,
                  tagName: "img",
                  attributes: { src: `${blob1}#sym`, srcset: `${blob1} 1x, ${blob2} 2x` },
                  id: 6,
                  childNodes: [],
                },
              ],
            },
          ],
        },
      },
    },
    {
      type: 5,
      timestamp: 1010,
      data: {
        tag: "ui-verify",
        payload: { kind: "blob", url: blob1, sha256: sha1, type: "image/svg+xml" },
      },
    },
    {
      type: 5,
      timestamp: 1015,
      data: {
        tag: "ui-verify",
        payload: { kind: "blob", url: blob2, sha256: sha2, type: "font/woff2" },
      },
    },
    {
      type: 3,
      timestamp: 1020,
      data: {
        source: IncrementalSource.Font,
        family: "BlobFont",
        buffer: false,
        fontSource: `url(${blob2})`,
      },
    },
    {
      type: 3,
      timestamp: 1030,
      data: {
        source: IncrementalSource.StyleSheetRule,
        id: 3,
        adds: [{ rule: `.dyn{background:url('${blob1}')}` }],
      },
    },
    {
      type: 3,
      timestamp: 1040,
      data: {
        source: IncrementalSource.AdoptedStyleSheet,
        id: 1,
        styles: [{ styleId: 1, rules: [{ rule: `.adopted{content:url(${blob1})}` }] }],
      },
    },
    {
      type: 3,
      timestamp: 1050,
      data: {
        source: IncrementalSource.StyleDeclaration,
        id: 3,
        index: [0],
        set: { property: "background-image", value: `url(${blob1})` },
      },
    },
  ];

  const prepared = controller.prepareEvents(events);
  const snapJson = JSON.stringify(prepared[0]);
  assert.equal(snapJson.includes("blob:"), false);
  assert.ok(snapJson.includes(`${target1}#sym`));
  assert.ok(snapJson.includes(`${target1} 1x, ${target2} 2x`));
  assert.ok(snapJson.includes(target2));

  assert.equal(JSON.stringify(prepared[3]).includes(target2), true);
  assert.equal(JSON.stringify(prepared[4]).includes(target1), true);
  assert.equal(JSON.stringify(prepared[5]).includes(target1), true);
  assert.equal(JSON.stringify(prepared[6]).includes(target1), true);

  // Also test runtime plugin.onBuild + virtualDom mutation flush without prepareEvents.
  const harness = createTestReplayer({ usingVirtualDom: true });
  const domImg = new FakeDomElement({ src: blob1, style: `background:url(${blob2})` });
  controller.plugin.onBuild(domImg, { id: 20, replayer: harness.replayer });
  assert.equal(domImg.getAttribute("src"), target1);
  assert.equal(domImg.getAttribute("style"), `background:url(${target2})`);

  const vImg = new FakeRrElement("img", { src: blob2 });
  const materializedImg = new FakeDomElement({ src: blob2 });
  harness.vdomNodes.set(21, vImg);
  harness.domNodes.set(21, materializedImg);
  controller.plugin.handler(
    {
      type: 3,
      timestamp: 1100,
      data: {
        source: 0,
        texts: [],
        attributes: [{ id: 21, attributes: { src: blob2 } }],
        removes: [],
        adds: [],
      },
    },
    true,
    { replayer: harness.replayer },
  );
  assert.equal(vImg.attributes.src, target2);
  harness.emitFlush();
  assert.equal(materializedImg.getAttribute("src"), target2);

  controller.clear();
});
