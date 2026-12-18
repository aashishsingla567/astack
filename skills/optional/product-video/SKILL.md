---
name: product-video
description: >-
  Make narrated product walkthrough MP4s from a Playwright scenario using ui-verify. Use when asked for a product video, demo or narrated walkthrough of a web flow. Records with Playwright's own screencast, then builds captions, chapters and loudness-normalised audio.
---

# Product walkthrough videos

Build walkthroughs with the `ui-verify walkthrough` commands. Run `ui-verify help`. If that is not on PATH, run `bun run <astack-checkout>/packages/ui-verify/src/cli.ts help` and keep that prefix. If neither works, report the missing install. Use synthetic data only: recordings are not masked.

1. Start the app you want to film, or note the URL of the one already running.
2. Write the scenario outside the repo: a module whose default export is `async ({ page, walk, expect }) => {...}`. Open the app with `page.goto("/")`. Wrap each beat in `walk.step(id, ...)`, and use `walk.title()`, `walk.press(keys)`, `walk.chapter(title)` and `walk.hold(ms)` inside it. `.ts`, `.mts`, `.js` and `.mjs` scenarios load. `<astack-checkout>/packages/ui-verify/examples/walkthrough/scenario.ts` is a template.
3. Set the look before recording: optionally write `<dir>/theme.json` (canvas, colours, fonts as local files, logo, title, cursor). Unknown keys fail. The canvas sets the recording viewport, so the file must exist before step 4.
4. Record: `ui-verify walkthrough record --url <URL> --scenario <FILE> --dir <dir> [--headed]`. It runs the ui-verify package's own Playwright and Chromium, so the project needs no Playwright setup. It needs Node 20+ on PATH, because Playwright's test runner does not run under Bun. It writes `capture.webm` and `markers.json` into `<dir>`. A failing scenario prints `failure` with the end of Playwright's output and exits 1. If `ui-verify doctor --self` lists a missing item under `record.missing`, fix it; for Chromium, run `bunx playwright install chromium` in the package folder.
5. In `<dir>`, add `script.json`: `{title, cues: [{id, step, say, caption?, holdMs?}], pacing?}`. Each cue's `step` names a `walk.step` id.
6. Build: `ui-verify walkthrough build --dir <dir> [--voice-config FILE]`.
7. Verify: `ui-verify walkthrough verify --dir <dir> --level full`. Every check must PASS. A check that could not run is a FAIL.

Voices come from `--voice-config FILE`, or from `<dir>/voice.json` when that exists; otherwise timing is silent. `{"kind":"silent"}` times each cue by words per minute. `{"kind":"command","argv":["espeak-ng","-w","{out}","{text}"]}` runs an argv template with `{text}` and `{out}`, with no shell. `{"kind":"files","dir":"voices"}` reads one `<cue-id>.{wav,mp3,m4a,flac}` per cue, so audio made by an agent or an MCP plugs in there.

Every key of `theme.json` and each voice config shape is in [references/theme-and-voices.md](references/theme-and-voices.md).

To re-voice or re-time, edit `script.json` and build again. No re-recording is needed. Changing the title card, colours or fonts needs a new recording.

Run the `prose-unslop` skill on the `say` text when it is available.

Outputs go to `<dir>/out/`: `<slug>.mp4`, `<slug>.srt`, `chapters.txt`, `poster.png`, `contact-sheet.png` and `timeline.json`. Keep `<dir>` outside the repo and never commit media.
