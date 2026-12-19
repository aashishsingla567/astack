# ui-verify

An agent-neutral skill and CLI for testing UI flows with a project's own Playwright and posting one compact video per GitHub PR.

Agents define and review executable checks. The CLI freezes inputs, runs isolated fixtures, accounts for every case, packages `review.mp4` and `traces/<CASE-ID>.zip`, and updates one PR comment. No model call runs during execution.

## Requirements

- Bun 1.3+ (and Node 22.18+ when the target project's Playwright runner executes under Node)
- Project-local `@playwright/test` 1.63+ and Chromium
- `ffmpeg` and `ffprobe` for video assembly
- `gh` with `pr comment --attach` and repository push access for PR publication

Verify the local toolkit setup from `packages/ui-verify`:

```sh
bun install
bun run doctor
```

## Project workflow

Run commands from the target application root, using either an installed `ui-verify` binary or `bun run <astack-checkout>/packages/ui-verify/src/cli.ts`:

```sh
ui-verify init --root /path/to/app
# Review repo rules, configure the fixture runner and server, and write checks.
ui-verify doctor --profile /path/to/app/ui-verify.project.json
ui-verify freeze --profile /path/to/app/ui-verify.project.json \
  --manifest /path/to/app/manifest.json --out /path/to/app/.ui-verify/contract.json
ui-verify run --contract /path/to/app/.ui-verify/contract.json
ui-verify package --run /path/printed/by/run
ui-verify open --run /path/printed/by/run
# When PR publication is authorized:
ui-verify publish --run /path/printed/by/run \
  --pr https://github.com/OWNER/REPO/pull/NUMBER
```

Specs use the `withEvidence(test)` fixture exported at `ui-verify/playwright`. Set up fixture data first, call `evidence.page()` when the UI flow begins, and call `evidence.stop(page)` when finished (or let fixture teardown stop it). Only those Playwright contexts record when `captureMode` is `"scoped"`.

Each `page-video` case records a Playwright context video (`recordVideo` with `showActions`) and a trace zip (`context.tracing` with screenshots plus DOM, ARIA, and screen snapshots). `package` joins case clips with 0.6-second case title cards into one silent H.264 `review.mp4` for humans and writes `traces/<CASE-ID>.zip` (recorded in `result.json`) for agents. Agents read traces with `npx playwright trace` (`open`, `close`, `actions`, `action`, `requests`, `request`, `console`, `errors`, `snapshot`, `screenshot`, `attachments`, `attachment`, `install-skill`, `help`), and humans can open them with `npx playwright show-trace`. For manual exploratory sessions, use `npx playwright cli` (`open <url>`, `tracing-start`, `tracing-stop`, plus `video-start`, `video-show-actions`, and `video-stop`). Manual sessions are observations, not assertion proof. See [the fixture example](examples/fixture/tests/form.spec.ts).

## Recording, retention, and boundaries

- Default capture records scoped contexts only, uses one H.264 encode pass with case title cards, targets an 8 MB budget (silent), and removes temporary clips and reports after validation while keeping `review.mp4`, `review.json`, `result.json`, and `traces/`.
- Nothing is masked in video or traces, so record only disposable fixture data.
- Pass `--keep-debug` to `package` to retain raw recordings and reports, and set `"debugArtifacts": true` in the profile to retain Playwright failure screenshots and HTML reports.
- Fixture runs (`stateMode: "fixture"`, `server`) need serial Chromium, zero retries, empty initial storage unless `authState` is set, an owned fixture server on an allocated port, and a run-identity response header (`server.identityHeader`).
- External runs (`stateMode: "external"`, `baseURL`) start no server and record the app as it is. Each result and PR comment says `External app at <url>: not isolated, nothing masked`, so use disposable data only.
- `run` exits `0` for passing execution, `1` for test or accounting failures, and `2` for configuration or CLI errors. Failed runs can still be packaged.
- `open --run DIR` opens `review.mp4`. Inspect case traces with `npx playwright trace` or `npx playwright show-trace`.
- See [design decisions](docs/decisions.md) for trade-offs and boundaries.

## Walkthrough videos

`ui-verify walkthrough record --url URL --scenario FILE --dir DIR [--headed]` records a scenario against any running app, with this package's own Playwright and Chromium, and writes `capture.webm` and `markers.json` into DIR. A scenario is a module whose default export is `async ({ page, walk, expect }) => {...}`. `import type { Scenario } from "ui-verify/walkthrough"` is optional and erased at runtime. `ui-verify walkthrough build --dir DIR [--voice-config FILE]` assembles a narrated MP4 with captions, chapters and loudness-normalised audio. The voice config is `silent`, `command` (an argv such as `espeak-ng -w {out} {text}`) or `files`. It is read from `FILE`, else `DIR/voice.json`, else silent. `ui-verify walkthrough verify --dir DIR --level quick|full` checks the output. Recording never uses the project's Playwright. `walkthrough record` needs Node 20+ on PATH, because Playwright's test runner does not run under Bun. If `ui-verify doctor --self` lists a missing item under `record.missing`, fix it; for Chromium, run `bunx playwright install chromium` in the package folder. The `product-video` skill covers the workflow.

## Package checks

Run inside `packages/ui-verify` (install Chromium once with `bunx playwright install --with-deps chromium` before `test:browser`):

```sh
bun run typecheck
bun run test
bun run test:browser
bun run doctor
```
