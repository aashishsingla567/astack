import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readBundleMeta } from "../../src/bundle.ts";
import { writeJSON } from "../../src/fsutil.ts";
import { command, readJSON } from "../../src/proc.ts";
import {
  checkJsonSchema,
  lookJsonSchema,
  parse,
  recordJsonSchema,
  resultSchema,
  verdictRecordSchema,
  videoJsonSchema,
} from "../../src/schemas.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const distCliPath = path.join(packageDir, "dist/cli.js");
const fixtureDir = path.join(packageDir, "examples/fixture");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function setupNodeFixtureRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await fs.rm(path.join(root, ".ui-verify"), { recursive: true, force: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });

  const nm = path.join(root, "node_modules");
  await fs.mkdir(path.join(nm, "@aashishsingla567"), { recursive: true });
  for (const entry of await fs.readdir(path.join(packageDir, "node_modules"))) {
    if (entry === "@aashishsingla567") continue;
    await fs.symlink(
      path.join(packageDir, "node_modules", entry),
      path.join(nm, entry),
      "dir",
    );
  }
  await fs.symlink(packageDir, path.join(nm, "@aashishsingla567", "ui-verify"), "dir");
  return root;
}

test("built dist/cli.js executes fixture check, look, video, and --json contracts under Node", async () => {
  await fs.access(distCliPath);
  const root = await setupNodeFixtureRoot("ui-verify-node-fixture-");

  const doctorRes = await command(["node", distCliPath, "doctor", "--for", "check"], {
    cwd: root,
  });
  assert.equal(doctorRes.code, 0);
  assert.match(doctorRes.stdout, /^PASS node /m);
  assert.match(doctorRes.stdout, /^PASS rrweb /m);
  assert.match(doctorRes.stdout, /^PASS playwright /m);
  assert.equal(doctorRes.stdout.trimEnd().split("\n").at(-1), "RESULT 3 passed");

  const checkRes = await command(["node", distCliPath, "check"], { cwd: root });
  assert.equal(checkRes.code, 0);
  const lines = checkRes.stdout.trimEnd().split("\n");
  assert.ok(lines.length <= 12, `expected <= 12 lines, got ${lines.length}:\n${checkRes.stdout}`);
  assert.equal(lines.filter((line) => line.startsWith("PASS ")).length, 3);
  const runLine = lines.find((line) => line.startsWith("RUN "));
  assert.ok(runLine, `missing RUN line in:\n${checkRes.stdout}`);
  assert.equal(lines.at(-1), "RESULT 3 passed");

  const runRel = runLine.slice(4).split(/\s{2,}/)[0]?.trim();
  assert.ok(runRel);
  const runDir = path.resolve(root, runRel);

  const resultJson = parse(resultSchema, await readJSON(path.join(runDir, "result.json")), "result.json");
  assert.equal(resultJson.executionStatus, "passed");
  assert.equal(resultJson.evidenceStatus, "complete-per-page");

  const verdictsText = await fs.readFile(path.join(runDir, "verdicts.jsonl"), "utf8");
  const verdicts = verdictsText
    .trim()
    .split("\n")
    .map((line) => parse(verdictRecordSchema, JSON.parse(line), "verdicts.jsonl"));
  assert.equal(verdicts.length, 3);
  for (const verdict of verdicts) {
    assert.equal(verdict.kind, "test");
    assert.ok(verdict.bundlePath);
    const meta = await readBundleMeta(verdict.bundlePath);
    assert.equal(meta.status, "recorded");
  }

  const lookJsonRes = await command(["node", distCliPath, "look", "/", "--json"], { cwd: root });
  assert.equal(lookJsonRes.code, 0);
  const lookJson = parse(lookJsonSchema, JSON.parse(lookJsonRes.stdout), "look --json");
  assert.equal(lookJson.grids.length, 0);

  const checkJsonRes = await command(["node", distCliPath, "check", "--json"], { cwd: root });
  assert.equal(checkJsonRes.code, 0);
  const checkJson = parse(checkJsonSchema, JSON.parse(checkJsonRes.stdout), "check --json");
  assert.equal(checkJson.counts.passed, 3);

  const videoJsonRes = await command(["node", distCliPath, "video", checkJson.runDir, "--json"], {
    cwd: root,
  });
  assert.equal(videoJsonRes.code, 0);
  const videoJson = parse(videoJsonSchema, JSON.parse(videoJsonRes.stdout), "video --json");
  assert.equal(videoJson.path, "review.mp4");
}, 120_000);

test("built dist/cli.js executes record --json under Node and validates recordJsonSchema", async () => {
  await fs.access(distCliPath);
  const root = await setupNodeFixtureRoot("ui-verify-node-record-");

  let pageReady = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/ready") {
      pageReady = true;
      res.setHeader("content-type", "text/plain");
      res.end("ok");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(
      '<!doctype html><html><body><h1>Node Record</h1><script>fetch("/ready");</script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const targetUrl = `http://127.0.0.1:${address.port}/`;

  const child = spawn(
    "node",
    [distCliPath, "record", "--url", targetUrl, "--root", root, "--headless", "--json"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  cleanups.push(() => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 20_000;
  while (!pageReady && Date.now() < deadline) {
    assert.equal(child.exitCode, null, `record exited early: ${stdout}\n${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(pageReady, true, `local page did not load in time: ${stdout}\n${stderr}`);
  await new Promise((r) => setTimeout(r, 250));

  child.kill("SIGINT");
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 0, `expected exit 0, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);

  const recordJson = parse(recordJsonSchema, JSON.parse(stdout), "record --json");
  assert.equal(recordJson.exitCode, 0);
  assert.equal(recordJson.status, "recorded");
  assert.ok(recordJson.events >= 1);
  assert.ok(recordJson.documents >= 1);
  const meta = await readBundleMeta(recordJson.bundleDir);
  assert.equal(meta.status, "recorded");
  assert.ok(recordJson.runDir);
  const resultJson = parse(
    resultSchema,
    await readJSON(path.join(recordJson.runDir, "result.json")),
    "record result.json",
  );
  assert.equal(resultJson.executionStatus, "passed");
}, 60_000);
