# Project and command reference

Profiles are reviewed adapters rather than an automatic source of product intent. `init` writes `"approved": false`. Fill every field from repository rules and existing commands. Use the target project's own `@playwright/test` dependency (version 1.63 or newer) because the toolkit invokes the project's Playwright runner and relies on the object form of `tracing.start` `snapshots` (`{ dom, aria, screen }`) and `recordVideo.showActions`.

## Command sequence

Run commands from the target application root. When no installed binary is on `PATH`, replace `ui-verify` with `bun run <astack-checkout>/packages/ui-verify/src/cli.ts`. Profile and manifest filenames below are examples.

```sh
ui-verify help
ui-verify doctor --self
# Only if a profile is absent (add --url URL to draft an external-app profile):
ui-verify init --root /path/to/app
# Configure the draft profile and write or reuse the case manifest and tests.
ui-verify doctor --profile ./ui-verify.project.json
ui-verify freeze --profile ./ui-verify.project.json \
  --manifest ./manifest.json --out ./.ui-verify/contract.json
ui-verify run --contract ./.ui-verify/contract.json
```

Record the `runDir` printed by `run` even when execution fails, and pass that directory to follow-up commands:

```sh
ui-verify package --run /path/to/runDir
ui-verify open --run /path/to/runDir
# When PR publication is already authorized:
ui-verify publish --run /path/to/runDir \
  --pr https://github.com/OWNER/REPO/pull/NUMBER
```

Do not chain `run && package` because a failing run still needs packaging. Gitignore `.ui-verify/` in the target repository before generating evidence. `doctor --self` checks local `bun` and `node` runtime availability, `ffmpeg`, `ffprobe`, and `gh`. `doctor --profile` checks the project's `@playwright/test`, `ffmpeg`, and `ffprobe` availability. Neither command is an auth check or a supply-chain audit.

## Profile

See `examples/fixture/ui-verify.project.json` in `packages/ui-verify` for a working profile. Supported fields:

- `version`: must be `1`.
- `approved`: must be `true` before running.
- `root`: project root relative to the profile file (defaults to `.`).
- `stateMode`: `"fixture"` (with `server`, the isolated option) or `"external"` (with `baseURL`). Any other value, or a mismatch with the target field, exits `2`.
- `captureMode`: `"scoped"` (default) or `"full-page"`. Scoped mode turns project-level video and trace `"off"`, so only `evidence.page()` contexts record video and traces. Full-page mode enables project-level Playwright `video` (with `show.actions`) and `trace` (`mode: "on"`, `screenshots: true`, `snapshots: { dom: true, aria: true, screen: true }`, `sources: false`), and rejects `withEvidence`.
- `debugArtifacts`: optional boolean. Set `true` to retain Playwright failure screenshots and an HTML report.
- `playwrightConfig`: relative path to the Playwright config file.
- `projects`: single-element array naming one safe Chromium project. Projects with dependencies, teardown, or `maintenance`, `stress`, `auth-capture`, or `leak-profile` in their name are rejected.
- `runCommand`: string array invoking the repository-approved runner and containing `{OVERLAY}`. If the runner is Nx, verify that it forwards arguments before you use it.
- `runEnv`: optional map of explicit non-secret string environment variables for the test runner.
- `env`: optional `{ "server": [], "serverSecrets": [], "runner": [], "runnerSecrets": [] }` object naming host environment variables passed only to the server or runner child process without storing values in receipts.
- `authState`: optional path to one owner-only storage state JSON file under `.ui-verify/auth/`.
- `server`: `{ "command": ["...", "{PORT}"], "readyPath": "/", "timeoutMs": 60000, "identityHeader": "x-ui-verify-run", "env": { "NODE_ENV": "test" } }`. Launches an owned fixture server, in `fixture` mode only. `readyPath` defaults to `/` and must return HTTP 2xx. `identityHeader` is required and must echo `UI_VERIFY_RUN_ID`. `env` accepts explicit non-secret strings.
- `baseURL`: an `http` or `https` URL for `external` mode, without credentials. Exactly one of `server` and `baseURL` must be set. No server starts. Before the run creates any state, the URL must answer a GET with a status below 500 within `timeoutMs`, or the run fails with a message that names the URL. External runs record whatever the app shows, so use disposable data only.
- `viewport`: `{ "width": 1280, "height": 800 }`. Dimensions must be at least `320x240` and even integers for H.264.
- `timeoutMs`: overall run timeout in milliseconds (default `180000`).
- `caseTimeoutMs`: per-case Playwright timeout in milliseconds (default `45000`).
- `artifacts`: relative run directory (default `.ui-verify/runs`). Gitignore it.

Command placeholders are `{ROOT}`, `{OVERLAY}`, `{URL}`, `{PORT}`, `{RUN_DIR}`, and `{RUN_ID}`. In `external` mode `{URL}` is the `baseURL` and `{PORT}` is its port. Runner processes also receive `UI_VERIFY_CAPTURE_MODULE`, `UI_VERIFY_BASE_URL`, `UI_VERIFY_RUN_ID`, `UI_VERIFY_RUN_DIR`, `CI=1`, and `FORCE_COLOR=0`.

The generated overlay clears `webServer`, `globalSetup`, and `globalTeardown`, sets `workers: 1`, `retries: 0`, `repeatEach: 1`, `forbidOnly: true`, `maxFailures: 0`, and `fullyParallel: false`, selects only the manifest specs on the allowlisted project, and starts with empty `storageState` unless `authState` is set. Do not run `external` mode against data you cannot discard.

## Manifest and instrumentation

```json
{
  "version": 1,
  "cases": [
    {
      "id": "SAVE-ACCOUNT",
      "file": "e2e/save.spec.ts",
      "requirement": "Ticket: entered amount persists unchanged",
      "expected": "Saving 42 posts 42 and reload shows 42",
      "evidence": "page-video"
    }
  ],
  "helpers": ["e2e/fixtures/editor.ts"],
  "exclusions": ["Real customer backend"]
}
```

Spec titles must start with `[SAVE-ACCOUNT]`. Case IDs must match `^[A-Z][A-Z0-9_-]{1,63}$` and be unique across 1 to 40 cases. Each passing case needs at least one recorded runtime `expect` assertion (`minimumAssertions` raises that floor), and swallowed assertion errors mark the case `unverified`. `minimumVideos` (default `1`) declares expected page recordings, such as `2` for a page plus a popup. Every `page-video` case requires at least one recorded video and one trace attachment. Non-UI cases can set `"evidence": "none"` with a non-empty `evidenceReason`.

Use the project-owned Playwright `test` object with `withEvidence`:

```ts
import { test as base, expect } from "@playwright/test";
import { createRequire } from "node:module";

const requireCapture = createRequire(`${process.cwd()}/package.json`);
const { withEvidence } = requireCapture(
  process.env.UI_VERIFY_CAPTURE_MODULE ?? "ui-verify/playwright",
);
const test = withEvidence(base);

test("[SAVE-ACCOUNT] save", async ({ evidence }) => {
  // Seed or reset fixtures before creating a recording context.
  const page = await evidence.page();
  await page.goto("/");
  // Interact and assert independent expected behavior.
  await expect(page.getByRole("heading")).toBeVisible();
  await evidence.stop(page);
});
```

This factory works in ESM, TypeScript, and CommonJS on Bun 1.3+ and Node 22.18+. For runs outside the CLI, install `ui-verify` locally and import `ui-verify/playwright`.

Each `evidence.page()` call creates an isolated context with `recordVideo` (`showActions`) and starts `context.tracing` (`screenshots: true`, `snapshots: { dom: true, aria: true, screen: true }`, `sources: false`). It copies storage from the unrecorded `context` or from `evidence.page({ storageState })`. It does not copy live DOM state, JavaScript state, or custom context routes. Register any fixture routing on `page.context()` before navigation. Closed popup pages inside the recording context retain their recorded videos, and `evidence.stop(page)` (or fixture teardown) saves both videos and the context trace zip.

Run API logins on the unrecorded `context` (`page.request` on an unrecorded page shares its cookie jar) before calling `evidence.page()` so credentials and login forms stay out of the video and trace. When a test verifies the login flow itself, run it on `evidence.page()` using disposable fixture credentials. Nothing is masked in video or traces, so record only disposable fixture data. Use gitignored owner-only files under `.ui-verify/auth/` with `authState` or `evidence.page({ storageState })`, and never freeze or publish auth files.

`freeze` hashes the profile, manifest, `playwrightConfig`, manifest specs, declared `helpers`, and literal relative imports inside JS and TS files. Declare TypeScript path aliases and computed imports in `helpers`. `run` retains read-only snapshots during execution and fails verification if inputs or the git worktree change mid-run.

## Packaging, traces, and cleanup

Failing runs can still be packaged. `package --run DIR [--max-bytes 8000000] [--keep-debug]` joins case clips with 0.6-second case title cards in one silent H.264 (`libx264`, `yuv420p`) encode pass into `review.mp4`. It writes `review.json` mapping every card and source clip without idle scanning or content trimming. It also copies each case's trace archive to `traces/<CASE-ID>.zip` (adding `-2`, `-3`, and so on when a case has multiple traces) and records those paths in `result.json`. After validation, compact packaging removes `artifacts`, `html`, `frozen-inputs`, `attempts.json`, `playwright.json`, `process.log`, `job.json`, `process-state.json`, and `review`, keeping `review.mp4`, `review.json`, `result.json`, and `traces/`. Pass `--keep-debug` to keep temporary inputs.

Agents inspect `result.json` first and then read a case trace from the terminal with `npx playwright trace` (verified against Playwright 1.65.2):

```sh
npx playwright trace open /path/to/runDir/traces/SAVE-ACCOUNT.zip
npx playwright trace actions
npx playwright trace action 1
npx playwright trace snapshot 1 --phase after
npx playwright trace requests --failed
npx playwright trace console --errors-only
npx playwright trace errors
npx playwright trace close
```

Verified `npx playwright trace` subcommands in 1.65.2:

- `open <trace>`: extract a trace file for inspection and print metadata.
- `close`: remove extracted trace data.
- `actions [--grep <pattern>] [--errors-only]`: list actions with action IDs and timing.
- `action <action-id>`: show parameters, logs, source location, and snapshot phases for one action.
- `requests [--grep <pattern>] [--method <method>] [--status <code>] [--failed]`: list network requests.
- `request <request-id>`: show headers, body, and security details for one network request.
- `console [--grep <pattern>] [--errors-only] [--warnings] [--browser] [--stdio]`: show console messages and stdio output.
- `errors`: show errors with stack traces.
- `snapshot <action-id> [--phase <before|action|after>] [--serve]`: print the accessibility snapshot, or append `-- <playwright-cli command>` to evaluate expressions or capture a screenshot against the DOM snapshot.
- `screenshot <action-id> [-o <path>]`: save the screencast screenshot for an action.
- `attachments`: list trace attachments.
- `attachment <attachment-id> [-o <path>]`: extract an attachment by number.
- `install-skill`: install `SKILL.md` for LLM integration.
- `help [command]`: display command help.

For graphical trace inspection, run `npx playwright show-trace <trace>` (supports `-b, --browser <browserType>`, `-h, --host <host>`, `-p, --port <port>`, and `--stdin`). `open --run DIR` opens `review.mp4`.

`clean --profile FILE --keep 1` removes older finalized compact bundles without touching debug runs or runs with `.packaging.lock`. If a run is killed abnormally, inspect `run.lock`, `job.json`, and `process-state.json` before deleting a lock file. Never kill a PID solely because a stale file names it.

## Annotated exports

Start with one or two packaged runs. Put `script.json` in a fresh directory outside the bundles. For one run, use the case ID as the step, for example `FORM-SAVE`. With `--before`, prefix each case ID with `before/` or `after/`.

```json
{
  "title": "Saving the correct amount",
  "cues": [
    { "id": "before", "step": "before/FORM-SAVE", "say": "The form saved forty instead of forty two.",
      "label": "Before · Saved 40", "point": { "x": 0.48, "y": 0.52 }, "showAfterMs": 1300 },
    { "id": "after", "step": "after/FORM-SAVE", "say": "The saved amount now matches the input.",
      "label": "After · Saved 42", "point": { "x": 0.48, "y": 0.52 }, "showAfterMs": 1300 }
  ]
}
```

```sh
ui-verify annotate --run NEW_RUN --before OLD_RUN --dir WORK
video-core verify --dir WORK --level full
```

Use `bun run <astack-checkout>/packages/video-core/src/main.ts` if `video-core` is outside PATH. The editor checks the packaged video hashes, skips case cards, and uses the recorded case ranges even after compact cleanup. A case with multiple pages includes all of them. Check the original results and inspect the edited MP4 in `WORK/out/` before sharing.

Use `point` for an arrow or `highlight` with `x`, `y`, `width`, and `height` for a box. Measure coordinates in the output frame from 0 to 1. Set `WORK/theme.json` to `{"canvas":{"width":1280,"height":800,"fps":30}}` for the example fixture. Set `keys` to `["Ctrl","K"]` to illustrate a shortcut already present in the clip. The label becomes the shortcut note. Skip this if `evidence.press` already rendered the keys.

The default export is silent. For local speech, explicitly pass `--voice-config FILE` with a trusted configuration such as `{"kind":"command","argv":["espeak-ng","-w","{out}","{text}"]}`. For recorded voices, use `{"kind":"files","dir":"voices"}` with one audio file per cue ID. The original video and trace files stay unchanged. `publish` always uses the packaged evidence.

## Manual sessions

Playwright 1.65.2 has no `codegen --save-trace` flag. Use `npx playwright cli` for manual exploratory sessions:

```sh
npx playwright cli open http://127.0.0.1:3000 --headed
npx playwright cli tracing-start
# Optional video recording with action callouts:
npx playwright cli video-start ./manual-session.webm --cursor
npx playwright cli video-show-actions --title-style="display:none" --highlight-style="outline:3px solid #99c1ff"
# Interact with the page, then stop capture:
npx playwright cli video-stop
npx playwright cli tracing-stop
npx playwright cli close
```

Verified `npx playwright cli` options for manual tracing and video in 1.65.2:

- `open [url]`: supports `--browser`, `--config`, `--device`, `--headed`, `--idle-timeout`, `--mobile`, `--persistent`, and `--profile`.
- `tracing-start` and `tracing-stop`: write trace and network logs under `.playwright-cli/traces/` and print file paths that work with `npx playwright trace open <trace-file>` and `npx playwright show-trace <trace-file>`.
- `video-start [filename]`: supports `--size`, `--fps`, and `--cursor`.
- `video-show-actions`: supports `--duration`, `--position`, `--cursor`, `--point-style`, `--highlight-style`, and `--title-style`.
- `video-hide-actions`: stop annotating actions.
- `video-chapter <title>`: adds a chapter marker with `--description` and `--duration`.
- `video-stop` and `close`: write the video file and close the browser session.

Manual sessions are observations, not automated assertion proof. Nothing is masked in manual traces or videos, so record only approved disposable fixture data and review captures before sharing.

## Publishing

Full PR URL, GitHub CLI authentication with push access, and explicit authorization are required. `publish` uploads only `review.mp4`, case counts, and provenance. Trace archives (`traces/`) stay local or belong in a reviewed CI artifact. Packaging defaults to an 8 MB budget, and publishing defaults to a 10 MB upload limit.

Tested HEAD normally must match the PR head with a clean working tree. `--allow-candidate` adds a local-candidate label when dirty or off-head, and `--allow-incomplete` permits publishing incomplete evidence with an explicit label.

External runs add `External app at <url>: not isolated, nothing masked` to `result.json` (`isolation`), `review.json`, and the PR evidence comment. `publish` maintains one marked evidence comment by exact comment ID, uses a temporary staging comment for attachment upload, verifies readback, and deletes stale staging comments. Local publish locks serialize runs only on the same machine.
