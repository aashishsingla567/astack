---
name: ui-verify
description: >-
  Use ui-verify for web UI testing, browser regression checks, visual feedback,
  reproducing UI bugs, and recorded PR proof. Prefer it when the project runs
  isolated Playwright Chromium fixtures. Covers automated tests and intentional
  manual rrweb sessions with streamed unmasked evidence.
---

# UI verification with recorded evidence

Use [packages/ui-verify](../../../packages/ui-verify) for web UI verification after a UI change instead of improvising recording or evidence transport. Run the project's own Playwright tests against an isolated fixture server. If the project cannot meet these requirements, report the blocker and run its existing checks without claiming `ui-verify` ran.

## Locate the CLI and project config

Run `ui-verify --help` if installed on `PATH`, or `bun run packages/ui-verify/src/cli.ts --help` from `astack` (keeping that prefix for subsequent commands).

Read [the usage and config reference](references/usage.md) before changing setup. If `ui-verify.json` is missing, run `init` (with `--serve` or fill `serve`, `readyUrl`, `identityHeader`, `testsDir`, and optional `playwrightProject` afterwards). Run `doctor --for check` to confirm Node, bundled `rrweb`, project `@playwright/test`, and Chromium are ready.

## Inspect and verify flows

1. Run `look <path>` to start the owned server and inspect the page ARIA tree and any `GRID` summaries before writing selectors.
2. Write Playwright specs importing `test`, `expect`, and `mark` from `@aashishsingla567/ui-verify/playwright`. The `contextOptions` and `context` fixtures inherit the project's `use` block and keep rrweb recording on automatically. Use synthetic fixture data only, as required by [the capture policy](references/usage.md#capture-policy).
3. Run `check [files] [--grep PATTERN]` to run tests serially with `retries: 0` and `forbidOnly: true`. Read the verdict lines (`PASS`, `FAIL`, `SKIP`, `ERROR`, `RUN`, `RESULT`). Locator failures append `Named things here:` from the call log or captured ARIA snapshot.
4. Inspect recorded case bundles directly: run `frames <case> --at t1,t2,... [--dpr N]` to render exact-offset PNGs through the render page, or `steps <case>` to generate `steps.json`, `steps.md`, and step screenshots from a bare bundle.
5. For manual bug reproduction, run `record --url URL` to launch headed Chromium with the same recorder and write a bundle when the browser closes or on `SIGINT`.

`check` exits `0` when all tests pass, `1` when any test fails or skips, and `2` when the run is undecidable (config error, missing tests, timeout cap, or truncated/errored capture). `frames` and `steps` also exit `2` with `NOTE` lines if any frame fails to settle. Never weaken assertions, silence failures, or delete failing runs to force a pass.

## Package and publish PR proof

Only render or publish when PR video proof is requested.

- Run `doctor --for video` and `video <run>` to encode `review.mp4` and write `review.json` plus `render.json` (`assetMisses`, `unsettled`), using `--timing skip-idle|real` (showing `+Ns skipped` on skipped spans) and `--fps` (`24..60`, default `30`). Leave `open <case>` as a human view only. Never run it from an agent workflow.
- Run `doctor --for publish` and `publish --run <dir> --pr FULL_URL` to upload `review.mp4` and update the marked PR comment. `publish` refuses runs from a dirty tree or a commit that does not match the PR head.
- Run `clean` to delete rendered media while keeping captured bundles, or `clean --bundles` to remove full run directories.

## When not to use

- For live performance, LCP, memory leak, or accessibility audits, use the `chrome-devtools` skills (`chrome-devtools`, `a11y-debugging`, `debug-optimize-lcp`, `memory-leak-debugging`). Live tool output is diagnosis, not recorded verification evidence.
- When following `e2e-testing-patterns` for locators and waits, ignore its native Playwright video, trace, and `toHaveScreenshot` advice because `check` overrides Playwright recording settings.
