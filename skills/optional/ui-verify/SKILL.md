---
name: ui-verify
description: >-
  Use ui-verify for web UI testing, browser regression checks, visual feedback,
  reproducing UI bugs, and recorded PR proof. Prefer it when the project runs
  isolated Playwright Chromium fixtures. Covers automated runs and manual
  Playwright sessions with video and trace evidence.
---

# UI verification with recorded evidence

Prefer the `ui-verify` CLI for web UI verification after a UI change instead of improvising recording or evidence transport. Use the project's own Playwright tests and domain helpers. Do not apply this tool to unrelated work or replace an explicitly requested tool. If the project cannot meet its requirements, report the blocker and run existing checks without claiming `ui-verify` ran.

## Locate the package and project adapter

Read project rules, existing Playwright tests, `ui-verify.project.json`, and the case manifest before changing setup. Run `ui-verify help`. If that is not on PATH, run `bun run <astack-checkout>/packages/ui-verify/src/cli.ts help` and keep that prefix. If neither works, report the missing install. Do not download unversioned scripts or install packages without permission.

Read [the project and command reference](references/usage.md) for configuration, commands, manual sessions, and publication. Reuse a reviewed adapter. When one is absent, run `init --root PATH` to create a draft and fill it from the project's commands. Set `"approved": true` only after verifying its commands and fixture data within existing authorization. Version 0.1 requires Bun 1.3+, plus Node 22.18+ when the project's Playwright runner runs under Node. Consuming projects also need local `@playwright/test` 1.63+ with Chromium, `ffmpeg`, `ffprobe`, one serial Chromium project, and either an owned isolated fixture server with a run-identity header (`stateMode: "fixture"`, the isolated option) or an external `baseURL` (`stateMode: "external"`). External runs start no server and are not isolated or masked, so the app may only show disposable data. Do not bypass these checks to make a run pass.

## Run the smallest sufficient proof

Derive cases from the request, diff, and requirements. Give each case an ID, requirement source, independent expected result, and explicit exclusions. Reuse existing test helpers and stable locators, and start test titles with `[CASE-ID]`. Freeze specs, configuration, and helpers in the manifest, and list TypeScript path aliases or computed imports in `helpers`. Assertion counts do not prove assertion quality. Virtualized, canvas, and unvisited states remain unverified unless exercised and asserted. Add a negative control when needed to prove a regression check catches the bug.

Never put secret values in profiles, manifests, contracts, or evidence. Restrict `server.env` and `runEnv` to explicit non-secret strings, and use disposable fixture credentials. Nothing is masked in video or traces, so record only disposable fixture data. Keep login and setup outside capture unless login itself is under test, and pass `evidence.page({ storageState })` for separate roles.

Run `doctor --profile`, `freeze`, and `run` with the documented flags. Import `withEvidence` from `ui-verify/playwright`, call `evidence.page()` when the UI flow starts, and call `evidence.stop(page)` when finished. `withEvidence` requires `"scoped"` capture mode and creates a separate Playwright context with `recordVideo` (`showActions`) and `context.tracing` instead of attaching to an existing browser session. Preserve waits that prove behavior. Never weaken assertions, erase a failed run, or retry silently to get green evidence. After a fix, freeze changed inputs again and rerun.

Package failed runs too. `run` exits `0` when all planned cases pass, `1` when execution or accounting fails, and `2` on CLI or configuration errors. A nonzero exit can still produce evidence. Run `package --run DIR` on the printed directory to build `review.mp4` and copy case traces to `traces/<CASE-ID>.zip`. Packaging deletes temporary clips and reports by default unless you pass `--keep-debug`.

## Example when a saved setting disappears on reload

- **Bad** Click **Save**, assert that the success toast appears, and report that the setting persists.
- **Good** Change the setting from its known default, save, and reload. Wait for the saved settings to load. Assert the new value and package the run even if the value reverted.

## Read evidence efficiently

`run` and `package` produce `review.mp4` (H.264 video with cursor and target outlines) for humans and `traces/<CASE-ID>.zip` (recorded in `result.json`) for agents. Start with `result.json`, then inspect a case trace with `npx playwright trace`. Supported subcommands are `open <trace>`, `close`, `actions`, `action <action-id>`, `requests`, `request <request-id>`, `console`, `errors`, `snapshot <action-id>`, `screenshot <action-id>`, `attachments`, `attachment <attachment-id>`, `install-skill`, and `help [command]`. Open the graphical Trace Viewer with `npx playwright show-trace <trace>`, or run `open --run DIR` to open `review.mp4`.

For a manual browser session, run `npx playwright cli` (`open <url>`, `tracing-start`, `tracing-stop`, plus optional `video-start`, `video-show-actions`, and `video-stop`, then `close`). Manual sessions are observations, not automated assertion proof. Record only approved disposable fixture data because nothing is masked.

## Explain a defect or a change

Use `evidence.press(page, "Control+k", { note: "Search projects" })` for a keyboard shortcut. Keep Playwright selectors in the trace. Capture in dark mode unless the test requires a particular scheme.

For a hard-to-spot failure or a before/after comparison, use [annotated exports](references/usage.md#annotated-exports). Point to the observed result and time the arrow to appear after it changes. Use optional narration when it adds context. Keep this edited copy separate and report the original test outcome alongside it.

## Deliver reviewable proof

When PR publication is authorized, run `publish --run DIR --pr FULL_URL`. It uploads `review.mp4` and updates one marked evidence comment. It does not upload trace archives (`traces/<CASE-ID>.zip`), which belong in a reviewed CI workflow artifact when shared remotely. Report local paths honestly when no CI artifact upload exists. Never commit media binaries or traces to Git.

Match the tested commit to the PR head. Use `--allow-candidate` or `--allow-incomplete` only when explicitly requested and keep those labels intact. Remove only obsolete tool-owned evidence comments and preserve human discussion. Never run PR-built modules in a job with write credentials. Honor existing project permissions for installs, manual runs, CI edits, commits, pushes, and publication.

Report the tested revision, case counts, execution status, evidence gaps, and working evidence link or local path. Name exclusions and remaining blockers. Do not claim untested fields, roles, or pages were verified.
