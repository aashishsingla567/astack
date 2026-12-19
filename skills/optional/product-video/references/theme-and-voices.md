# Theme and voice files

Both files sit in the walkthrough folder. Unknown keys fail validation. A section you write replaces its default whole.

## theme.json

The title card, colours and fonts are baked into the recording, so changing them needs a new recording. Every key is optional.

```json
{
  "canvas": { "width": 1280, "height": 720, "fps": 30 },
  "colors": { "background": "#ffffff", "text": "#111827", "accent": "#2563eb", "muted": "#6b7280" },
  "title": { "eyebrow": "Product", "heading": "Walkthrough", "subheading": "Optional", "durationMs": 2500 },
  "cursor": { "visible": true },
  "fonts": { "heading": "fonts/heading.woff2", "body": "fonts/body.woff2" },
  "logo": "logo.png"
}
```

- `canvas`: even `width` and `height`, and a whole-number `fps`. Default 1280 x 720 at 30 fps.
- `colors`: four `#rrggbb` values. All four are required when the section is present.
- `title`: `heading` and `durationMs` are required when the section is present. The default is the heading "Walkthrough" for 2500 ms.
- `cursor`: `visible` shows the pointer on actions. Default `true`.
- `fonts`: `.woff2`, `.woff`, `.ttf` or `.otf` files, relative to the folder. Default: system fonts.
- `logo`: a `.png`, `.jpg`, `.jpeg`, `.svg` or `.webp` file, relative to the folder.

## Voice config

Pass `--voice-config FILE`, or put `voice.json` in the folder. Without either, timing is silent.

```json
{ "kind": "silent", "wpm": 150 }
{ "kind": "command", "argv": ["espeak-ng", "-w", "{out}", "{text}"] }
{ "kind": "files", "dir": "voices" }
```

- `silent` times each cue by words per minute. `wpm` defaults to `pacing.wpm` in script.json, which is 150.
- `command` runs `argv` with no shell. `{text}` and `{out}` must both appear. Each placeholder is replaced inside its own element. The audio goes to a temp file, which is renamed into the cache only after the command exits zero and the audio probes. A failed run names the cue.
- `files` needs exactly one `<cue-id>.{wav,mp3,m4a,flac}` per cue. `dir` is relative to the config file.
