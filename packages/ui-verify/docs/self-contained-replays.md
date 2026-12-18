# Self-contained replays for debugging

Use **rrweb 2.2.0 (MIT)** directly. The toolkit records and exports local files with no dashboard, MCP server, replay backend, or hosted model service.

See the [capture policy](../../../skills/optional/ui-verify/references/usage.md#capture-policy) before recording against any fixture app.

## What is retained

When you run `ui-verify check` or `ui-verify record --url <url>`, each case writes under `.ui-verify/runs/<run-id>/`:

- `verdicts.jsonl`: one typed JSON line per test or runner error written by `capture/reporter.ts`.
- `result.json`: test counts, execution status, evidence status, test-file hashes, runtime versions, and git `identity` provenance.
- `cases/<case-id>/meta.json` and `cases/<case-id>/doc-<n>.jsonl.gz`: streamed, gzip-compressed NDJSON document logs written incrementally during the run.

Captured bundles survive `ui-verify clean`. Pass `ui-verify clean --bundles` to remove run directories and bundles.

`meta.json` records per-document SHA-256 digests and overall status (`recorded`, `partial`, `truncated`, `unavailable`, or `error`) separately from test pass or fail outcomes. Each line in `doc-<n>.jsonl.gz` is an unmodified rrweb event readable with `gzip -dc` and `jq` or through `src/bundle.ts`.

## Automated capture and streaming limits

Import `test`, `expect`, and `mark` from `@aashishsingla567/ui-verify/playwright`, then run `ui-verify doctor --for check` and `ui-verify check`:

```sh
ui-verify doctor --for check
ui-verify look /
ui-verify check
```

The `@aashishsingla567/ui-verify/playwright` fixture overrides Playwright's `contextOptions` and `context` in terms of themselves so project `use` settings remain intact while recording stays on. Events stream through Playwright's `__uiVerifyReplayBatch` binding, buffer in the page every `100 ms` or `256 KB` (and synchronously on `pagehide`), and write incrementally to `cases/<case-id>/doc-<n>.jsonl.gz` via `zlib.createGzip`.

There are no 20,000-event, 128-document, or 2 MB per-context caps. The only capture ceiling is `1 GiB` compressed per case by default. When compressed output exceeds the ceiling, `meta.json` records `status: "truncated"` and `atMs`, later batches drop cleanly without corrupting gzip streams, and `ui-verify check` exits with code `2`.

A closed popup can still lose final events unless you await popup completion or close it cleanly. Pages missing a full snapshot, missing final flushes, or exceeding limits remain marked in `meta.json` and `result.json`.

## Manual sessions in launched Chromium

Run `ui-verify record --url <url>` to launch headed Chromium from the project's Playwright with the same unmasked recorder attached:

```sh
ui-verify record --url http://127.0.0.1:3000/
```

Recording runs until the browser window closes or `SIGINT` is sent, and writes a finalized bundle under `config.artifactsDir` (default `.ui-verify/runs/<run-id>/cases/manual/`) or `--out <dir>`.

## PR video encoding and publishing

Run `ui-verify video <run>` to render `review.mp4`, `review.json`, and `render.json` from captured bundles at 30 fps (`--fps` `24..60`). By default (`--timing skip-idle`), idle stretches over 1.5 s are sampled down to about 500 ms with a `+Ns skipped` badge; pass `--timing real` for linear replay time. `video` adds case title cards, seals network access and scripts inside the render page, records aborted requests in `assetMisses` and settle timeouts in `unsettled` (exiting `2`), and checks encoded output with `ffprobe`.

In [render-cost.test.ts](../test/browser/render-cost.test.ts), a 10-minute synthetic recording has 6,003 events (5 DOM mutations, 2 inputs, 2 scrolls, and 1 2D canvas update per second) and 18,022 planned frames at 30 fps. Across 300 frames sampled from ten 1-second windows in `openRenderSession` without screenshots, `render.seek` bookkeeping takes 0.4 ms median and 1.2 ms p95, `render.settle` takes 12.7 ms median and 14.4 ms p95, and `session.seekAndSettle` takes 14.6 ms median and 18.1 ms p95. On a 6-canvas recording where every canvas updates at 30 fps (97 planned frames, 89 active frames sampled), `render.seek` takes 0.3 ms median and 0.4 ms p95, `render.settle` takes 29.6 ms median and 31.0 ms p95, and `session.seekAndSettle` takes 31.4 ms median and 32.9 ms p95. Seek bookkeeping stays within the 5 ms per-frame budget, so capture does not set `checkoutEveryNms` and replay keeps one `Replayer` per document.

Run `ui-verify publish --run <run> --pr FULL_URL` to upload `review.mp4` via `gh` and update one marked PR comment. `publish` refuses runs from a dirty git tree or a commit that does not match the PR head.

`bun run test` and `bun run test:browser` cover streaming gzip bundles, unmasked capture, navigation tails, compressed ceiling truncation, `check` verdicts, `record` signal handling, and video rendering against real Chromium and rrweb.
