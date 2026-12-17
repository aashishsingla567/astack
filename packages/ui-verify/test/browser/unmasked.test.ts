import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { readBundleAsRecording } from "../../src/bundle.ts";
import { attachCapture } from "../../src/capture/attach.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { type RrwebEvent } from "../../src/schemas.ts";
import { isRecord } from "../../src/util.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function collectSnapshotText(node: unknown, out: string[]): void {
  if (!isRecord(node)) return;
  if (typeof node.textContent === "string" && node.textContent.length > 0) {
    out.push(node.textContent);
  }
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) collectSnapshotText(child, out);
  }
}

function collectSnapshotAttributes(
  node: unknown,
  out: Array<{ tagName: string; attributes: Record<string, unknown> }>,
): void {
  if (!isRecord(node)) return;
  if (typeof node.tagName === "string" && isRecord(node.attributes)) {
    out.push({ tagName: node.tagName, attributes: node.attributes });
  }
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) collectSnapshotAttributes(child, out);
  }
}

function collectRrwebData(events: RrwebEvent[]) {
  const inputs: string[] = [];
  const texts: string[] = [];
  const metaHrefs: string[] = [];
  const snapshotAttrs: Array<{ tagName: string; attributes: Record<string, unknown> }> = [];

  for (const event of events) {
    // Ignore ui-verify custom markers: prove rrweb's own events carry the unmasked data.
    if (event.type === EventType.Custom) continue;
    if (!isRecord(event.data)) continue;
    if (event.type === EventType.Meta && typeof event.data.href === "string") {
      metaHrefs.push(event.data.href);
    } else if (event.type === EventType.FullSnapshot) {
      collectSnapshotText(event.data.node, texts);
      collectSnapshotAttributes(event.data.node, snapshotAttrs);
    } else if (event.type === EventType.IncrementalSnapshot) {
      if (event.data.source === 5 && typeof event.data.text === "string") {
        inputs.push(event.data.text);
      } else if (event.data.source === 0) {
        if (Array.isArray(event.data.adds)) {
          for (const add of event.data.adds) {
            if (isRecord(add)) collectSnapshotText(add.node, texts);
          }
        }
        if (Array.isArray(event.data.texts)) {
          for (const item of event.data.texts) {
            if (isRecord(item) && typeof item.value === "string") {
              texts.push(item.value);
            }
          }
        }
      }
    }
  }
  return { inputs, texts, metaHrefs, snapshotAttrs };
}

test("records text, password, textarea, select, contenteditable, URLs, and privacy markers verbatim in rrweb events", async () => {
  const dataUri =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Unmasked capture fixture</title></head>
<body>
  <input id="txt" type="text" aria-label="Text field">
  <input id="pwd" type="password" aria-label="Password field">
  <textarea id="ta" aria-label="Notes field"></textarea>
  <select id="sel" aria-label="Fruit field">
    <option value="Apple">Apple</option>
    <option value="Mango">Mango</option>
  </select>
  <div id="ce" contenteditable="true" aria-label="Editable field" style="min-height:24px"></div>
  <div class="rr-block">BlockMarkerValue</div>
  <div class="rr-mask">MaskMarkerValue</div>
  <input id="ign" class="rr-ignore" type="text" aria-label="Ignored field">
  <div data-replay-private>PrivateAttrValue</div>
  <div data-replay-block>BlockAttrValue</div>
  <div class="ph-no-capture">PhNoCaptureValue</div>
  <a id="link" href="?q=1#h">LinkText</a>
  <img id="pic" src="${dataUri}" alt="dot">
</body>
</html>`;

  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const targetUrl = `http://127.0.0.1:${address.port}/app?token=secret-query#secret-hash`;

  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-unmasked-"));
  cleanups.push(() => fs.rm(bundleDir, { recursive: true, force: true }));

  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  cleanups.push(() => context.close());

  const capture = await attachCapture(context, {
    bundleDir,
    caseId: "UNMASKED-1",
  });

  const page = await context.newPage();
  await page.goto(targetUrl);
  await page.locator("#txt").pressSequentially("PlainInputValue");
  await page.locator("#pwd").pressSequentially("TopSecretPass99");
  await page.locator("#ta").pressSequentially("TextareaLineValue");
  await page.locator("#sel").selectOption("Mango");
  await page.locator("#ce").click();
  await page.keyboard.type("ContentEditableValue");
  await page.locator("#ign").pressSequentially("IgnoredInputValue");
  await page.waitForTimeout(200);

  await capture.stop();
  const recording = await readBundleAsRecording(bundleDir);
  const doc = recording.documents[0];
  assert.ok(doc, "expected recorded document");

  const { inputs, texts, metaHrefs, snapshotAttrs } = collectRrwebData(doc.events);
  const allText = texts.join("\n");

  for (const expected of [
    "PlainInputValue",
    "TopSecretPass99",
    "TextareaLineValue",
    "Mango",
    "IgnoredInputValue",
  ]) {
    assert.ok(
      inputs.includes(expected),
      `expected verbatim Input event for ${JSON.stringify(expected)}, got ${JSON.stringify(inputs)}`,
    );
  }

  for (const expected of [
    "ContentEditableValue",
    "BlockMarkerValue",
    "MaskMarkerValue",
    "PrivateAttrValue",
    "BlockAttrValue",
    "PhNoCaptureValue",
  ]) {
    assert.ok(
      allText.includes(expected),
      `expected verbatim snapshot/mutation text for ${JSON.stringify(expected)}, got ${JSON.stringify(allText)}`,
    );
  }

  assert.equal(doc.url, targetUrl);
  assert.ok(metaHrefs.includes(targetUrl), `expected verbatim Meta href, got ${JSON.stringify(metaHrefs)}`);
  const expectedHref = new URL("?q=1#h", targetUrl).href;
  assert.ok(
    snapshotAttrs.some(
      (entry) => entry.tagName.toLowerCase() === "a" && entry.attributes.href === expectedHref,
    ),
    `expected verbatim <a href="?q=1#h"> (${expectedHref}) in FullSnapshot node attributes, got ${JSON.stringify(snapshotAttrs)}`,
  );
  assert.ok(
    snapshotAttrs.some(
      (entry) => entry.tagName.toLowerCase() === "img" && entry.attributes.src === dataUri,
    ),
    `expected verbatim <img src="data:..."> in FullSnapshot node attributes, got ${JSON.stringify(snapshotAttrs)}`,
  );
}, 60_000);
