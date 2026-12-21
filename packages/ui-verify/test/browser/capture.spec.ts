import { test as base, expect } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withEvidence } from "../../src/capture.ts";
import { command } from "automation-core/runtime";

const test = withEvidence(base);
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("scoped capture produces video and trace attachments", async ({ evidence }, testInfo) => {
  const page = await evidence.page();
  await page.setContent('<button onclick="window.open()">Open</button>');
  await evidence.press(page, "Tab", { note: "Focus Open" });
  await expect(page.getByRole("button")).toBeFocused();
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Open" }).click();
  const popup = await popupPromise;
  await popup.setContent("<h1>Popup</h1>");
  await expect(popup.getByRole("heading")).toHaveText("Popup");
  await popup.close();
  const second = await evidence.page();
  await second.setContent("<p>Second</p>");
  await expect(second.getByText("Second")).toBeVisible();
  await evidence.stop(page);
  await evidence.stop(second);
  const videos = testInfo.attachments.filter((a) => a.name === "video");
  const traces = testInfo.attachments.filter((a) => a.name === "trace");
  expect(videos).toHaveLength(3);
  expect(traces).toHaveLength(2);
  for (const trace of traces) {
    if (!trace.path) throw new Error("Missing trace attachment path");
    expect((await fs.readFile(trace.path)).subarray(0, 2).toString()).toBe("PK");
  }
});

test("withEvidence rejects active Playwright tracing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-m1-"));
  try {
    const pw = pathToFileURL(path.join(pkgDir, "node_modules/@playwright/test/index.mjs")).href;
    const cap = pathToFileURL(path.join(pkgDir, "src/capture.ts")).href;
    await fs.writeFile(
      path.join(dir, "playwright.config.mjs"),
      'export default { projects: [{ name: "chromium", use: { browserName: "chromium", trace: "retain-on-failure" } }] };\n',
    );
    await fs.writeFile(
      path.join(dir, "m1.spec.mjs"),
      `import { test as base } from ${JSON.stringify(pw)};\nimport { withEvidence } from ${JSON.stringify(cap)};\nconst test = withEvidence(base);\ntest("m1", async ({ evidence }) => { await evidence.page(); });\n`,
    );
    const res = await command(
      [process.execPath, path.join(pkgDir, "node_modules/@playwright/test/cli.js"), "test", "-c", dir, "--reporter=list"],
      { allowFailure: true },
    );
    const out = res.stdout + res.stderr;
    expect(res.code).not.toBeNull();
    expect(res.code).not.toBe(0);
    expect(out).toContain("withEvidence requires scoped capture");
    expect(out).not.toContain("Tracing has been already started");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
