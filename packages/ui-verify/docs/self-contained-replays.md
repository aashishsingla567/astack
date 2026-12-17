# Self-contained replays for LLM debugging

Use **rrweb 2.2.0 (MIT)** directly. The toolkit records and exports files; no PostHog account, dashboard, MCP server, replay backend or model service is required. Open a replay locally or put the files on your own static hosting.

## What is retained

With `replay:{"provider":"rrweb"}` in an approved scoped-capture profile, each case gets:

- `replays/CASE-ID.html`: a standalone rrweb player with recording and dependency assets embedded. It supports document selection, play, pause and seeking; it works without a server or CDN in modern Chromium.
- `replays/CASE-ID.json.gz`: compressed, timestamped rrweb snapshots, mutations and semantic checkpoints. Use this for detailed inspection or re-export.
- `replays/CASE-ID.txt`: bounded evidence for an LLM: requirement, expected value, outcome, page/document identity, actions and labelled targets, sampled visible text, uncaught errors and available HTTP error statuses. Typed values are masked unless the profile sets `replay.showInputValues`.

These survive `package` compact cleanup alongside the existing MP4 and provenance. `result.json` indexes the files and reports replay status separately from assertions and video coverage.

```sh
ui-verify replays --run /path/to/run
ui-verify replays --run /path/to/run --case SAVE-ACCOUNT
```

The first command gives a small index. The second prints that case's readable evidence; it never dumps the whole DOM/event stream by default. The text output is capped at approximately 32KB per case and state samples at 2,000 characters. A limit is marked explicitly. This is observed evidence, not an AI-generated explanation or a proof of code-level cause. Read the failed case first, compare observed and expected behavior, inspect the tested repository revision, propose a fix, then rerun its assertion.

## Before/after evidence for LLMs

The PR artifact processor opens the packaged player with the project's Playwright Chromium and all network requests blocked. It seeks rrweb to either side of recorded navigation, click, input, submit and error markers, saves PNGs, and produces deterministic descriptions from the marker and recorded page-text checkpoints. No model service processes or uploads the recording. For example: `Clicked "Save account". Recorded page text added "Saved amount 40".` Expected behavior and test outcome remain separate context; they do not supply the observed description.

Start at `agent-guide.md` in the downloaded artifact. Each session has a steps directory containing:

- `steps.md`: natural-language observations with relative links to before/after images.
- `steps.json`: the same steps with source event/document IDs, absolute timestamps, separate checkpoint timestamps, screenshot hashes, rendered text samples and explicit gaps.
- `screenshots/*.png`: reconstructed viewport images.
- `index.html`: an offline side-by-side image report, with no JavaScript.

The before frame is one millisecond before the marker. The after frame is just before the next supported marker in the same document, or at the last retained event. This includes recorded asynchronous updates within that window; it does not establish their cause. Different pages/documents retain separate windows. Events sharing a timestamp cannot always be separated and their affected screenshots are explicitly unavailable. A before frame preceding the first snapshot is also unavailable. Page-text checkpoints may lag the action, and their exact times are retained independently of the image times.

Images are **rrweb reconstructions, not original browser screenshots**. The original app is not rerun. External assets, canvas, uninstrumented frames and other uncaptured state may be missing. Reports preserve capture-limit/missing-ending warnings. Generation defaults to the first 24 supported markers (at most 48 images), a 16MB total PNG budget and a 1920×1080 screenshot viewport limit. Omitted steps/images and cropped viewports are labelled. A browser/rendering failure fails artifact preparation instead of publishing misleading blank images. These are bounded debug reports, not an unlimited session analysis service.

Process an automated or imported manual bundle independently using the project's installed Playwright and Chromium:

```sh
ui-verify explain-replay --events ./manual-report/replay.json.gz \
  --player ./manual-report/replay.html --out ./manual-steps
```

The player must embed the exact compressed recording bytes; mismatched files are rejected. The output directory must be empty. `--max-steps` accepts 1–100 when a larger report is useful; the image byte/viewport limits still apply. Give the LLM `steps.md` and its referenced PNGs. It can inspect the raw `.json.gz` only if more detail is needed.

## Automated tests

Add to the existing approved profile:

```json
{
  "captureMode": "scoped",
  "replay": { "provider": "rrweb", "maxBytes": 2000000 }
}
```

Keep using `withEvidence(base)` and the ordinary `doctor`, `freeze`, `run`, `package` workflow. The runner injects the recorder before app code into toolkit-owned contexts. It groups documents across navigation, separate contexts and popups by run/case/commit. No app SDK installation is needed. Outside the CLI, pass `withEvidence(base,{replay:{provider:'rrweb'}})` and your own `UI_VERIFY_RUN_ID` / `UI_VERIFY_TESTED_HEAD`.

A closed popup may lose its final events. Call `await popup.evaluate(()=>uiVerifyReplay.stop())` before closing when complete popup coverage matters. Pages without a full snapshot, missing final flushes, capture limits and missing pages remain explicit. Assertion failures still retain their replay. The 2MB default limit applies per captured context; it accepts 100KB–10MB. There is also a 20,000-event cap per document (across the tab buffer for manual capture). Recording stops retaining further events when the cap is reached rather than silently dropping old snapshots and making later mutations uninterpretable.

## Manual sessions on your own app

Generate the browser asset once, serve it from your application, and load it **only for an intentional debug session**:

```sh
ui-verify recorder --out ./public/debug --commit YOUR_BUILD_SHA
```

```html
<script src="/debug/recorder.js" defer></script>
<button onclick="uiVerifyReplay.download()">Download debug replay</button>
```

The script includes rrweb and the same checkpoint recorder. It makes no upload/API requests. It retains a bounded buffer in the current tab's session storage and writes synchronously on navigation, so same-origin navigation/reloads remain in one export. Serve it on every page you want to record. Closing the tab clears its session storage. Use HTTPS or localhost (secure context APIs). New tabs, cross-origin navigation and browsers that deny storage need separate exports; no uninstrumented page is implicitly recorded. Export after reproducing the issue, before closing the tab.

`await uiVerifyReplay.export()` returns the same recording format without downloading. Export/download stops the current document's recorder. `await uiVerifyReplay.clear()` stops capture and clears the tab buffer; reload to start fresh. If a build SHA was not supplied, it is explicitly `unknown`. Persistence failures and storage limits stay visible rather than implying a complete session. A browser crash can lose the most recent buffered events; this is a debug artifact recorder, not a durable production telemetry service.

Convert the downloaded recording into the same offline bundle:

```sh
ui-verify import-replay --file ./manual-replay.json --out ./manual-report
# .json.gz input is also accepted; imports are limited to 15MB decompressed.
```

Open `manual-report/replay.html`, and give `manual-report/replay.txt` to the coding agent. Neither needs a vendor dashboard or an MCP connection. Third-party notices travel inside generated assets.

## PR playback and recording storage

The default review experience uses **GitHub’s native video player**, followed by a compact outcome table and collapsed readable evidence for coding agents. The existing `publish --pr` command uploads the run’s scoped H.264 video to the PR and updates one maintained evidence comment. It plays inline on GitHub without a replay dashboard, URL payload, authentication gateway or another storage service.

The video shows the automated browser capture from the same tested revision. It is not a DOM replay and does not include separately exported manual recordings. Each manual export keeps its own source/build provenance. The synthetic failure is deliberate: the page saves 40 while its independent assertion expects 42.

The PR replay check uploads an allowlisted artifact containing `review.mp4`, compressed `.json.gz` recordings, LLM-readable `.txt` timelines, standalone offline `.html` players, the step reports/PNGs above and `replay-index.json` with hashes, outcomes and build identity. Newly recorded evidence is not committed to the repository or uploaded to the public player site. Coding agents can read the bounded descriptions directly in the PR comment, then download the paired screenshots:

```sh
gh run download RUN_ID --repo OWNER/REPO --name ARTIFACT_NAME --dir ./replay-evidence
cat ./replay-evidence/replay-index.json
cat ./replay-evidence/agent-guide.md
cat ./replay-evidence/automated/REPLAY-FAIL-steps/steps.md
```

Artifacts require repository access and expire after **30 days**. Video attachments follow GitHub’s attachment access and lifetime rules rather than the Actions retention setting. The readable text in the PR comment remains available after artifact expiry. Existing committed synthetic examples under `examples/replays` remain test/demo fixtures.

GitHub [supports inline uploaded MP4, MOV and WebM](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files), with H.264 recommended for compatibility. Its documented video attachment limits are **10MB for repositories on a free plan** and **100MB on paid plans**, with additional uploader eligibility requirements for larger files. The publisher defaults to a 10MB upload budget and packaging targets 8MB; these are file-size limits, not fixed durations. Narrow the capture or adjust the budget within GitHub’s limit when necessary. A GitHub Actions artifact URL opens a download, not an inline media stream.

GitHub’s Markdown renderer escapes iframe/script elements and removes object/embed/video HTML. We verified this through `gh api markdown` using GFM and this repository as context. Running an interactive JavaScript DOM replay inside a GitHub comment is not supported. Inline video preserves the familiar reviewer controls; structured events and text preserve the LLM debugging input.

The CI check runs capture, tests and artifact upload, and publishes the artifact/text section. The agent’s authenticated GitHub CLI publishes the actual media attachment with `ui-verify publish --run RUN_DIR --pr PR_URL`; the workflow does not claim to upload media through the comments API. Both publishers update the same comment, preserve evidence only for the same tested revision, and discard stale video on a new revision. Superseded staging/evidence comments are removed after publication.

## Optional interactive player

The player skips inactivity by default: stretches with no mouse, scroll or input events for over 1.5 s (`inactivePeriodThreshold`, rrweb's own default is 10 s) are played in about half a second, and the timeline shows them in the inactive colour. rrweb alone fast-forwards by `round(length / 5 s)`, which leaves gaps under 7.5 s at normal speed, so the player sets the speed itself on `skip-start`. The **Skip inactivity** checkbox in the playback tools turns it off; the choice is kept in `localStorage`, and a `#skipInactive=0` (or `=1`) link parameter overrides it for that link without changing the stored choice. `package` and `render-video` use the same threshold when rendering `review.mp4`.

To inspect DOM replay interactively, open a packaged standalone `.html` offline, or select a `.json.gz` / `.json` file in the reusable player. The player uses upstream rrweb-player 2.2.0 with page selection, previous/next page buttons, seeking, slow playback and restart controls. Its stage fits narrow and short-height browser windows; styles and dependencies are bundled locally.

```sh
ui-verify player --out ./player-site
python3 -m http.server 8080 --directory ./player-site
```

Any generated player site contains no recordings by default. Files selected in it are decoded locally in the browser and never uploaded, with a 15MB decompressed recording limit. It can be framed on a page you control, but not inside GitHub’s PR page.

The older synthetic demo utility can put an exact recording up to 5.5KB compressed in `#replay=...`. This transport is **not used in default PR comments**. Anyone with such a link can decode its recording without repository authentication; it is encoded, not encrypted, and may remain in browser history after artifact expiry. It is unsuitable for general-size private sessions.

## Privacy, fidelity and reliability

Inputs are masked by rrweb. A profile whose app runs only on disposable fixture data can set `"showInputValues": true` in `replay` so input text is recorded and typed values appear in the timeline; password inputs stay masked. Inside `data-replay-private` the `.txt` timeline still masks values, but the recorded pixels do not, so block such inputs with `data-replay-block`. Never set it for real or shared data. It applies to automated runs only; the manual recorder always masks inputs. Mark other sensitive text with `data-replay-private` (or `rr-mask`) and whole elements with `data-replay-block` (or `rr-block`). The semantic checkpoints respect those same markers. URL metadata and common URL attributes drop credentials, query strings and fragments. No request/response bodies, headers, cookies, auth state or console argument streams are collected by the toolkit. Visible DOM text, arbitrary attributes, CSS and exception messages can still contain sensitive data: masking inputs alone is not comprehensive redaction. Review an app's capture policy before enabling manual recording.

The player blocks network access with a CSP and runs reconstructed pages in rrweb's iframe without script execution. Inline styles are captured where rrweb can access them; remote images/fonts/assets, canvas/WebGL, inaccessible frames and some browser/UI state may be missing. Cross-origin frames are outside this adapter's capture scope. Replayed content is evidence, not a live interactive app. Checkpoints contain a bounded sample of visible text; very fast transitions, large pages, shadow DOM and CSS visibility nuances can be absent. HTTP errors use Resource Timing `responseStatus` where supported; unavailable cross-origin timings, XHR/fetch bodies and complete network diagnostics are not promised. Uncaught exception messages are retained, but arbitrary console logging is not.

`recorded` means every retained document has a full snapshot and observed final flush. It does not establish pixel fidelity or correctness. `partial` identifies captured sessions with limits/missing endings/pages. `unavailable` indicates no usable snapshot for at least one document or an invalid receipt. Test outcome and video coverage stay independent. Run/case identity and attachment paths are validated before references are accepted. Data may remain recoverable in interrupted runs until cleanup.

## Why this is the smaller option

The clarified requirement is self-contained evidence on our own hosting. PostHog/OpenReplay provide valuable indexing, backend storage, access management and AI tooling, but operating those stacks is unnecessary for scoped debug artifacts. rrweb owns DOM recording/reconstruction; our adapter owns only file transport, bounded semantic checkpoints, provenance and a few playback controls. This avoids copying their engines or building a dashboard/query service. The cost is a pinned runtime dependency and responsibility for recorder compatibility and checkpoint accuracy.

The synthetic pilot observed approximately 2KB of compressed events and 2.8KB of readable evidence for a short four-document flow. A standalone HTML adds roughly 280KB of player/license overhead; in this short fixture it is **larger than the MP4**. The LLM consumes the text first, rather than paying to interpret that player or every video frame. These figures are fixture results, not production overhead, token or bandwidth benchmarks. Measure real application capture overhead and fidelity before changing the default video fallback.

`bun run test` and `bun run test:browser` cover receipt boundaries, bounded output, repeat publication, video rendering, and network-blocked playback using real rrweb with no hosted-account prerequisite.
