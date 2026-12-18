import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseScript, slugify, type Cue } from "../../src/walkthrough/script.ts";
import { loadTheme, themeSchema } from "../../src/walkthrough/theme.ts";
import { loadVoiceSpec, parseVoiceConfig, silentMs, voiceCues } from "../../src/walkthrough/voice.ts";

const cue = { id: "a", step: "a", say: "Hello there." };
const good = { title: "Demo", cues: [cue] };

test("script validation rejects unknown keys and duplicate cue IDs", () => {
  assert.equal(parseScript(good).pacing.wpm, 150);
  assert.throws(() => parseScript({ ...good, extra: true }), /unknown key/);
  assert.throws(() => parseScript({ ...good, pacing: { speed: 2 } }), /unknown key/);
  assert.throws(() => parseScript({ ...good, cues: [{ ...cue, colour: "red" }] }), /unknown key/);
  assert.throws(() => parseScript({ ...good, cues: [cue, cue] }), /Duplicate cue id: a/);
  assert.equal(slugify("Product Walkthrough!"), "product-walkthrough");
});

test("theme validation rejects unknown keys and odd canvas sides", () => {
  assert.equal(themeSchema.issue({ colours: {} }, "theme.json") === null, false);
  assert.equal(themeSchema.issue({ canvas: { width: 1281, height: 720, fps: 30 } }, "theme.json") === null, false);
  assert.equal(themeSchema.issue({ canvas: { width: 1280, height: 720, fps: 30 } }, "theme.json"), null);
});

test("a missing theme.json falls back to the neutral theme", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-theme-"));
  try {
    const theme = await loadTheme(dir);
    assert.equal(theme.canvas.width, 1280);
    assert.equal(theme.logoUrl, null);
    assert.equal(theme.fontCss, "");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("silent timing follows words per minute", () => {
  assert.equal(silentMs("one two three", 150), 1200);
});

test("files voice rejects a cue with no audio file or with two", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-voice-"));
  const duplicated: Cue[] = [{ id: "a", step: "a", say: "Hi." }];
  const missing: Cue[] = [{ id: "b", step: "b", say: "Hi." }];
  try {
    await fs.writeFile(path.join(dir, "a.wav"), "");
    await fs.writeFile(path.join(dir, "a.mp3"), "");
    await assert.rejects(voiceCues({ kind: "files", dir }, duplicated, dir, 150), /found 2/);
    await assert.rejects(voiceCues({ kind: "files", dir }, missing, dir, 150), /cue "b"; found 0/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("command voice needs both {text} and {out} placeholders", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-voice-"));
  try {
    await assert.rejects(
      voiceCues({ kind: "command", argv: ["say", "{text}"] }, [], dir, 150),
      /needs both/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("voice config accepts its three kinds and rejects unknown keys", () => {
  assert.deepEqual(parseVoiceConfig({ kind: "silent", wpm: 120 }, "voice.json"), { kind: "silent", wpm: 120 });
  assert.deepEqual(parseVoiceConfig({ kind: "files", dir: "voices" }, "voice.json"), { kind: "files", dir: "voices" });
  assert.throws(() => parseVoiceConfig({ kind: "silent", voice: "Daniel" }, "voice.json"), /unknown key/);
  assert.throws(() => parseVoiceConfig({ kind: "command", argv: "say" }, "voice.json"), /argv/);
});

test("voice config defaults to silent when voice.json is absent", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-voice-"));
  try {
    assert.deepEqual(await loadVoiceSpec(undefined, dir), { kind: "silent" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
