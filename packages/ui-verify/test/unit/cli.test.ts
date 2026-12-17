import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { command } from "../../src/core.ts";
import { boolean, literal, nullable, object, parse, string } from "../../src/schema.ts";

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
  assets: object({
    rrweb: object({
      version: string,
      dist: string,
      resolved: boolean,
    }),
    rrwebPlayer: object({
      version: string,
      dist: string,
      resolved: boolean,
    }),
  }),
  tools: object({
    ffmpeg: binaryStatusSchema,
    ffprobe: binaryStatusSchema,
    gh: binaryStatusSchema,
  }),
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
});

test("cli doctor --self verifies runtime, bundled replay assets, and host tools", async () => {
  const result = await command([process.execPath, "run", cliPath, "doctor", "--self"], {
    cwd: packageDir,
  });
  assert.equal(result.code, 0);
  const report = parse(doctorSelfSchema, JSON.parse(result.stdout), "doctor --self output");
  assert.equal(report.status, "ok");
  assert.equal(report.runtime.active, "bun");
  assert.equal(report.runtime.bun.available, true);
  assert.equal(report.assets.rrweb.resolved, true);
  assert.equal(report.assets.rrwebPlayer.resolved, true);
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
