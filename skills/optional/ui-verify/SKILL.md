---
name: ui-verify
description: >-
  Use ui-verify for web UI testing, browser regression checks, visual feedback,
  reproducing UI bugs, and recorded PR proof. Prefer it when the project runs
  isolated Playwright Chromium fixtures. Covers automated tests and intentional
  manual rrweb sessions with bounded evidence.
---

# UI verification with recorded evidence

Prefer [packages/ui-verify](../../../packages/ui-verify) for web UI verification after a UI change instead of improvising recording or evidence transport. Use the project's own Playwright tests and domain helpers. Do not apply this tool to unrelated work or replace an explicitly requested tool. If the project cannot meet its requirements, report the blocker and run the project's existing checks without claiming `ui-verify` ran.

## Locate the package and project adapter

Read the project rules, existing Playwright tests, `ui-verify.project.json`, and the case manifest before changing setup. Resolve an existing project-local or `PATH` `ui-verify` executable and run `help`. From a local `astack` checkout, use `bun run packages/ui-verify/src/cli.ts help` (or pass the path to `packages/ui-verify/src/cli.ts` from another repository) and keep that prefix for subsequent commands. If neither exists, report the missing installation. Do not download unversioned scripts or install packages without permission.

Read [the project and command reference](references/usage.md) for configuration, commands, manual sessions, and publication. Reuse a reviewed adapter. When one is absent, run `init --root PATH` to create a draft and fill it from the project's actual commands. Set `"approved": true` only after verifying that its commands and fixture data are safe within existing authorization. Version 0.1 requires Bun 1.3+ (plus Node 22.18+ when the project's Playwright runner runs under Node), project-local `@playwright/test` and Chromium, `ffmpeg` and `ffprobe`, one serial Chromium project, and an owned isolated fixture server with a run-identity header. Shared live tenants are rejected. Do not bypass these checks to make a run pass.

## Run the smallest sufficient proof

Derive cases from the request, diff, and requirements. Give each case an ID, requirement source, independent expected result, and explicit exclusions. Reuse existing grid or editor helpers and stable locators. Start test titles with `[CASE-ID]`. Freeze specs, configuration, and helpers in the manifest, and list TypeScript path aliases or computed imports in `helpers`. Assertion counts do not prove assertion quality. Virtualized, canvas, and unvisited states remain unverified unless exercised and asserted. Add a negative control when needed to prove a regression check catches the bug.

Never put secret values in profiles, manifests, contracts, or evidence. Keep `server.env` and `runEnv` limited to explicit non-secret strings such as `DEV_PAGES=1`, and use disposable fixture credentials. Process logs and rendered pixels can still expose values on screen. Keep login and setup outside capture unless login itself is under test, and pass `evidence.page({ storageState })` for separate roles. Do not collect production credentials to satisfy a fixture run.

Run `doctor --profile`, `freeze`, and `run` with the documented flags. Import `withEvidence` from `@aashishsingla567/ui-verify/playwright`, call `evidence.page()` when the meaningful flow starts, and call `evidence.stop(page)` when finished. That creates a separate recording context instead of attaching to an existing browser session. Preserve waits that prove behavior. Never weaken assertions, erase a failed run, or retry silently to get green evidence. After a fix, freeze the changed inputs again and rerun.

Package failed runs too. `run` exits `0` when all planned cases pass, `1` when execution or accounting fails, and `2` on CLI or configuration errors. A nonzero exit can still produce evidence. Run `package --run DIR` on the printed directory and inspect `result.json`, provenance, and `review.mp4`. Execution outcome, recording completeness, and publication stay separate facts. Packaging deletes temporary clips and reports by default unless you pass `--keep-debug`.

## Read evidence efficiently

Enable optional `replay: { "provider": "rrweb" }` for bounded DOM replay and timelines. Start with `result.json` and `replays --run DIR`, then request the case you need with `--case CASE-ID`. When a step report exists, read `agent-guide.md`, the case's `steps.md`, and the referenced before and after PNGs. Otherwise run `explain-replay` as documented. Inspect raw events last. Step descriptions record mechanical observations rather than causes. PNGs from rrweb are reconstructed views, not native browser screenshots, so missing frames, capture limits, and opaque components stay explicit.

For an intentional manual session, generate the script with `recorder`, export the recording before closing the tab, and run `import-replay` followed by `explain-replay`. Manual observations are not automated assertion proof. Record only approved disposable data and mask sensitive regions with `data-replay-private` or `data-replay-block`.

## Deliver reviewable proof

When PR publication is authorized, run `publish --run DIR --pr FULL_URL`. It uploads the compact MP4 and updates one marked evidence comment. It does not upload the full replay archive, which belongs in a reviewed CI workflow artifact. When no artifact upload exists, report local paths and the missing PR artifact link honestly. Store recordings and screenshots in PR artifacts rather than committing binaries or embedding replay payloads in URLs. GitHub supports uploaded MP4 video inline, not arbitrary iframe replay players.

Match the tested commit to the PR head. Use `--allow-candidate` or `--allow-incomplete` only when explicitly requested and keep those labels intact. Remove only obsolete tool-owned evidence comments and preserve human discussion. Never run PR-built modules in a job with write credentials. Honor existing project permissions for installs, manual instrumentation, CI edits, commits, pushes, and publication. Register any PR you create or update with the host's PR linking tool when available.

Report the tested revision, case counts, execution status, evidence gaps, and working evidence link or local path. Name exclusions and remaining blockers. Do not claim untested fields, roles, or pages were verified.
