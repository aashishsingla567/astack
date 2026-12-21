import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";
import { command } from "automation-core/runtime";
import { array, boolean, object, parse, parseJSONText, string } from "automation-core/schema";

const cliPath = path.resolve(import.meta.dir, "../../src/main.ts");
const cli = (...args: string[]) =>
  command([process.execPath, cliPath, ...args], { allowFailure: true });

test("doctor reports whether this package can record a scenario", async () => {
  const result = await cli("doctor", "--self");
  assert.equal(result.code, 0, result.stderr);
  const { record } = parse(
    object({ record: object({ ready: boolean, missing: array(string) }) }),
    parseJSONText(result.stdout),
    "doctor --self",
  );
  assert.equal(record.ready, record.missing.length === 0);
});

test("record rejects URLs with credentials before opening a browser", async () => {
  const result = await cli("record", "--url", "https://user:secret@example.test", "--scenario", "demo.ts", "--dir", ".");
  assert.equal(result.code, 2);
  assert.match(result.stderr, /baseURL must not contain credentials/);
  assert.doesNotMatch(result.stderr, /secret/);
});
