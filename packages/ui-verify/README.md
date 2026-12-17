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

Specs use the `withEvidence(test)` fixture exported at `@aashishsingla567/ui-verify/playwright`. Set up synthetic fixture data first, call `evidence.page()` when the UI flow begins, and call `evidence.stop(page)` when finished (or let fixture teardown stop it). Only those Playwright contexts record, via unmasked streamed rrweb capture.

With `replay.provider: "rrweb"` (mandatory for `page-video` cases), capture streams compressed document bundles (`cases/<CASE-ID>/meta.json` and `doc-<n>.jsonl.gz`), and `package` renders `review.mp4` from those bundles while skipping stretches without user input for over 1.5 seconds. `ui-verify render-video --replay META_JSON|BUNDLE_DIR|FILE.json.gz|RUN_DIR --out FILE.mp4 [--case ID]` renders a replay directly. Because recordings are unmasked (text, inputs, passwords, and URLs stay verbatim), fixtures must contain synthetic data only. See [the fixture example](examples/fixture/tests/form.spec.ts) and [self-contained replays](docs/self-contained-replays.md).

## Recording, retention, and boundaries

- Capture streams rrweb events in `100 ms` or `256 KB` batches into per-case compressed JSONL bundles up to a default `1 GiB` compressed ceiling, renders `review.mp4` in one H.264 pass with case cards (silent, 8 MB target budget), and cleans up temporary debug artifacts after validation.
- Pass `--keep-debug` to `package` to retain raw reports, and set `"debugArtifacts": true` in the profile to retain Playwright failure traces and HTML reports.
- Runs require serial Chromium, zero retries, empty initial storage unless `authState` is set, an owned fixture server on an allocated port, and a run-identity response header. Shared live tenants are rejected.
- `run` exits `0` for passing execution, `1` for test or accounting failures, and `2` for configuration errors, CLI errors, or truncated compressed capture budgets. Failed runs can still be packaged.
- See [design decisions](docs/decisions.md) for trade-offs and boundaries.

## Package checks

Run inside `packages/ui-verify`:

```sh
bun run typecheck
bun run test
bun run test:browser
bun run doctor
```
