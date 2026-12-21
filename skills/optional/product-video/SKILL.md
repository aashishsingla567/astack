---
name: product-video
description: >-
  Use when asked to record or edit a web product demo, feature walkthrough,
  release clip, or narrated how-to video. Not for UI regression tests.
---

# Product videos

## Write for the viewer

Pick one audience and one outcome. Open on the task the viewer wants to finish. Show the shortest path through the product, then leave the result visible long enough to read. For a change, use the same starting state before and after so the difference is obvious.

Write a sentence per shot. Give the viewer a reason to use a shortcut before naming it. Keep test locators and internal step IDs out of narration. Read the script aloud and cut words that repeat visible labels.

Use a dark theme throughout. Point to a specific result with an arrow, outline an area when several controls matter, and leave the rest of the frame clear. Wait for the result to appear before the callout. Keep labels short enough to read without pausing.

## Example when demonstrating a shortcut

- **Bad** "Now I'm pressing Control K." An arrow points at the empty search box before the results load.
- **Good** "To reopen a recent project, press Control K." Show separate Ctrl and K keycaps as you press them. Point to the project once it appears.

## Compile the video

Use only disposable data. Recordings are unmasked. Keep the working directory and all media outside the repo. Run `video-core help` or use `bun run <astack-checkout>/packages/video-core/src/main.ts` in its place.

1. Run `video-core doctor --self`. Check `record.ready`, ffmpeg, and ffprobe. Start the app or use an existing URL.
2. Adapt `<astack-checkout>/packages/video-core/examples/scenario.ts`. Wrap each shot in `walk.step(id, ...)`. Use `walk.title()` for a title, `walk.chapter(title)` for a section, and `walk.press("Control+k", { note: "Search projects" })` to demonstrate a shortcut.
3. Set the canvas, local fonts, and title in [theme.json](references/theme-and-voices.md) before recording. Run `video-core record --url URL --scenario FILE --dir DIR`.
4. Write `DIR/script.json` in viewing order. Match each `step` to the scenario. Adjust the arrow coordinates and delay after inspecting the captured frame.

```json
{
  "title": "Search projects",
  "cues": [
    { "id": "open", "step": "search", "say": "Press Control K to search projects." },
    { "id": "recent", "step": "results", "say": "Recently opened projects appear first.",
      "label": "Recent projects", "point": { "x": 0.46, "y": 0.4 }, "showAfterMs": 350 }
  ]
}
```

5. Run `video-core build --dir DIR`. For narration, use a trusted `--voice-config FILE` or review `DIR/voice.json` before building. Without either, the video is silent. Rebuild to change speech, captions, or annotations. Rerecord only when the captured actions or live overlays change.
6. Run `video-core verify --dir DIR --level full`. Resolve every failed check. Watch the MP4 in `DIR/out/` with and without sound. Check that the arrow lands on its target, shortcuts match the action, and the final sentence finishes. Deliver the MP4 and SRT together.
