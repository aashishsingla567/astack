import { test } from "bun:test";
import assert from "node:assert/strict";
import { command, expand, parseBaseURL, runAll } from "../src/runtime.ts";
import { parseFlags } from "../src/cli.ts";

test("command arguments retain whitespace and literal placeholder text", async () => {
  const text = "Save {out} & close";
  const args = expand(["-e", "console.log(process.argv[1])", "{TEXT}"], { TEXT: text, out: "a.wav" });
  assert.equal((await command([process.execPath, ...args])).stdout.trim(), text);
  assert.throws(() => expand(["{MISSING}"], {}), /Unknown command placeholder/);
});

test("invalid flags and credentials fail before launch", () => {
  assert.throws(() => parseFlags(["--dir", "one", "--dir", "two"]), /Duplicate/);
  assert.throws(() => parseBaseURL("https://user:pass@example.org"), /credentials/);
});

test("a failing cleanup still runs the remaining steps", async () => {
  let closed = false;
  await assert.rejects(runAll([
    async () => { throw new Error("stop failed"); },
    async () => { closed = true; },
  ], "cleanup"), /stop failed/);
  assert.ok(closed);
});
