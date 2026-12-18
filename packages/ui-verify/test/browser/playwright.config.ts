import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /(capture|walkthrough)\.spec\.ts/,
  outputDir: path.join(os.tmpdir(), "ui-verify-browser-tests"),
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
