# Project and manifest reference

Profiles are reviewed adapters rather than an automatic source of product intent. `init` writes `"approved": false`. Fill every field from repository rules and existing commands. Use the target project's own `@playwright/test` dependency because the toolkit has no runtime Playwright dependency of its own.

## Command sequence

Run commands from the target application root. Replace `ui-verify` with `bun run packages/ui-verify/src/cli.ts` inside `astack`, or `bun run /path/to/astack/packages/ui-verify/src/cli.ts` from another repository, when no installed binary is on `PATH`. Profile and manifest filenames below are examples.

```sh
ui-verify help
ui-verify doctor --self
# Only if a profile is absent:
ui-verify init --root /absolute/path/to/app
# Configure the draft profile and write or reuse the case manifest and tests.
ui-verify doctor --profile ./ui-verify.project.json
ui-verify freeze --profile ./ui-verify.project.json \
  --manifest ./manifest.json --out ./.ui-verify/contract.json
ui-verify run --contract ./.ui-verify/contract.json
```

Record the `runDir` printed by `run` even when execution fails, and pass that exact directory to follow-up commands:

```sh
ui-verify package --run /absolute/returned/runDir
ui-verify replays --run /absolute/returned/runDir
ui-verify replays --run /absolute/returned/runDir --case SAVE-ACCOUNT
# When PR publication is already authorized:
ui-verify publish --run /absolute/returned/runDir \
  --pr https://github.com/OWNER/REPO/pull/NUMBER
```

Do not chain `run && package` because a failing run still needs packaging. Gitignore `.ui-verify/` in the target repository before generating evidence. `doctor --self` checks the local Bun or Node runtime, bundled `rrweb` and `rrweb-player` assets, `ffmpeg`, `ffprobe`, and `gh`. `doctor --profile` checks the project's `@playwright/test`, `ffmpeg`, and `ffprobe` availability. Neither command is an auth check or a supply-chain audit.

## Capture policy

Captures are replay-only and unmasked. Native Playwright video capture is removed, so `package` and `render-video` render MP4 video from rrweb replay bundles, and `page-video` cases require `replay: { "provider": "rrweb" }`.

Both automated capture and `recorder.js` record visible DOM text, attributes, typed inputs (including password fields), and URLs verbatim. Privacy markers such as `rr-block`, `rr-mask`, `rr-ignore`, `data-replay-*`, and `ph-no-capture` are ignored, and no masking option exists (`showInputValues`, `sanitize`, and `privateSelector` are removed).

Run only against synthetic fixture data. Keep secrets and customer data out of profiles, manifests, contracts, fixtures, and manual exports.

## Profile

See `examples/fixture/ui-verify.project.json` in `packages/ui-verify` for a working profile. Supported fields:

- `version`: must be `1`.
- `approved`: must be `true` before running.
- `root`: project root relative to the profile file (defaults to `.`).
- `stateMode`: must be `"fixture"`. Shared live tenants are rejected in 0.1.
- `debugArtifacts`: optional boolean. Set `true` to keep Playwright failure traces, failure screenshots, and an HTML report.
- `replay`: `{ "provider": "rrweb", "maxBytes": 1073741824 }`. Required when any case sets `evidence: "page-video"`. Streams compressed `cases/<CASE-ID>/doc-<n>.jsonl.gz` bundles (`maxBytes` accepts 100 KB to 1 GiB compressed per case, defaulting to 1 GiB). Do not set a project or dashboard URL. See [Capture policy](#capture-policy) and `docs/self-contained-replays.md` in `packages/ui-verify`.
- `playwrightConfig`: relative path to the Playwright config file.
- `projects`: single-element array naming one safe Chromium project. Projects with dependencies, teardown, or `maintenance`, `stress`, `auth-capture`, or `leak-profile` in their name are rejected.
- `runCommand`: string array invoking the repository-approved runner and containing `{OVERLAY}`. If the runner is Nx, verify that it forwards arguments before you use it.
- `runEnv`: optional map of explicit non-secret string environment variables for the test runner.
- `server`: `{ "command": ["...", "{PORT}"], "readyPath": "/", "timeoutMs": 60000, "identityHeader": "x-ui-verify-run", "env": { "NODE_ENV": "test" } }`. Launches an owned fixture server. `readyPath` must return HTTP 2xx, `identityHeader` must echo `UI_VERIFY_RUN_ID`, and `env` accepts explicit non-secret strings.
- `viewport`: `{ "width": 1280, "height": 800 }`. Dimensions must be at least `320x240` and even integers for H.264.
- `timeoutMs`: overall run timeout in milliseconds (default `180000`).
- `caseTimeoutMs`: per-case Playwright timeout in milliseconds (default `45000`).
- `artifacts`: relative run directory (default `.ui-verify/runs`). Gitignore it.
- `showReportCommand`: optional string array for `open` in debug mode, accepting `{REPORT}` and `{PORT}`.

Command placeholders: `{ROOT}`, `{OVERLAY}`, `{URL}`, `{PORT}`, `{RUN_DIR}`, and `{RUN_ID}`. Runner processes also receive `UI_VERIFY_CAPTURE_MODULE`, `UI_VERIFY_BASE_URL`, `UI_VERIFY_RUN_ID`, `UI_VERIFY_RUN_DIR`, `UI_VERIFY_REPLAY_CONFIG`, `UI_VERIFY_TESTED_HEAD`, `UI_VERIFY_TESTED_IDENTITY`, `CI=1`, and `FORCE_COLOR=0`.

The generated overlay clears `webServer`, `globalSetup`, and `globalTeardown`, sets `workers: 1`, `retries: 0`, and `fullyParallel: false`, selects only the manifest specs on the allowlisted project, and starts with empty `storageState`. Do not relabel a shared tenant as a fixture.

## Manifest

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

Spec titles must start with `[SAVE-ACCOUNT]`. Case IDs must match `^[A-Z][A-Z0-9_-]{1,63}$` and be unique across up to 40 cases. Each passing case needs at least one recorded runtime `expect` assertion (`minimumAssertions` raises that floor). `minimumVideos` (default `1`) declares expected page recordings, such as `2` for a page plus a popup. Non-UI cases can set `"evidence": "none"` with a non-empty `evidenceReason`.

Use the project-owned Playwright `test` object with `withEvidence`:

```ts
import { test as base, expect } from "@playwright/test";
import { createRequire } from "node:module";

const requireCapture = createRequire(`${process.cwd()}/package.json`);
const { withEvidence } = requireCapture(
  process.env.UI_VERIFY_CAPTURE_MODULE ?? "@aashishsingla567/ui-verify/playwright",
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

This factory works in ESM, TypeScript, and CommonJS on Bun 1.3+ and Node 22.18+. For runs outside the CLI, install `@aashishsingla567/ui-verify` locally and import `@aashishsingla567/ui-verify/playwright`.

The recording context copies storage from the unrecorded `context` or from `evidence.page({ storageState })`. It does not copy live DOM state, JavaScript state, or custom context routes. Register any fixture routing on `page.context()` before navigation. Closed popup pages still retain their recorded evidence, though calling `await popup.evaluate(() => uiVerifyReplay?.stop())` before `popup.close()` preserves final events for rrweb.

Run API logins on the unrecorded `context` (`page.request` on an unrecorded page shares its cookie jar) before calling `evidence.page()` so credentials and login forms stay out of the video and rrweb replay. When a test verifies the login flow itself, run it on `evidence.page()` using disposable fixture credentials. Use gitignored storage files only with `evidence.page({ storageState })`, and never freeze or publish auth files.

`freeze` hashes the profile, manifest, `playwrightConfig`, manifest specs, declared `helpers`, and literal relative imports inside JS and TS files. Declare TypeScript path aliases and computed imports in `helpers`. `run` retains read-only snapshots during execution and fails verification if inputs or the git worktree change mid-run.

## Evidence, replays, and cleanup

Failing runs can still be packaged. By default, `package` renders `review.mp4` from each case's rrweb bundle at 10 fps (sampling idle gaps over 1.5 s down to about 500 ms) in one H.264 pass with case title cards. `review.json` maps every card and rendered segment. After validation, `package` deletes temporary frozen copies, attachments, and reports, keeping `review.mp4`, `review.json`, `result.json`, `cases/`, and `replays/`. Pass `--keep-debug` to retain temporary inputs. No audio is captured.

`open --run DIR` opens `review.mp4` for compact runs or runs `showReportCommand` for debug runs. `clean --profile FILE --keep 1` removes older finalized compact bundles without touching debug runs or runs with `.packaging.lock`.

`replays --run DIR` prints the case index. Add `--case CASE-ID` to print that case's bounded `.txt` timeline. Streamed bundle files live under `cases/<CASE-ID>/` (`meta.json` and `doc-<n>.jsonl.gz`), and timelines live under `replays/`. Run `explain-replay --events cases/CASE-ID/meta.json|replays/CASE-ID.json.gz --player FILE.html --out DIR` from a project with `@playwright/test` and Chromium installed to generate deterministic before and after PNGs, `steps.md`, `steps.json`, and an offline `index.html`. If a case exceeds its compressed capture budget during `run`, its `meta.json` records `status: "truncated"` with `atMs`, and `run` exits `2`.

`player --out DIR` writes a static rrweb-player site with local file loading and no embedded session data. `recorder --out DIR --commit SHA` writes `recorder.js` for an intentional manual debug session:

```sh
ui-verify recorder --out ./public/debug --commit YOUR_BUILD_SHA
```

Load `recorder.js` only during an approved debug session on each instrumented page and call `uiVerifyReplay.download()` before closing the tab. Same-origin navigation persists through `sessionStorage`. Convert the export into an offline bundle and step report:

```sh
ui-verify import-replay --file ./manual-replay.json --out ./manual-report
ui-verify explain-replay --events ./manual-report/replay.json.gz \
  --player ./manual-report/replay.html --out ./manual-steps
```

The steps output directory must be empty. `recorder.js` makes no network requests. Follow the [capture policy](#capture-policy) and review any export before sharing.

`render-video --replay META_JSON|BUNDLE_DIR|FILE.json.gz|RUN_DIR --out FILE.mp4 [--case CASE-ID] [--max-bytes 8000000]` renders a bundle, `.json.gz` replay, or run directory directly to an H.264 MP4.

If a run is killed abnormally, inspect `run.lock`, `job.json`, and `process-state.json` before deleting a lock file. Never kill a PID solely because a stale file names it.

## Publishing

Full PR URL, GitHub CLI authentication with push access, and explicit authorization are required. `publish` uploads only `review.mp4`, case counts, and provenance. Packaging defaults to an 8 MB budget, and publishing defaults to a 10 MB upload limit.

Tested HEAD normally must match the PR head with a clean working tree. `--allow-candidate` adds a local-candidate label when dirty or off-head, and `--allow-incomplete` permits publishing incomplete evidence with an explicit label.

`publish` maintains one marked evidence comment by exact comment ID, uses a temporary staging comment for attachment upload, verifies readback, and deletes stale staging comments. Local publish locks serialize runs only on the same machine.
