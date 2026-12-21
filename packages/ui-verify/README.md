# ui-verify

An agent-neutral skill and CLI for testing UI flows with a project's own Playwright and posting one compact video per GitHub PR.

Agents define and review executable checks. The CLI freezes inputs, runs isolated fixtures, accounts for every case, packages `review.mp4` and `traces/<CASE-ID>.zip`, and updates one PR comment. No model call runs during execution.

## Requirements

- The Bun version in the repository's `.bun-version` and Node 22.18+ when the target project's Playwright runner runs under Node
- Project-local `@playwright/test` 1.63+ and Chromium
- `ffmpeg` and `ffprobe` for video assembly
- `gh` with `pr comment --attach` and repository push access for PR publication

From `packages/ui-verify`, install the adjacent video package first so its renderer can resolve Chromium and `automation-core`.

```sh
(cd ../video-core && bun install --frozen-lockfile && bunx playwright install chromium)
bun install --frozen-lockfile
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

## Explain a change

Recordings prefer dark mode and respect explicit Playwright project settings. The shared renderer shows a cursor and outline. Use `await evidence.press(page, "Control+k", { note: "Search projects" })` for a shortcut with keycaps. Raw locator text stays in the trace.

After packaging, put `script.json` in a separate working directory. Run `ui-verify annotate --run DIR --dir WORK` for one run or add `--before OLD_DIR` for a comparison. Speech requires an explicit trusted `--voice-config FILE`. The [worked example](../../skills/optional/ui-verify/references/usage.md#annotated-exports) shows arrows, timing, and verification. The export goes to `WORK/out/`. Publication still uses the original `review.mp4`.

## Recording, retention, and boundaries

- Default capture records scoped contexts only, uses one H.264 encode pass with case title cards, targets an 8 MB budget (silent), and removes temporary clips and reports after validation while keeping `review.mp4`, `review.json`, `result.json`, and `traces/`.
- Nothing is masked in video or traces, so record only disposable fixture data.
- Pass `--keep-debug` to `package` to retain raw recordings and reports, and set `"debugArtifacts": true` in the profile to retain Playwright failure screenshots and HTML reports.
- Fixture runs (`stateMode: "fixture"`, `server`) need serial Chromium, zero retries, empty initial storage unless `authState` is set, an owned fixture server on an allocated port, and a run-identity response header (`server.identityHeader`).
- External runs (`stateMode: "external"`, `baseURL`) start no server and record the app as it is. Each result and PR comment says `External app at <url>: not isolated, nothing masked`, so use disposable data only.
- `run` exits `0` for passing execution, `1` for test or accounting failures, and `2` for configuration or CLI errors. Failed runs can still be packaged.
- `open --run DIR` opens `review.mp4`. Inspect case traces with `npx playwright trace` or `npx playwright show-trace`.
- See [design decisions](docs/decisions.md) for trade-offs and boundaries.

## Package checks

Run inside `packages/ui-verify` (install Chromium once with `bunx playwright install --with-deps chromium` before running tests):

```sh
bun run typecheck
bun run test
bun run test:browser
bun run doctor
```
