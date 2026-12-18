---
name: product-video
description: >-
  Make narrated product walkthrough MP4s from a Playwright scenario using ui-verify. Use when asked for a product video, demo or narrated walkthrough of a web flow. Records with Playwright's own screencast, then builds captions, chapters and loudness-normalised audio.
---

# Product walkthrough videos

Build walkthroughs with [ui-verify walkthrough](../../../packages/ui-verify/README.md#walkthrough-videos). Run the CLI from the package (`ui-verify help`, or `bun run packages/ui-verify/src/cli.ts` in an astack checkout). Use synthetic data only: recordings are not masked.

1. Write the scenario with `withWalkthrough` from `@aashishsingla567/ui-verify/walkthrough`. Wrap each beat in `walk.step(id, ...)`, and use `walk.title()`, `walk.press(keys)`, `walk.chapter(title)` and `walk.hold(ms)` inside it.
2. In a work directory outside the repo, add `script.json`: `{title, cues: [{id, step, say, caption?, holdMs?}], pacing?}`. Each cue's `step` names a `walk.step` id. Add an optional `theme.json` (canvas, colours, fonts as local files, logo, title, cursor). Unknown keys fail.
3. Record with the project's own runner: `WALKTHROUGH_DIR=<dir> playwright test <scenario>`. The fixture writes to `WALKTHROUGH_DIR` when it is set, and otherwise to the test's output folder, so always set it. `theme.json` and `script.json` must sit in `<dir>`.
4. Build: `ui-verify walkthrough build --dir <dir> [--voice-config FILE]`.
5. Verify: `ui-verify walkthrough verify --dir <dir> --level full`. Every check must PASS. A check that could not run is a FAIL.

Voices come from `--voice-config FILE`, or from `<dir>/voice.json` when that exists; otherwise timing is silent. `{"kind":"silent"}` times each cue by words per minute. `{"kind":"command","argv":["espeak-ng","-w","{out}","{text}"]}` runs an argv template with `{text}` and `{out}`, with no shell. `{"kind":"files","dir":"voices"}` reads one `<cue-id>.{wav,mp3,m4a,flac}` per cue, so audio made by an agent or an MCP plugs in there.

Every key of `theme.json` and each voice config shape is in [references/theme-and-voices.md](references/theme-and-voices.md).

To re-voice or re-time, edit `script.json` and build again. No re-recording is needed. Changing the title card, colours or fonts needs a new recording.

Run the `prose-unslop` skill on the `say` text when it is available.

Outputs go to `<dir>/out/`: `<slug>.mp4`, `<slug>.srt`, `chapters.txt`, `poster.png`, `contact-sheet.png` and `timeline.json`. Keep `<dir>` outside the repo and never commit media.
