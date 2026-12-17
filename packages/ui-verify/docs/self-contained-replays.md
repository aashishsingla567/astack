# Self-contained replays for LLM debugging

Use **rrweb 2.2.0 (MIT)** directly. The toolkit records and exports local files; no dashboard, MCP server, replay backend, or hosted model service is required. Open a replay locally or host the static files yourself.

All captures are unmasked: visible DOM text, typed values (including password fields), and URLs are recorded verbatim. Run only against synthetic fixture data.

## What is retained

With mandatory `replay: { "provider": "rrweb" }` in an approved fixture profile, each case writes:

- `cases/CASE-ID/meta.json` and `cases/CASE-ID/doc-<n>.jsonl.gz`: streamed, gzip-compressed NDJSON document logs written incrementally during the run.
- `replays/CASE-ID.txt`: bounded evidence for an LLM with requirement, expected value, outcome, page and document URLs, actions and labelled targets, typed input values, sampled visible text, uncaught errors, and HTTP error statuses.

These survive `package` compact cleanup alongside `review.mp4` and `review.json`. `result.json` indexes the files and reports replay status (`recorded`, `partial`, `truncated`, or `unavailable`) separately from test outcomes.

```sh
ui-verify replays --run /path/to/run
ui-verify replays --run /path/to/run --case SAVE-ACCOUNT
```

The first command prints a small case index. The second prints that case's readable `.txt` timeline rather than dumping raw DOM events. Text output caps at approximately 32 KB per case and state samples cap at 2,000 characters, with truncation marked in the output. This is observed evidence, not an AI diagnosis or proof of code-level cause. Read the failed case first, compare observed and expected behavior against the tested commit, fix the bug, and rerun.

## Before/after evidence for LLMs

The PR artifact processor opens each replay in the project's Playwright Chromium with network requests blocked. It seeks rrweb to either side of navigation, click, input, submit, and error markers, saves PNGs, and writes deterministic descriptions from the marker and recorded page-text checkpoints. For example: `Input "40" on "Amount".` or `Clicked "Save account". Recorded page text added "Saved amount 40".`

Start at `agent-guide.md` in a downloaded step artifact. Each step directory contains:

- `steps.md`: action observations with links to before and after PNGs.
- `steps.json`: steps with source event/document IDs, timestamps, screenshot hashes, rendered text samples, and explicit gaps.
- `screenshots/*.png`: reconstructed viewport images.
- `index.html`: an offline side-by-side HTML report without JavaScript.

The before frame is one millisecond before the marker, and the after frame is just before the next supported marker in the same document or at the last retained event. Different documents keep separate windows. Images are **rrweb reconstructions, not native browser screenshots**. External remote assets, canvas, uninstrumented frames, and other uncaptured state may be missing unless captured. Reports preserve capture-limit and missing-ending warnings. Step extraction defaults to the first 24 supported markers (up to 48 images), a 16 MB PNG budget, and a 1920x1080 viewport cap.

Process an automated bundle or imported manual recording directly:

```sh
ui-verify explain-replay --events ./manual-report/meta.json \
  --player ./manual-report/replay.html --out ./manual-steps
```

The output directory must be empty. `--max-steps` accepts 1 to 100 steps.

## Automated capture and streaming limits

Add to an approved profile:

```json
{
  "replay": { "provider": "rrweb" }
}
```

Use `withEvidence(test)` and the normal `doctor`, `freeze`, `run`, `package` workflow. The runner installs the recorder before app scripts in toolkit-owned contexts and streams events through Playwright's `__uiVerifyReplayBatch` binding. In the browser, events buffer and flush every `100 ms` or `256 KB` (and synchronously on `pagehide` before navigation or teardown). Node writes them incrementally to `cases/<CASE-ID>/doc-<n>.jsonl.gz` via `zlib.createGzip`.

There are no artificial 20,000-event, 128-document, or 2 MB per-context caps. The only capture ceiling is `1 GiB` compressed per case by default (configurable via `replay.maxBytes` between `100 KB` and `1 GiB` compressed). When compressed output exceeds the ceiling, `meta.json` records `status: "truncated"` and `atMs`, later batches are dropped cleanly without corrupting gzip streams, and `ui-verify run` exits with code `2`.

A closed popup may still lose final events unless you call `await popup.evaluate(() => uiVerifyReplay?.stop())` before closing it. Pages missing a full snapshot, missing final flushes, or exceeding limits remain marked in `meta.json` and `result.json`.

## Manual sessions on your own app

Generate `recorder.js` once, serve it on your app during an intentional debug session over HTTPS or localhost, and download the export before closing the tab:

```sh
ui-verify recorder --out ./public/debug --commit YOUR_BUILD_SHA
```

```html
<script src="/debug/recorder.js" defer></script>
<button onclick="uiVerifyReplay.download()">Download debug replay</button>
```

`recorder.js` uses the same unmasked rrweb configuration and makes no network requests. It flushes same-origin navigation batches into `sessionStorage` synchronously on `pagehide` so same-origin reloads remain in one export. Export with `uiVerifyReplay.download()` or `await uiVerifyReplay.export()`, and clear with `await uiVerifyReplay.clear()`.

Convert a manual export (`.json`, `.json.gz`, or bundle directory) into an offline bundle, `.json.gz`, `.html` player, and `.txt` timeline:

```sh
ui-verify import-replay --file ./manual-replay.json --out ./manual-report
```

## PR playback and interactive player

`package` renders `review.mp4` directly from each case's rrweb bundle at 10 fps (sampling idle stretches over 1.5 s down to about 500 ms), adds title cards, and validates the output. `publish --pr` uploads `review.mp4` to GitHub's native PR video comment player (10 MB free-plan / 100 MB paid-plan limit; default package target is 8 MB). Standalone `.html` players and `ui-verify player --out ./player-site` open local `.json`, `.json.gz`, or multi-file `meta.json` + `doc-<n>.jsonl.gz` bundles completely offline under a strict CSP (`connect-src 'none'`).

The static player skips inactive gaps over 1.5 s (`inactivePeriodThreshold`) at high speed (`skipPlayMs`), stores the checkbox toggle in `localStorage`, and supports `#skipInactive=0` or `#skipInactive=1`.

`bun run test` and `bun run test:browser` cover streaming gzip bundles, unmasked capture, navigation tails, compressed ceiling truncation, offline playback, and deterministic video rendering against real Chromium and rrweb.
