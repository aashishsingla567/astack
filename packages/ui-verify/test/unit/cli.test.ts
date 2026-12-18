import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { command, writeJSON } from "../../src/core.ts";
import { array, boolean, isRecord, literal, nullable, object, parse, string } from "../../src/schema.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(packageDir, "src/cli.ts");

const binaryStatusSchema = object({
  available: boolean,
  version: nullable(string),
});

const doctorSelfSchema = object({
  status: literal("ok"),
  runtime: object({
    active: literal("bun", "node"),
    bun: binaryStatusSchema,
    node: binaryStatusSchema,
  }),
  tools: object({
    ffmpeg: binaryStatusSchema,
    ffprobe: binaryStatusSchema,
    gh: binaryStatusSchema,
  }),
  record: object({ ready: boolean, missing: array(string) }),
});

test("cli help prints usage and supported commands", async () => {
  const result = await command([process.execPath, "run", cliPath, "help"], {
    cwd: packageDir,
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^ui-verify 0\.1\.0/);
  assert.match(result.stdout, /doctor --self \| --profile FILE/);
  assert.match(result.stdout, /freeze --profile FILE --manifest FILE/);
  assert.match(result.stdout, /publish --run DIR --pr FULL_URL/);
  for (const removed of ["replays", "recorder", "player", "import-replay", "render-video", "explain-replay"]) {
    assert.equal(result.stdout.includes(removed), false);
  }
});

test("cli init --url drafts an external profile with no owned server", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-init-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const result = await command(
    [process.execPath, "run", cliPath, "init", "--root", root, "--url", "https://app.example.test"],
    { cwd: packageDir },
  );
  assert.equal(result.code, 0);
  const draft: unknown = JSON.parse(await fs.readFile(path.join(root, "ui-verify.project.json"), "utf8"));
  assert.ok(isRecord(draft));
  assert.equal(draft["stateMode"], "external");
  assert.equal(draft["baseURL"], "https://app.example.test");
  assert.equal("server" in draft, false);
});

test("cli doctor --self verifies runtime and host tools", async () => {
  const result = await command([process.execPath, "run", cliPath, "doctor", "--self"], {
    cwd: packageDir,
  });
  assert.equal(result.code, 0);
  const report = parse(doctorSelfSchema, JSON.parse(result.stdout), "doctor --self output");
  assert.equal(report.status, "ok");
  assert.equal(report.runtime.active, "bun");
  assert.equal(report.runtime.bun.available, true);
  assert.equal(typeof report.tools.ffmpeg.available, "boolean");
  assert.equal(typeof report.tools.ffprobe.available, "boolean");
  assert.equal(typeof report.tools.gh.available, "boolean");
});

test("cli doctor rejects missing or conflicting mode flags with exit code 2", async () => {
  const missing = await command([process.execPath, "run", cliPath, "doctor"], {
    cwd: packageDir,
    allowFailure: true,
  });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Pass --self or --profile FILE/);

  const conflict = await command(
    [process.execPath, "run", cliPath, "doctor", "--self", "--profile", "ui-verify.project.json"],
    {
      cwd: packageDir,
      allowFailure: true,
    },
  );
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /not both/);
});

test("cli doctor --profile requires @playwright/test 1.63 or newer", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-doctor-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await writeJSON(path.join(root, "package.json"), { name: "fixture", private: true });
  await fs.writeFile(path.join(root, "playwright.config.ts"), "export default {};\n");
  const pwPkg = path.join(root, "node_modules", "@playwright", "test", "package.json");
  await writeJSON(pwPkg, { name: "@playwright/test", version: "1.60.0" });
  const profileFile = path.join(root, "ui-verify.project.json");
  await writeJSON(profileFile, {
    version: 1,
    approved: true,
    root: ".",
    stateMode: "fixture",
    playwrightConfig: "playwright.config.ts",
    projects: ["chromium"],
    runCommand: ["node", "{OVERLAY}"],
    server: { command: ["node", "server.js", "{PORT}"], identityHeader: "x-run" },
  });

  const older = await command(
    [process.execPath, "run", cliPath, "doctor", "--profile", profileFile],
    { cwd: packageDir, allowFailure: true },
  );
  assert.equal(older.code, 2);
  assert.match(older.stderr, /1\.60\.0/);
  assert.match(older.stderr, /1\.63\.0/);

  await writeJSON(pwPkg, { name: "@playwright/test", version: "1.63.0" });
  const current = await command(
    [process.execPath, "run", cliPath, "doctor", "--profile", profileFile],
    { cwd: packageDir },
  );
  assert.equal(current.code, 0);
  const report = parse(object({ playwright: string }), JSON.parse(current.stdout), "doctor --profile");
  assert.equal(report.playwright, "1.63.0");
});

test("cli open opens review.mp4", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-open-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  const runDir = path.join(root, "run");
  const logFile = path.join(root, "opened.txt");
  await fs.mkdir(binDir, { recursive: true });
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(runDir, "review.mp4"), "mp4");
  await writeJSON(path.join(runDir, "result.json"), { runDir });
  const openerName = process.platform === "darwin" ? "open" : "xdg-open";
  await fs.writeFile(
    path.join(binDir, openerName),
    `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(logFile)}\n`,
    { mode: 0o755 },
  );
  const result = await command([process.execPath, "run", cliPath, "open", "--run", runDir], {
    cwd: packageDir,
    env: {
      ...process.env,
      PATH: `${binDir}${process.env.PATH ? path.delimiter + process.env.PATH : ""}`,
    },
  });
  assert.equal(result.code, 0);
  const openOutput = parse(
    object({ video: string }),
    JSON.parse(result.stdout),
    "open output",
  );
  assert.equal(openOutput.video, path.join(runDir, "review.mp4"));
  if (process.platform === "darwin" || process.platform === "linux") {
    assert.equal(await fs.readFile(logFile, "utf8"), path.join(runDir, "review.mp4"));
  }
});
