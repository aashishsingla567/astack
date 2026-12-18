# UI verify reference

`ui-verify` runs a project's own `@playwright/test` dependency against an owned fixture server and records unmasked rrweb bundles.

## CLI verbs

Replace `ui-verify` with `bun run packages/ui-verify/src/cli.ts` inside `astack`, or `bun run /path/to/astack/packages/ui-verify/src/cli.ts` from another repository, when no installed binary is on `PATH`.

```sh
ui-verify --help
ui-verify init [dir] [--serve CMD] [--root DIR]
ui-verify doctor [--for check|video|publish|walkthrough] [--root DIR]
ui-verify look [path] [--url URL] [--config FILE] [--root DIR] [--max-lines N]
ui-verify check [files...] [--grep PATTERN] [--url URL] [--config FILE] [--root DIR]
ui-verify record --url URL [--out DIR] [--root DIR]
ui-verify video <run> [--timing skip-idle|real] [--fps N] [--max-bytes N] [--keep-debug]
ui-verify frames <case> --at t1,t2,... [--dpr N] [--doc N] [--out DIR]
ui-verify steps <case> [--out DIR] [--max-steps N]
ui-verify open <case>
ui-verify publish --run DIR --pr FULL_URL [--allow-incomplete] [--max-upload-bytes N]
ui-verify clean [target] [--bundles] [--root DIR] [--run DIR]
ui-verify schema <name>
```

Pass `--json` to any verb to print one JSON object instead of line-oriented text.

### Verb timeouts and checks

| Verb | Cap | Purpose |
|---|---|---|
| `doctor` | 60 s | Check only what `--for` needs (`check` default, `video`, `publish`, `walkthrough`). |
| `init` | 30 s | Draft `ui-verify.json` in the target root without overwriting an existing file. |
| `look` | 120 s | Start the owned server and print `PAGE`, `GRID`, and ARIA snapshot lines. |
| `check` | 540 s | Start the owned server, run Playwright with overlay config, and emit verdicts. |
| `record` | 1800 s | Launch headed Chromium with recording attached until closed or `SIGINT`. |
| `video` | 300 s | Render `review.mp4`, `review.json`, and `render.json` from a recorded run directory. |
| `frames` | 120 s | Render exact-offset PNGs from a case bundle on the production render page. |
| `steps` | 120 s | Write `steps.json`, `steps.md`, and step screenshots from a bare case bundle. |
| `open` | none | Open a case replay in headed Chromium with scrubber controls for human review only. |
| `publish` | 120 s | Upload `review.mp4` and update one marked PR comment via `gh`. |
| `clean` | 30 s | Remove rendered media, or full run directories when `--bundles` is passed. |
| `schema` | 30 s | Print JSON Schema for a named boundary schema (`meta`, `result`, `review`, `render`, `verdict`, `config`, etc.). |

## Verdict contract

Text output uses fixed line prefixes: `PASS`, `FAIL`, `SKIP`, `ERROR`, `NOTE`, `RUN`, `FILE`, `PAGE`, `GRID`, plus indented 4-space detail lines and ARIA lines under `look`. Every verb prints `RESULT` as its final line.

Error details under `FAIL`, `SKIP`, and `ERROR` strip ANSI escape sequences and stack frames and cap output at 8 lines. When a test fails on a locator or times out, `capture/fixture.ts` snapshots the active page and `capture/reporter.ts` appends `Named things here:` with interactive names from that snapshot (or `unavailable (<reason>)` if the snapshot could not be read).

Exit codes:

- `0`: positive outcome (`check` tests all passed, `doctor` checks all passed, or verb succeeded).
- `1`: real negative finding in `check` (one or more tests failed or skipped).
- `2`: undecidable outcome (configuration error, missing tests, runner crash, timeout cap exceeded, or truncated/errored capture bundle).

## Project configuration

`ui-verify.json` configures the owned server and Playwright target. See `packages/ui-verify/examples/fixture/ui-verify.json` for a working example.

- `serve`: command string or string array supporting `{PORT}` placeholder (required unless `--url` is passed).
- `readyUrl`: relative path or URL template polled until HTTP 2xx before tests start (default `"/"`).
- `identityHeader`: optional HTTP response header name that must echo `UI_VERIFY_RUN_ID`.
- `testsDir`: relative path to spec files (default `"tests"`).
- `playwrightConfig`: relative path to the project's Playwright config (auto-detected if omitted).
- `playwrightProject`: optional Playwright project name to select during `check` (default: the first Chromium project).
- `serverTimeoutMs`: server readiness timeout in ms (default `60000`).
- `caseTimeoutMs`: per-test timeout fallback in ms (default `45000`).
- `artifactsDir`: relative run output directory (default `".ui-verify/runs"`). Gitignore this directory.

During `check`, `ui-verify` writes a temporary overlay config that imports the project Playwright config, clears `globalSetup`, `globalTeardown`, and `webServer`, selects `playwrightProject` or the first Chromium project (rejecting unisolated `dependencies` or `teardown`), forces `workers: 1`, `fullyParallel: false`, `retries: 0`, `repeatEach: 1`, `forbidOnly: true`, sets `trace: "off"`, `video: "off"`, `screenshot: "off"`, injects `baseURL`, and attaches the typed `ui-verify` reporter writing `verdicts.jsonl`.

## Writing specs

Import `test`, `expect`, and `mark` from `@aashishsingla567/ui-verify/playwright`:

```ts
import { expect, mark, test } from "@aashishsingla567/ui-verify/playwright";

test("saves the amount", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Account name").fill("Demo");
  await page.getByRole("button", { name: "Save account" }).click();
  await expect(page.locator("output")).toHaveText("Saved Demo amount 42");
  await mark.state(page, "saved Demo amount 42");
});
```

`contextOptions` and `context` extend Playwright's built-in fixtures in terms of themselves so `deviceScaleFactor`, `colorScheme`, `locale`, `timezoneId`, `storageState`, and `userAgent` from your project config are preserved. `contextOptions` also enables `bypassCSP: true` and `recordHar` (`content: "attach"`, `mode: "full"`) per case bundle, while `context` records `bypassCSP` into `meta.json`. Case identity defaults to a slug of `titlePath` plus a hash of `testInfo.testId`, and can be overridden with `{ annotation: { type: "case", description: "CASE-ID" } }`.

Closed popups and multi-page flows retain their recorded documents (`doc-1.jsonl.gz`, `doc-2.jsonl.gz`, and so on) in `cases/<case-id>/`.

## Capture policy

Captures are replay-only and unmasked. Both `check` and `record --url` record visible DOM text, attributes, typed inputs (including password fields), and URLs verbatim. Privacy markers such as `rr-block`, `rr-mask`, `rr-ignore`, `data-replay-*`, and `ph-no-capture` are ignored, and no masking option exists.

Run only against synthetic fixture data. Keep secrets, credentials, and customer data out of test fixtures, app servers, and recorded sessions.

## Artifacts, video, and cleanup

Each `check` or `record` run creates `.ui-verify/runs/<YYYYMMDD-HHMM-xxxx>/` containing:

- `result.json`: test counts, execution status, evidence status, test file hashes, runtime versions, and git `identity` provenance (`head`, `dirty`, `diffHash`).
- `verdicts.jsonl`: one typed line per test or runner error written by the Playwright reporter.
- `cases/<case-id>/meta.json` and `doc-<n>.jsonl.gz`: streamed gzip JSONL rrweb events (buffered in-page every `100 ms` or `256 KB` and flushed on `pagehide`, bounded at `1 GiB` compressed per case).
- `cases/<case-id>/network.har` and `<sha1>.*` body files: recorded HTTP traffic attached by Playwright during capture and verified by digest before replay.
- `cases/<case-id>/blobs/<sha256>`: SHA-256 sidecar payloads captured when page code calls `URL.createObjectURL` on a `Blob` (including web fonts recorded via `collectFonts: true`).

During `video`, `frames`, `steps`, and `open`, the renderer seals the browser context with no live network access. The renderer serves verified HAR entries and `blobs/*` payloads (rewritten to `http://uv-assets.invalid/<sha256>` under render CSP `font-src * data:`), and aborts any unrecorded request to record the URL in `assetMisses`.

Running `video <run>` renders `review.mp4`, `review.json`, and `render.json` directly from captured bundles at 30 fps (configurable via `--fps 24..60`). By default (`--timing skip-idle`), stretches with no user input longer than 1.5 seconds are sampled down with a `+Ns skipped` badge; pass `--timing real` for linear replay time. `render.json` records `assetMisses` (off-route requests aborted during sealed offline rendering) and `unsettled` (frames whose settle check exceeded 2 s, which emit `NOTE` lines and exit `2`). CSS animations and transitions render frozen: finished ones in their end state, looping ones at their start.

Running `frames <case> --at t1,t2,... [--dpr N]` renders deterministic PNGs at the specified millisecond offsets (plus optional `--doc` and `--out`) through the same render page and reports any unsettled frames with `NOTE` lines and exit `2`. Offsets count from the document's first event; an offset before its first DOM snapshot is an error that names the earliest offset that can be rendered. Running `steps <case>` plans action boundaries from a bare case bundle (`meta.json` and `doc-*.jsonl.gz`, without HTML), renders before and after step PNGs through the render page, and writes `steps.json` and `steps.md`. `open <case>` opens the same render page in headed Chromium with a range scrubber and play/pause toggle as a human-only view.

`clean` deletes rendered media artifacts (`media/`, `review/`, `review.mp4`, `review.json`, `render.json`) while keeping captured bundles intact. Pass `--bundles` to delete entire run directories.

## Publishing

`publish --run DIR --pr FULL_URL` validates `result.json` and `review.json`, checks that the git tree is clean and `HEAD` matches the PR head (and that the repository holding `runDir` has not become dirty or moved off-head), uploads `review.mp4` via `gh`, verifies readback, and maintains one marked PR comment. Pass `--allow-incomplete` only when publishing explicitly incomplete evidence.
