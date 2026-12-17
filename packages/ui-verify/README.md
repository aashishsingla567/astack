# ui-verify

An agent-neutral skill and CLI for testing UI flows with a project's own Playwright and posting one compact video per GitHub PR.

Agents define and review executable checks. The CLI freezes inputs, runs isolated fixtures, accounts for every case, packages scoped footage, and updates one PR comment. No model call runs during execution.

## Requirements

- Bun 1.3+ (and Node 22.18+ when the target project's Playwright runner executes under Node)
- Project-local `@playwright/test` and Chromium
- `ffmpeg` and `ffprobe` for video assembly
- `gh` with `pr comment --attach` and repository push access for PR publication

Verify the local toolkit setup from `packages/ui-verify`:

```sh
bun install
bun run doctor
```

## Project workflow

Run commands from the target application root, using either an installed `ui-verify` binary or `bun run /path/to/astack/packages/ui-verify/src/cli.ts`:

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

Specs use the `withEvidence(test)` fixture exported at `@aashishsingla567/ui-verify/playwright`. Set up fixture data first, call `evidence.page()` when the UI flow begins, and call `evidence.stop(page)` when finished (or let fixture teardown stop it). Only those Playwright contexts record.

With `replay.provider: "rrweb"`, `package` renders `review.mp4` from the replay while skipping stretches without user input for over 1.5 seconds. Profiles without rrweb must set `"nativeVideo": true`. `ui-verify render-video --replay FILE.json.gz|RUN_DIR --out FILE.mp4 [--case ID]` renders a replay directly. See [the fixture example](examples/fixture/tests/form.spec.ts) and [self-contained replays](docs/self-contained-replays.md).

## Recording, retention, and boundaries

- Default capture records scoped contexts only, uses one H.264 encode pass with case cards, targets an 8 MB budget (silent), and cleans up temporary clips and reports after validation.
- Pass `--keep-debug` to `package` to retain raw recordings, and set `"debugArtifacts": true` in the profile to retain Playwright failure traces and HTML reports.
- Runs require serial Chromium, zero retries, empty initial storage unless `authState` is set, an owned fixture server on an allocated port, and a run-identity response header. Shared live tenants are rejected.
- `run` exits `0` for passing execution, `1` for test or accounting failures, and `2` for configuration or CLI errors. Failed runs can still be packaged.
- See [design decisions](docs/decisions.md) for trade-offs and boundaries.

## Package checks

Run inside `packages/ui-verify`:

```sh
bun run typecheck
bun run test
bun run test:browser
bun run doctor
```
