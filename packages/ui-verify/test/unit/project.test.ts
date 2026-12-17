import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJSON } from "../../src/fsutil.ts";
import { command } from "../../src/proc.ts";
import {
  gitIdentity,
  initProjectConfig,
  inside,
  loadProjectConfig,
  resolvePlaywright,
  resolveReadyUrl,
  rrwebAssets,
} from "../../src/project.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("initProjectConfig drafts ui-verify.json that loads cleanly and refuses to overwrite", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proj-init-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "e2e"));
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default {};\n");

  const drafted = await initProjectConfig(root);
  assert.equal(drafted.config.testsDir, "e2e");
  assert.equal(drafted.config.readyUrl, "/");
  assert.equal(drafted.config.playwrightConfig, "playwright.config.ts");

  const loaded = await loadProjectConfig(root);
  assert.deepEqual(loaded.config, drafted.config);

  await assert.rejects(initProjectConfig(root), /already exists|overwrite/i);

  const withServeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proj-init-serve-"));
  cleanups.push(() => fs.rm(withServeRoot, { recursive: true, force: true }));
  const withServe = await initProjectConfig(withServeRoot, { serve: "node server.ts {PORT}" });
  assert.equal(withServe.config.serve, "node server.ts {PORT}");
  assert.deepEqual((await loadProjectConfig(withServeRoot)).config, withServe.config);

  const badServeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proj-init-bad-"));
  cleanups.push(() => fs.rm(badServeRoot, { recursive: true, force: true }));
  await assert.rejects(initProjectConfig(badServeRoot, { serve: "" }), /serve/i);
});

test("loadProjectConfig validates fields, rejects unknown keys, and resolves paths", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proj-load-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  await assert.rejects(loadProjectConfig(root), /ui-verify\.json/);

  await writeJSON(path.join(root, "ui-verify.json"), {
    serve: "node server.ts {PORT}",
    readyUrl: "/health",
    identityHeader: "x-ui-verify-run",
    testsDir: "tests",
    unknownKey: 123,
  });
  await assert.rejects(loadProjectConfig(root), /unknownKey/i);

  await writeJSON(path.join(root, "ui-verify.json"), {
    serve: "node server.ts {PORT}",
    readyUrl: "/health",
    identityHeader: "x-ui-verify-run",
    testsDir: "../outside",
  });
  await assert.rejects(loadProjectConfig(root), /leaves project/i);

  await writeJSON(path.join(root, "ui-verify.json"), {
    serve: "node server.ts {PORT}",
    readyUrl: "/health",
    identityHeader: "x-ui-verify-run",
    testsDir: "tests",
    playwrightProject: "chromium-fixture",
  });
  const loaded = await loadProjectConfig(root);
  assert.equal(loaded.root, root);
  assert.equal(loaded.config.serve, "node server.ts {PORT}");
  assert.equal(loaded.config.readyUrl, "/health");
  assert.equal(loaded.config.identityHeader, "x-ui-verify-run");
  assert.equal(loaded.config.testsDir, "tests");
  assert.equal(loaded.config.playwrightProject, "chromium-fixture");

  await writeJSON(path.join(root, "ui-verify.json"), {
    playwrightProject: "   ",
  });
  await assert.rejects(loadProjectConfig(root), /playwrightProject/i);
});

test("resolveReadyUrl handles relative paths and URL templates", () => {
  assert.deepEqual(resolveReadyUrl("/", 4321), {
    baseURL: "http://127.0.0.1:4321",
    readyURL: "http://127.0.0.1:4321/",
  });
  assert.deepEqual(resolveReadyUrl("http://127.0.0.1:{PORT}/ready", 5555), {
    baseURL: "http://127.0.0.1:5555",
    readyURL: "http://127.0.0.1:5555/ready",
  });
});

test("rrwebAssets and resolvePlaywright resolve toolkit and project deps", async () => {
  const assets = rrwebAssets();
  assert.match(assets.version, /^\d+\.\d+\.\d+/);
  await fs.access(assets.scriptPath);
  await fs.access(assets.notices);

  const pkgRoot = path.resolve(import.meta.dir, "../..");
  const pw = resolvePlaywright(pkgRoot);
  assert.match(pw.version, /^\d+\.\d+\.\d+/);
  await fs.access(pw.cliPath);
  assert.equal(typeof pw.chromium.launch, "function");
});

test("inside rejects boundary escapes and gitIdentity tracks dirty nested files", async () => {
  assert.throws(() => inside("/project", "../credentials"));

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proj-git-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await command(["git", "init", root]);
  await command(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: root },
  );
  const nested = path.join(root, "apps", "web");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "new\nfile.ts"), "version1");
  const first = await gitIdentity(nested);
  assert.equal(first.dirty, true);
  await fs.writeFile(path.join(nested, "new\nfile.ts"), "version2");
  assert.notEqual((await gitIdentity(nested)).diffHash, first.diffHash);
});
