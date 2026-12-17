import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeJSON } from "../../src/fsutil.ts";
import { command, readJSON } from "../../src/proc.ts";
import { loadProjectConfig } from "../../src/project.ts";
import { doctorJsonSchema, parse, schemaJsonSchema } from "../../src/schemas.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(packageDir, "src/cli.ts");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("cli --help prints concise usage (<= 60 lines) and supported verbs", async () => {
  const result = await command([process.execPath, "run", cliPath, "--help"], {
    cwd: packageDir,
  });
  assert.equal(result.code, 0);
  const lines = result.stdout.trimEnd().split("\n");
  assert.ok(lines.length <= 60, `help exceeded 60 lines: ${lines.length}`);
  assert.match(result.stdout, /^ui-verify 0\.1\.0/);
  for (const verb of ["check", "look", "record", "init", "doctor", "video", "frames", "steps", "open", "publish", "clean", "schema"]) {
    assert.ok(result.stdout.includes(verb), `missing verb ${verb} in help`);
  }
  const videoLine = lines.find((line) => line.trimStart().startsWith("video "));
  assert.ok(videoLine, "missing video usage line");
  assert.equal(videoLine.includes("--dpr"), false);
  const framesLine = lines.find((line) => line.trimStart().startsWith("frames "));
  assert.ok(framesLine && framesLine.includes("--dpr"));
  assert.equal(result.stdout.includes("--allow-candidate"), false);
});

test("cli doctor --for check and --json report runtime and playwright prerequisites", async () => {
  const textRun = await command([process.execPath, "run", cliPath, "doctor", "--for", "check"], {
    cwd: packageDir,
  });
  assert.equal(textRun.code, 0);
  const textLines = textRun.stdout.trimEnd().split("\n");
  assert.match(textLines.at(-1) ?? "", /^RESULT /);
  assert.ok(textLines.some((l) => l.startsWith("PASS node ")));
  assert.ok(textLines.some((l) => l.startsWith("PASS rrweb ")));
  assert.ok(textLines.some((l) => l.startsWith("PASS playwright ")));

  const jsonRun = await command(
    [process.execPath, "run", cliPath, "doctor", "--for", "check", "--json"],
    { cwd: packageDir },
  );
  assert.equal(jsonRun.code, 0);
  const report = parse(doctorJsonSchema, JSON.parse(jsonRun.stdout), "doctor --json output");
  assert.equal(report.status, "ok");
  assert.equal(report.target, "check");
  assert.equal(report.runtime.node.available, true);
  assert.ok(report.checks.some((c) => c.name === "playwright" && c.ok));

  const badTarget = await command(
    [process.execPath, "run", cliPath, "doctor", "--for", "invalid"],
    { cwd: packageDir, allowFailure: true },
  );
  assert.equal(badTarget.code, 2);
  const badLines = badTarget.stdout.trimEnd().split("\n");
  assert.match(badLines[0] ?? "", /^ERROR /);
  assert.equal(badLines.at(-1), "RESULT undecidable");
});

test("cli init drafts ui-verify.json and refuses overwrite", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-cli-init-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const first = await command([process.execPath, "run", cliPath, "init", root], {
    cwd: packageDir,
  });
  assert.equal(first.code, 0);
  const lines = first.stdout.trimEnd().split("\n");
  assert.match(lines[0] ?? "", /^FILE .*ui-verify\.json$/);
  assert.equal(lines.at(-1), "RESULT 1 file created");
  const written = await readJSON(path.join(root, "ui-verify.json"));
  assert.equal(typeof written, "object");
  const loaded = await loadProjectConfig(root);
  assert.equal(loaded.config.readyUrl, "/");

  const second = await command([process.execPath, "run", cliPath, "init", root], {
    cwd: packageDir,
    allowFailure: true,
  });
  assert.equal(second.code, 2);
  assert.match(second.stdout, /^ERROR /m);
  assert.equal(second.stdout.trimEnd().split("\n").at(-1), "RESULT undecidable");
});

test("cli clean deletes only media by default and deletes bundles only with --bundles", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-cli-clean-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, ".ui-verify/runs/20261217-1000-abcd");
  await fs.mkdir(path.join(runDir, "media"), { recursive: true });
  await fs.mkdir(path.join(runDir, "cases/case-1"), { recursive: true });
  await fs.writeFile(path.join(runDir, "media/review.mp4"), "video");
  await fs.writeFile(path.join(runDir, "cases/case-1/meta.json"), "{}");
  await writeJSON(path.join(runDir, "result.json"), { id: "20261217-1000-abcd" });

  const mediaOnly = await command(
    [process.execPath, "run", cliPath, "clean", "--root", root],
    { cwd: packageDir },
  );
  assert.equal(mediaOnly.code, 0);
  assert.equal(mediaOnly.stdout.trimEnd().split("\n").at(-1), "RESULT 1 removed");
  await fs.access(path.join(runDir, "cases/case-1/meta.json"));
  await fs.access(path.join(runDir, "result.json"));
  await assert.rejects(fs.access(path.join(runDir, "media")));

  const withBundles = await command(
    [process.execPath, "run", cliPath, "clean", "--root", root, "--bundles"],
    { cwd: packageDir },
  );
  assert.equal(withBundles.code, 0);
  assert.equal(withBundles.stdout.trimEnd().split("\n").at(-1), "RESULT 1 removed");
  await assert.rejects(fs.access(runDir));
});

test("cli rejects unknown verbs and unknown flags with ERROR and RESULT", async () => {
  const unknownVerb = await command(
    [process.execPath, "run", cliPath, "freeze"],
    { cwd: packageDir, allowFailure: true },
  );
  assert.equal(unknownVerb.code, 2);
  assert.match(unknownVerb.stdout, /^ERROR Unknown verb: freeze/m);
  assert.equal(unknownVerb.stdout.trimEnd().split("\n").at(-1), "RESULT undecidable");

  const unknownFlag = await command(
    [process.execPath, "run", cliPath, "check", "--bogus", "--json"],
    { cwd: packageDir, allowFailure: true },
  );
  assert.equal(unknownFlag.code, 2);
  const parsed: unknown = JSON.parse(unknownFlag.stdout);
  assert.equal(typeof parsed, "object");

  for (const removedFlag of [
    ["video", "/tmp/unused-run", "--dpr", "2"],
    ["video", "/tmp/unused-run", "--fps", "10"],
    ["video", "/tmp/unused-run", "--fps", "61"],
    ["publish", "--run", "/tmp/unused-run", "--pr", "https://github.com/o/r/pull/1", "--allow-candidate"],
    ["publish", "--run", "/tmp/unused-run", "--pr", "https://github.com/o/r/pull/1", "--max-upload-bytes", "10000001"],
    ["open", "/tmp/unused-case", "--headless"],
  ]) {
    const res = await command([process.execPath, "run", cliPath, ...removedFlag], {
      cwd: packageDir,
      allowFailure: true,
    });
    assert.equal(res.code, 2);
    assert.match(res.stdout, /^ERROR /m);
  }
});

test("cli schema prints JSON Schema via z.toJSONSchema and ends with RESULT", async () => {
  const textRun = await command([process.execPath, "run", cliPath, "schema", "result"], {
    cwd: packageDir,
  });
  assert.equal(textRun.code, 0);
  const textLines = textRun.stdout.trimEnd().split("\n");
  assert.equal(textLines.at(-1), "RESULT schema result");
  const jsonPart = JSON.parse(textLines.slice(0, -1).join("\n"));
  assert.equal(jsonPart.type, "object");
  assert.equal(jsonPart.additionalProperties, false);

  const jsonRun = await command(
    [process.execPath, "run", cliPath, "schema", "ui-verify.json", "--json"],
    { cwd: packageDir },
  );
  assert.equal(jsonRun.code, 0);
  const payload = parse(schemaJsonSchema, JSON.parse(jsonRun.stdout), "schema --json output");
  assert.equal(payload.name, "config");
  assert.equal(payload.schema.additionalProperties, false);
  const configRequired = Array.isArray(payload.schema.required) ? payload.schema.required : [];
  for (const defaulted of ["readyUrl", "testsDir", "serverTimeoutMs", "caseTimeoutMs", "artifactsDir"]) {
    assert.equal(
      configRequired.includes(defaulted),
      false,
      `config schema must not mark defaulted field ${defaulted} as required`,
    );
  }

  const unknown = await command([process.execPath, "run", cliPath, "schema", "bogus"], {
    cwd: packageDir,
    allowFailure: true,
  });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stdout, /^ERROR Unknown schema "bogus"/m);
  assert.equal(unknown.stdout.trimEnd().split("\n").at(-1), "RESULT undecidable");
});
