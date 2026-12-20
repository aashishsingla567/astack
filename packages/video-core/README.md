# video-core

Record a Playwright scenario or edit existing clips. This package owns the shared renderer, speech generation, captions, chapters, and output checks. The [product-video skill](../../skills/optional/product-video/SKILL.md) guides editorial choices. [ui-verify](../ui-verify) maps recorded cases into shots and keeps original evidence separate.

## Record a walkthrough

Use the repository's Bun version, Node 20+, ffmpeg, ffprobe, and the adjacent [automation-core](../automation-core) package. From this directory, run the following commands with an app that uses disposable data. Recordings are unmasked.

```sh
bun install --frozen-lockfile
bunx playwright install chromium
bun run doctor
dir=$(mktemp -d)
bun src/main.ts record --url http://localhost:3000 --scenario examples/scenario.ts --dir "$dir"
cp examples/script.json "$dir/"
bun src/main.ts build --dir "$dir"
bun src/main.ts verify --dir "$dir" --level full
```

Check `record.ready` and both media tools before recording. The CLI exits 1 for failed scenarios or verification checks and 2 for invalid input.

Start with [scenario.ts](examples/scenario.ts) and [script.json](examples/script.json). Each cue needs a unique lowercase `id`, recorded `step`, and spoken `say` text. Use `caption` for a shorter subtitle and `holdMs` to extend a shot. Edit the script and rebuild to change pacing or narration. The MP4, SRT, chapter list, poster, contact sheet, and timeline land in `out/`.

## Callouts and shortcuts

- Set `point: { x: 0.48, y: 0.52 }` to aim an arrow. Add a short `label` beside it. The arrow points toward the target from the side with more space.
- Set `highlight: { x, y, width, height }` for an outline. All coordinates are fractions of the output frame, measured from its top left after scaling and padding.
- Use `walk.press("Control+k", { note: "Search projects" })` for a live shortcut. On existing footage, `keys: ["Ctrl", "K"]` draws the same keycaps with `label` as their note. Only show shortcuts the recording demonstrates.
- Use `showAfterMs` to wait for the result before showing an annotation. The annotation stays until the cue ends. Use the same canvas aspect ratio as the recording when possible.

The default theme is dark. Configure local fonts, colors, timing, and trusted voice commands in the [theme and voice reference](../../skills/optional/product-video/references/theme-and-voices.md).

## Use in another workflow

Import `buildVideo(dir, voice, sources)` from `video-core/build`. Supply one or more `{ file, markers }` entries with `step-begin` and `step-end` markers in milliseconds. Give each step a unique name across sources. Use a separate working directory containing `script.json` because an external edit writes its own `markers.json`. Choose `{ kind: "silent" }`, local files, or a trusted command for speech.

For a simple cut, `assemble` from `video-core/assemble` joins title cards and full clips in one H.264 encode. For speech alone, `voiceCues` from `video-core/voice` accepts a list of `{ id, say }` entries. These APIs work without a verification run.
