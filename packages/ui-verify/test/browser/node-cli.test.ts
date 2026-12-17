import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
