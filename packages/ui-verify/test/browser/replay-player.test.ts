import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { replayPlayerHTML } from "../../src/replay-player.ts";
import { syntheticRecording } from "./synthetic-replay.ts";
import { chromium, type Browser } from "@playwright/test";

const url = "https://player.invalid/index.html";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function open(browser: Browser, hash = "") {
  const html = await replayPlayerHTML();
  const context = await browser.newContext({ serviceWorkers: "block" });
  cleanups.push(() => context.close());
  await context.route("**/*", (route) =>
    route.request().url().startsWith(url)
      ? route.fulfill({ contentType: "text/html", body: html })
      : route.abort(),
  );
  const page = await context.newPage();
  await page.goto(url + hash);
  const load = async (gaps?: number[]) => {
    await page.setInputFiles("#file", {
      name: "replay.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(syntheticRecording(gaps))),
    });
    await page.waitForFunction(() => Boolean(window.uiVerifyFilePlayer?.player));
  };
  const config = () =>
    page.evaluate(() => window.uiVerifyFilePlayer?.player?.getReplayer().config);
  return { context, page, load, config };
}

test("skip inactivity is on by default, flips with the toggle and persists", async () => {
  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const first = await open(browser);
  await first.load();
  const toggle = first.page.getByLabel("Skip inactivity");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), true);
  const config = await first.config();
  assert.equal(config?.skipInactive, true);
  assert.equal(config?.inactivePeriodThreshold, 1500);
  const speeds = await first.page.locator(".rr-controller__btns button").allTextContents();
  assert.ok(
    speeds.some((s) => s.includes("4x")),
    speeds.join(),
  );

  await toggle.uncheck();
  await first.page.waitForFunction(
    () => window.uiVerifyFilePlayer?.player?.getReplayer().config.skipInactive === false,
  );
  assert.equal(
    await first.page.evaluate(() => localStorage.getItem("ui-verify.skipInactive")),
    "0",
  );

  // A later visit in the same browser profile keeps the choice.
  const again = await first.context.newPage();
  await again.goto(url);
  assert.equal(await again.getByLabel("Skip inactivity").isChecked(), false);
}, 60_000);

test("a #skipInactive link parameter overrides the stored choice without changing it", async () => {
  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const { context, page, load, config } = await open(browser, "#skipInactive=0");
  await load();
  assert.equal(await page.getByLabel("Skip inactivity").isChecked(), false);
  assert.equal((await config())?.skipInactive, false);
  assert.equal(await page.evaluate(() => localStorage.getItem("ui-verify.skipInactive")), null);

  await page.evaluate(() => localStorage.setItem("ui-verify.skipInactive", "0"));
  const linked = await context.newPage();
  await linked.goto(url + "#skipInactive=1");
  assert.equal(await linked.getByLabel("Skip inactivity").isChecked(), true);
  assert.equal(await linked.evaluate(() => localStorage.getItem("ui-verify.skipInactive")), "0");
}, 60_000);

test("an idle stretch plays in about half a second with skipping on", async () => {
  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const { page, load } = await open(browser);
  await load([300, 6000, 300]);
  const began = Date.now();
  await page.evaluate(() => window.uiVerifyFilePlayer?.player?.play());
  await page.waitForFunction(
    () => document.querySelector("#playback")?.textContent?.startsWith("Finished"),
    null,
    {
      timeout: 5000,
    },
  );
  // Real time would be about 7s.
  assert.ok(Date.now() - began < 3500, `${Date.now() - began}ms`);
}, 60_000);
