import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseScript, slugify, type Cue } from "../../src/script.ts";
import { actionStyle, calloutHtml } from "../../src/overlays.ts";
import { defaultTheme, loadTheme, themeSchema } from "../../src/theme.ts";
import { loadVoiceSpec, parseVoiceConfig, silentMs, voiceCues } from "../../src/voice.ts";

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

test("callouts preserve mixed case and symbols, escape markup and stay inside the frame", () => {
  const highlight = { x: 0.25, y: 0.7, width: 0.5, height: 0.1 };
  const label = "Before → <Save> & close";
  const script = parseScript({ ...good, cues: [{ ...cue, label, highlight }] });
  const html = calloutHtml(defaultTheme, script.cues[0] ?? {});
  assert.match(html, /Before → &lt;Save&gt; &amp; close/);
  assert.match(html, /top:10%/);
  assert.match(html, /#99c1ff/);
  assert.equal(actionStyle().title, "display:none");
  for (const change of [{ x: -0.1 }, { height: 0.4 }, { width: 0 }]) {
    assert.throws(() => parseScript({ ...good, cues: [{ ...cue, highlight: { ...highlight, ...change } }] }), /inside the frame/);
  }
});

test("pointers flip at the right edge and shortcut keys remain separate from notes", () => {
  const cueWith = (extra: object) => parseScript({ ...good, cues: [{ ...cue, ...extra }] });
  assert.throws(() => cueWith({ point: { x: 1.1, y: 0.5 } }), /point.x/);
  assert.throws(() => cueWith({ keys: [] }), /short key/);
  const html = calloutHtml(defaultTheme, { point: { x: 0.9, y: 0.5 }, label: "Open <search>", keys: ["Ctrl", "K"] });
  assert.match(html, /row-reverse/);
  assert.match(html, /<kbd>Ctrl<\/kbd><b>\+<\/b><kbd>K<\/kbd>/);
  assert.match(html, /Open &lt;search&gt;/);
});

test("theme validation rejects unknown keys and odd canvas sides", () => {
  assert.equal(themeSchema.issue({ colours: {} }, "theme.json") === null, false);
  assert.equal(themeSchema.issue({ logo: "logo.png" }, "theme.json") === null, false);
  assert.equal(themeSchema.issue({ fonts: { body: "body.woff2" } }, "theme.json"), null);
  assert.ok(themeSchema.issue({ fonts: { body: "https://example.org/font.ttf" } }, "theme.json"));
  assert.equal(themeSchema.issue({ canvas: { width: 1281, height: 720, fps: 30 } }, "theme.json") === null, false);
  assert.equal(themeSchema.issue({ canvas: { width: 1280, height: 720, fps: 30 } }, "theme.json"), null);
});

test("a missing theme.json falls back to the dark theme", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-theme-"));
  try {
    assert.deepEqual(await loadTheme(dir), {
      canvas: { width: 1280, height: 720, fps: 30 },
      colors: { background: "#0e121b", text: "#f7f9ff", accent: "#99c1ff", muted: "#b9c3d5" },
      title: { heading: "Walkthrough", durationMs: 2500 },
      cursor: { visible: true },
      fontCss: "",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("silent timing follows words per minute", () => {
  assert.equal(silentMs("one two three", 150), 1200);
});

test("files voice rejects a cue with no audio file or with two", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-voice-"));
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-voice-"));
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-voice-"));
  try {
    assert.deepEqual(await loadVoiceSpec(undefined, dir), { kind: "silent" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
