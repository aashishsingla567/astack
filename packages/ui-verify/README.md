# ui-verify

Agent-neutral UI verification CLI, Playwright capture fixture, and GitHub PR video publisher using a project's own Playwright installation.

## Requirements

- Node 22.18+ (runs the project's Playwright runner and compiled `dist/`) and Bun 1.3+
- Project-local `@playwright/test` and Chromium
- `ffmpeg` and `ffprobe` for `video`
- `gh` with `pr comment --attach` and repository push access for `publish`

Verify the toolkit from `packages/ui-verify`:

```sh
bun install
bun run doctor
```

## Project workflow

Run commands from your application root, using an installed `ui-verify` binary or `bun run /path/to/astack/packages/ui-verify/src/cli.ts`:

```sh
ui-verify init
# Configure serve (with {PORT}), readyUrl, identityHeader, testsDir, and optional playwrightProject in ui-verify.json.
ui-verify doctor --for check
ui-verify look /
ui-verify check
ui-verify video .ui-verify/runs/<run-id>
# Or with linear timing and explicit fps (24..60):
ui-verify video .ui-verify/runs/<run-id> --timing real --fps 24
# Inspect exact replay offsets or step evidence from a case bundle:
ui-verify frames .ui-verify/runs/<run-id>/cases/<case-id> --at 500,1500
ui-verify steps .ui-verify/runs/<run-id>/cases/<case-id>
# Human-only interactive replay viewer (scrubber + play/pause in headed Chromium):
ui-verify open .ui-verify/runs/<run-id>/cases/<case-id>
# For manual reproduction in headed Chromium:
ui-verify record --url http://127.0.0.1:3000/
# When PR publication is requested:
ui-verify publish --run .ui-verify/runs/<run-id> --pr https://github.com/OWNER/REPO/pull/NUMBER
```

Specs import `test`, `expect`, and `mark` from `@aashishsingla567/ui-verify/playwright`. The fixture overrides `contextOptions` and `context` in terms of themselves so project `use` settings stay intact while streaming unmasked rrweb events into `cases/<case-id>/meta.json` and `doc-<n>.jsonl.gz`. See [the capture policy](../../skills/optional/ui-verify/references/usage.md#capture-policy), [the fixture example](examples/fixture/tests/form.spec.ts), and [design decisions](docs/decisions.md).

## Verdict contract and retention

- `check` runs Playwright serially with `retries: 0`, `forbidOnly: true`, an owned fixture server on an ephemeral port, one Chromium project (or `playwrightProject` from `ui-verify.json`), and a typed reporter writing `verdicts.jsonl`.
- Output lines use fixed prefixes (`PASS`, `FAIL`, `SKIP`, `ERROR`, `NOTE`, `RUN`, `FILE`, `PAGE`, `GRID`) and end with `RESULT`. Pass `--json` to print one JSON object.
- `check` exits `0` when all tests pass, `1` on failed or skipped tests, and `2` on config errors, missing tests, timeout caps, or truncated/errored captures.
- `video` defaults to `--timing skip-idle` (showing `+Ns skipped` on skipped spans) at `--fps 30` (range `24..60`) and writes `review.mp4`, `review.json`, and `render.json` (`assetMisses`, `unsettled`; exits `2` on unsettled frames).
- `frames` renders PNGs at exact `--at` millisecond offsets (optional `--dpr`) on the render page; `steps` writes `steps.json`, `steps.md`, and step screenshots from a bare bundle; `open <case>` launches the headed interactive render viewer for humans.
- `clean` deletes rendered media only; pass `--bundles` to delete captured run bundles.
- `publish` keeps git provenance from `result.json` and refuses a dirty tree or a `HEAD` differing from the PR head.

## Package checks

Run inside `packages/ui-verify`:

```sh
bun run typecheck
bun run test
bun run test:browser
bun run doctor
```
