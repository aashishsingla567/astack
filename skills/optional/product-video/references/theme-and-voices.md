# Theme and voice files

Put the theme in the recording directory. Each supplied section replaces its defaults. Unknown keys fail validation.

## theme.json

The default theme and browser color preference are dark. Changing a recorded title or keycap needs a new recording. Script callouts update on rebuild. Every section is optional.

```json
{
  "canvas": { "width": 1280, "height": 720, "fps": 30 },
  "colors": { "background": "#0e121b", "text": "#f7f9ff", "accent": "#99c1ff", "muted": "#b9c3d5" },
  "title": { "eyebrow": "Product", "heading": "Walkthrough", "subheading": "Optional", "durationMs": 2500 },
  "cursor": { "visible": true },
  "fonts": { "heading": "fonts/heading.woff2", "body": "fonts/body.woff2" }
}
```

- `canvas`: even `width` and `height`, and a whole-number `fps`. Default 1280 x 720 at 30 fps.
- `colors`: four `#rrggbb` values. All four are required when the section is present.
- `title`: `heading` and `durationMs` are required when the section is present. The default is the heading "Walkthrough" for 2500 ms.
- `cursor`: `visible` shows the pointer on actions. Default `true`.
- `fonts`: `.woff2`, `.woff`, `.ttf` or `.otf` files, relative to the folder. Default: system fonts.

## Voice config

Use only trusted voice configs. `video-core build` reads `--voice-config FILE` or the recording folder’s `voice.json`. `ui-verify annotate` requires the explicit flag for speech. Both default to silent timing. Choose one of these configurations.

```json
{ "kind": "silent", "wpm": 150 }
{ "kind": "command", "argv": ["espeak-ng", "-w", "{out}", "{text}"] }
{ "kind": "files", "dir": "voices" }
```

- `silent` times each cue by words per minute. `wpm` defaults to `pacing.wpm` in script.json, which is 150.
- `command` runs `argv` with no shell. `{text}` and `{out}` must both appear. Each placeholder is replaced inside its own element. The audio goes to a temp file, which is renamed into the cache only after the command exits zero and the audio probes. A failed run names the cue.
- `files` needs exactly one `<cue-id>.{wav,mp3,m4a,flac}` per cue. `dir` is relative to the config file.
