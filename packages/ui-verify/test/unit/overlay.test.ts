import { test } from "bun:test";
import assert from "node:assert/strict";
import type { PlaywrightTestConfig, PlaywrightTestProject } from "@playwright/test";
import {
  OverlayProjectError,
  buildOverlayConfig,
  selectOverlayProject,
} from "../../src/capture/overlay.ts";

const baseOptions = {
  testsDirAbs: "/repo/tests",
  outputDir: "/repo/.ui-verify/runs/r1/playwright-output",
  verdictsPath: "/repo/.ui-verify/runs/r1/verdicts.jsonl",
  reporterPath: "/pkg/src/capture/reporter.ts",
  baseURL: "http://127.0.0.1:4321",
  timeoutMs: 45_000,
};

test("selectOverlayProject skips firefox listed first and picks the first Chromium project", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
    { name: "desktop-chrome", use: { defaultBrowserType: "chromium", viewport: { width: 1280, height: 800 } } },
    { name: "mobile-chrome", use: { browserName: "chromium" } },
  ];

  const selected = selectOverlayProject(projects);
  assert.equal(selected.ok, true);
  if (!selected.ok) return;
  assert.equal(selected.project.name, "desktop-chrome");
});

test("selectOverlayProject skips a setup project that other projects depend on", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "setup", testMatch: /global\.setup\.ts/ },
    { name: "fixture-chrome" },
    { name: "app", dependencies: ["setup"] },
  ];

  const selected = selectOverlayProject(projects);
  assert.equal(selected.ok, true);
  if (!selected.ok) return;
  assert.equal(selected.project.name, "fixture-chrome");
});

test("selectOverlayProject merges config and project use like Playwright", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "desktop-chrome", use: { defaultBrowserType: "chromium" } },
    { name: "plain" },
  ];

  const selected = selectOverlayProject(projects, { baseUse: { browserName: "firefox" } });
  assert.equal(selected.ok, false);
  if (selected.ok) return;
  assert.equal(selected.error.code, "no-chromium-project");
});

test("selectOverlayProject prefers a Chromium project with no dependencies", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "setup" },
    { name: "app", dependencies: ["setup"] },
    { name: "fixture-chrome" },
  ];

  const selected = selectOverlayProject(projects);
  assert.equal(selected.ok, true);
  if (!selected.ok) return;
  assert.equal(selected.project.name, "fixture-chrome");
});

test("buildOverlayConfig rejects a config without projects that runs another browser", () => {
  assert.throws(
    () => buildOverlayConfig({ use: { browserName: "webkit" } }, baseOptions),
    (err: unknown) => err instanceof OverlayProjectError && err.code === "no-chromium-project" && err.message.includes("webkit"),
  );
  assert.equal(buildOverlayConfig({ use: { browserName: "chromium" } }, baseOptions).projects, undefined);
});

test("selectOverlayProject errors when no Chromium project exists", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ];

  const selected = selectOverlayProject(projects);
  assert.equal(selected.ok, false);
  if (selected.ok) return;
  assert.ok(selected.error instanceof OverlayProjectError);
  assert.equal(selected.error.code, "no-chromium-project");
  assert.match(selected.error.message, /playwrightProject/);
});

test("selectOverlayProject errors when chosen playwrightProject name is not found", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "smoke", use: { browserName: "chromium" } },
  ];

  const selected = selectOverlayProject(projects, { projectName: "missing-proj" });
  assert.equal(selected.ok, false);
  if (selected.ok) return;
  assert.equal(selected.error.code, "project-not-found");
  assert.match(selected.error.message, /missing-proj/);
  assert.match(selected.error.message, /chromium, smoke/);
  assert.match(selected.error.message, /playwrightProject/);
});

test("selectOverlayProject errors when chosen project has dependencies or teardown", () => {
  const projects: PlaywrightTestProject[] = [
    { name: "auth-setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "app-chrome",
      dependencies: ["auth-setup"],
      teardown: "cleanup",
      use: { browserName: "chromium" },
    },
    { name: "fixture-chrome", use: { browserName: "chromium" } },
  ];

  const selected = selectOverlayProject(projects, { projectName: "app-chrome" });
  assert.equal(selected.ok, false);
  if (selected.ok) return;
  assert.equal(selected.error.code, "project-has-dependencies");
  assert.match(selected.error.message, /app-chrome/);
  assert.match(selected.error.message, /auth-setup/);
  assert.match(selected.error.message, /cleanup/);
  assert.match(selected.error.message, /playwrightProject/);
});

test("selectOverlayProject honors explicit playwrightProject and buildOverlayConfig forces retries 0 and repeatEach 1", () => {
  const base: PlaywrightTestConfig = {
    testDir: "./e2e",
    retries: 3,
    repeatEach: 4,
    globalSetup: "./global-setup.ts",
    globalTeardown: "./global-teardown.ts",
    webServer: { command: "npm start", url: "http://127.0.0.1:3000" },
    use: { locale: "en-US", trace: "on" },
    projects: [
      { name: "firefox", retries: 2, repeatEach: 3, use: { browserName: "firefox" } },
      { name: "chromium", retries: 2, repeatEach: 3, use: { browserName: "chromium" } },
      {
        name: "chromium-fixture",
        retries: 5,
        repeatEach: 6,
        use: { browserName: "chromium", viewport: { width: 1024, height: 768 } },
      },
    ],
  };

  const overlay = buildOverlayConfig(base, {
    ...baseOptions,
    playwrightProject: "chromium-fixture",
  });

  assert.equal(overlay.retries, 0);
  assert.equal(overlay.repeatEach, 1);
  assert.equal(overlay.workers, 1);
  assert.equal(overlay.fullyParallel, false);
  assert.equal(overlay.forbidOnly, true);
  assert.equal(overlay.globalSetup, undefined);
  assert.equal(overlay.globalTeardown, undefined);
  assert.equal(overlay.webServer, undefined);
  assert.equal(overlay.projects?.length, 1);
  const chosen = overlay.projects?.[0];
  assert.ok(chosen);
  assert.equal(chosen.name, "chromium-fixture");
  assert.equal(chosen.retries, 0);
  assert.equal(chosen.repeatEach, 1);
  assert.equal(chosen.use?.locale, "en-US");
  assert.deepEqual(chosen.use?.viewport, { width: 1024, height: 768 });
  assert.equal(chosen.use?.baseURL, baseOptions.baseURL);
  assert.equal(chosen.use?.trace, "off");
  assert.equal(chosen.use?.video, "off");
  assert.equal(chosen.use?.screenshot, "off");

  assert.throws(
    () => buildOverlayConfig({ projects: [] }, { ...baseOptions, playwrightProject: "missing" }),
    (err: unknown) =>
      err instanceof OverlayProjectError &&
      err.code === "project-not-found" &&
      err.message.includes("missing") &&
      err.message.includes("playwrightProject"),
  );
});
