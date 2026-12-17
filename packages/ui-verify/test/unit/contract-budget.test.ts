import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderCheckVerdicts, type CheckBundleInfo } from "../../src/check.ts";
import { writeJSON } from "../../src/fsutil.ts";
import { command, hash } from "../../src/proc.ts";
import {
  checkJsonSchema,
  cleanJsonSchema,
  cliErrorJsonSchema,
  doctorJsonSchema,
  initJsonSchema,
  lookJsonSchema,
  openJsonSchema,
  parse,
  publishJsonSchema,
  recordJsonSchema,
  schemaJsonSchema,
  schemaNames,
  videoJsonSchema,
  type VerdictRecord,
} from "../../src/schemas.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(packageDir, "../..");
const cliPath = path.join(packageDir, "src/cli.ts");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("budget: cli --help <= 60 lines, ui-verify SKILL.md <= 80 lines, fixture check <= 12 lines", async () => {
  const help = await command([process.execPath, "run", cliPath, "--help"], { cwd: packageDir });
  assert.equal(help.code, 0);
  const helpLines = help.stdout.trimEnd().split("\n");
  assert.ok(helpLines.length <= 60, `--help exceeded 60 lines (${helpLines.length})`);

  const skillPath = path.join(repoRoot, "skills/optional/ui-verify/SKILL.md");
  const skillRaw = await fs.readFile(skillPath, "utf8");
  const skillLines = (skillRaw.endsWith("\n") ? skillRaw.slice(0, -1) : skillRaw).split("\n");
  assert.ok(skillLines.length <= 80, `SKILL.md exceeded 80 lines (${skillLines.length})`);

  const fixtureRecords: VerdictRecord[] = [
    "empty name blocks submission",
    "exact payload and persisted value",
    "both source pages retain evidence",
  ].map((name, i) => ({
    kind: "test",
    caseId: `form-${i + 1}`,
    testId: `t-${i + 1}`,
    titlePath: ["", "chromium", "form.spec.ts", name],
    title: `form > ${name}`,
    status: "passed",
    expectedStatus: "passed",
    durationMs: 300,
  }));
  const bundles = new Map<string, CheckBundleInfo>(
    fixtureRecords.map((r) => [
      r.kind === "test" ? r.caseId : "",
      { status: "recorded", bytes: 1400, captureErrors: [] },
    ]),
  );
  const rendered = renderCheckVerdicts({
    records: fixtureRecords,
    bundles,
    runDirDisplay: ".ui-verify/runs/20261217-1200-abcd",
  });
  assert.ok(rendered.lines.length <= 12, `fixture check exceeded 12 lines (${rendered.lines.length})`);
  assert.equal(rendered.lines.at(-1), "RESULT 3 passed");
});

async function runBatched<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map((item) => fn(item)));
  }
}

test("contract: non-browser verbs end with RESULT and validate --json against zod", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-contract-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const initDir = path.join(root, "init-proj");
  const initDirJson = path.join(root, "init-proj-json");
  const cleanDir = path.join(root, "clean-proj");
  const binDir = path.join(root, "bin");
  await Promise.all([
    fs.mkdir(initDir, { recursive: true }),
    fs.mkdir(initDirJson, { recursive: true }),
    fs.mkdir(cleanDir, { recursive: true }),
    fs.mkdir(binDir, { recursive: true }),
  ]);

  const openerName = process.platform === "darwin" ? "open" : "xdg-open";
  const videoFile = path.join(root, "sample.mp4");
  const ghStatePath = path.join(root, "gh-state.json");
  const pubRun = path.join(root, "pub-run");
  const pubVideo = Buffer.from("synthetic-mp4");
  await fs.mkdir(pubRun, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(binDir, openerName), "#!/bin/sh\nexit 0\n", { mode: 0o755 }),
    fs.writeFile(videoFile, "synthetic-mp4"),
    writeJSON(ghStatePath, {
      comments: [],
      nextId: 1,
      pr: { state: "open", head: { sha: "abc123" } },
    }),
    fs.writeFile(
      path.join(binDir, "gh"),
      String.raw`#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv.slice(2);const file=process.env.UI_VERIFY_MOCK_GH;const s=JSON.parse(fs.readFileSync(file));let result;
if(a[0]==='api'&&a[1]==='user')result='tester';
else if(a[0]==='api'&&a[1]==='repos/o/r')result='true';
else if(a[0]==='api'&&a[1]==='repos/o/r/pulls/1')result=s.pr;
else if(a[0]==='api'&&a[1]==='repos/o/r/issues/1/comments')result=[s.comments];
else if(a[0]==='pr'){const body=fs.readFileSync(a[a.indexOf('--body-file')+1],'utf8')+'\nhttps://github.com/user-attachments/assets/mock-'+s.nextId;const c={id:s.nextId++,body,user:{login:'tester'},html_url:'https://github.com/o/r/pull/1#issuecomment-'+(s.nextId-1)};s.comments.push(c);result=c.html_url;}
else if(a[0]==='api'&&a[1].startsWith('repos/o/r/issues/comments/')){const id=Number(a[1].split('/').at(-1)),c=s.comments.find(x=>x.id===id),m=a[a.indexOf('--method')+1];if(m==='PATCH'){c.body=JSON.parse(fs.readFileSync(a[a.indexOf('--input')+1])).body;result=c;}else result=c;}
else process.exit(1);
fs.writeFileSync(file,JSON.stringify(s));console.log(typeof result==='string'?result:JSON.stringify(result));
`,
      { mode: 0o755 },
    ),
    fs.writeFile(path.join(pubRun, "review.mp4"), pubVideo),
    writeJSON(path.join(pubRun, "review.json"), {
      sha256: hash(pubVideo),
      bytes: pubVideo.length,
      duration: 1.5,
    }),
    writeJSON(path.join(pubRun, "result.json"), {
      id: "pub-run",
      identity: { head: "abc123", dirty: false },
      executionStatus: "passed",
      evidenceStatus: "complete-per-page",
      planned: 1,
      counts: { passed: 1 },
      cases: [{ id: "c1", title: "c1", outcome: "passed", evidenceStatus: "complete-per-page" }],
    }),
  ]);

  const stubEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
  const pubEnv = {
    ...stubEnv,
    UI_VERIFY_STATE_DIR: path.join(root, "locks"),
    UI_VERIFY_MOCK_GH: ghStatePath,
  };

  const [doctorText, doctorJson, initText, initJson, cleanText, cleanJson, openText, openJson] =
    await Promise.all([
      command([process.execPath, "run", cliPath, "doctor", "--for", "check"], {
        cwd: packageDir,
        allowFailure: true,
      }),
      command([process.execPath, "run", cliPath, "doctor", "--for", "check", "--json"], {
        cwd: packageDir,
        allowFailure: true,
      }),
      command([process.execPath, "run", cliPath, "init", initDir], { cwd: packageDir }),
      command([process.execPath, "run", cliPath, "init", initDirJson, "--json"], {
        cwd: packageDir,
      }),
      command([process.execPath, "run", cliPath, "clean", "--root", cleanDir], { cwd: packageDir }),
      command([process.execPath, "run", cliPath, "clean", "--root", cleanDir, "--json"], {
        cwd: packageDir,
      }),
      command([process.execPath, "run", cliPath, "open", videoFile], {
        cwd: packageDir,
        env: stubEnv,
      }),
      command([process.execPath, "run", cliPath, "open", videoFile, "--json"], {
        cwd: packageDir,
        env: stubEnv,
      }),
    ]);

  assert.ok(doctorText.code === 0 || doctorText.code === 2);
  assert.match(doctorText.stdout.trimEnd().split("\n").at(-1) ?? "", /^RESULT /);
  assert.ok(doctorJson.code === 0 || doctorJson.code === 2);
  parse(doctorJsonSchema, JSON.parse(doctorJson.stdout), "doctor --json");

  assert.equal(initText.code, 0);
  assert.match(initText.stdout.trimEnd().split("\n").at(-1) ?? "", /^RESULT /);
  assert.equal(initJson.code, 0);
  parse(initJsonSchema, JSON.parse(initJson.stdout), "init --json");

  assert.equal(cleanText.code, 0);
  assert.match(cleanText.stdout.trimEnd().split("\n").at(-1) ?? "", /^RESULT /);
  assert.equal(cleanJson.code, 0);
  parse(cleanJsonSchema, JSON.parse(cleanJson.stdout), "clean --json");

  assert.equal(openText.code, 0);
  assert.match(openText.stdout.trimEnd().split("\n").at(-1) ?? "", /^RESULT /);
  assert.equal(openJson.code, 0);
  parse(openJsonSchema, JSON.parse(openJson.stdout), "open --json");

  const pubText = await command(
    [process.execPath, "run", cliPath, "publish", "--run", pubRun, "--pr", "https://github.com/o/r/pull/1"],
    { cwd: packageDir, env: pubEnv },
  );
  assert.equal(pubText.code, 0);
  assert.match(pubText.stdout.trimEnd().split("\n").at(-1) ?? "", /^RESULT /);
  const pubJson = await command(
    [process.execPath, "run", cliPath, "publish", "--run", pubRun, "--pr", "https://github.com/o/r/pull/1", "--json"],
    { cwd: packageDir, env: pubEnv },
  );
  assert.equal(pubJson.code, 0);
  parse(publishJsonSchema, JSON.parse(pubJson.stdout), "publish --json");

  // Browser verb --json schemas (real Chromium CLI executions run in test/browser/node-cli.test.ts)
  parse(
    checkJsonSchema,
    {
      exitCode: 0,
      runId: "20261217-1200-abcd",
      runDir: ".ui-verify/runs/20261217-1200-abcd",
      counts: { passed: 1, failed: 0, skipped: 0 },
      identity: { head: "abc123", dirty: false },
      verdicts: [],
    },
    "check --json shape",
  );
  parse(
    lookJsonSchema,
    {
      exitCode: 0,
      url: "http://127.0.0.1:3000/",
      grids: [],
      snapshotLines: [],
      truncatedCount: 0,
    },
    "look --json shape",
  );
  parse(
    recordJsonSchema,
    {
      exitCode: 0,
      runId: "20261217-1200-abcd",
      runDir: ".ui-verify/runs/20261217-1200-abcd",
      bundleDir: ".ui-verify/runs/20261217-1200-abcd/cases/manual",
      url: "http://127.0.0.1:3000/",
      events: 42,
      documents: 1,
      status: "recorded",
    },
    "record --json shape",
  );
  parse(
    videoJsonSchema,
    {
      exitCode: 0,
      runDir: ".ui-verify/runs/20261217-1200-abcd",
      path: "review.mp4",
      bytes: 1024,
      duration: 1.5,
      sha256: hash("synthetic"),
      source: "rrweb-render",
      encoding: "h264",
      processing: "skip-idle",
      editing: "concat",
      retention: "compact",
      mapping: [],
    },
    "video --json shape",
  );
}, 30_000);

test("contract: schema verb prints valid JSON Schema for every schema name and ends with RESULT", async () => {
  await runBatched(schemaNames(), 5, async (name) => {
    const schemaJson = await command(
      [process.execPath, "run", cliPath, "schema", name, "--json"],
      { cwd: packageDir },
    );
    assert.equal(schemaJson.code, 0);
    const parsed = parse(schemaJsonSchema, JSON.parse(schemaJson.stdout), `schema ${name} --json`);
    assert.equal(parsed.name, name);
  });
  const schemaText = await command([process.execPath, "run", cliPath, "schema", "meta"], {
    cwd: packageDir,
  });
  assert.equal(schemaText.code, 0);
  assert.equal(schemaText.stdout.trimEnd().split("\n").at(-1), "RESULT schema meta");
}, 30_000);

test("contract: every verb error exits 2 with RESULT undecidable and cliErrorJsonSchema", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-contract-err-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const existingConfigDir = path.join(root, "existing-init");
  await fs.mkdir(existingConfigDir, { recursive: true });
  await writeJSON(path.join(existingConfigDir, "ui-verify.json"), {
    testDir: "e2e",
  });
  const missingDir = path.join(root, "does-not-exist");

  const errorInvocations: Array<string[]> = [
    ["check", "--root", missingDir],
    ["look", "/", "--root", missingDir],
    ["record", "--url", "ftp://invalid.local/"],
    ["init", existingConfigDir],
    ["doctor", "--for", "invalid"],
    ["video", missingDir],
    ["open", missingDir],
    ["publish", "--run", missingDir, "--pr", "https://github.com/o/r/pull/1"],
    ["clean", "--bogus-flag"],
    ["schema", "nonexistent"],
  ];

  await runBatched(errorInvocations, 5, async (args) => {
    const [errText, errJson] = await Promise.all([
      command([process.execPath, "run", cliPath, ...args], {
        cwd: packageDir,
        allowFailure: true,
      }),
      command([process.execPath, "run", cliPath, ...args, "--json"], {
        cwd: packageDir,
        allowFailure: true,
      }),
    ]);
    assert.equal(errText.code, 2, `expected exit 2 for ${args.join(" ")}`);
    assert.equal(
      errText.stdout.trimEnd().split("\n").at(-1),
      "RESULT undecidable",
      `missing RESULT undecidable for ${args.join(" ")}:\n${errText.stdout}`,
    );
    assert.equal(errJson.code, 2, `expected --json exit 2 for ${args.join(" ")}`);
    parse(cliErrorJsonSchema, JSON.parse(errJson.stdout), `${args[0]} error --json`);
  });
}, 30_000);
