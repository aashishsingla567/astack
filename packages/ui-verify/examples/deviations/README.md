# Replay deviation corpus

These pages hold one example for each way an rrweb replay can differ from a screen recording of the same browser session. The fidelity gate in `test/fidelity` records each page through the production capture path, renders the replay at the same moments and compares the pixels and the recorded data. `thresholds.json` records, for every page, DPR, probe and cell, what the gate measured: which rows match today, which fail and by how much.

## Run it

From `packages/ui-verify`:

```sh
bun install
bunx playwright install chromium
bun run test:fidelity
```

The gate needs `ffmpeg` with `libvpx-vp9` on the `PATH`. It writes a short VP9 test clip at setup, because Playwright's Chromium cannot play H.264.

All output goes to `.ui-verify/fidelity/`, which git ignores:

- `fidelity-report.json` has the summary, every control result and one row per page, DPR, probe, cell and metric.
- `run-<n>/<page>-dpr<n>/<probe>-real.png` is the frozen browser page.
- `run-<n>/<page>-dpr<n>/<probe>-replay.png` is the replay frame at the same offset.

## Update the baseline

The committed baseline is recorded in CI, inside the pinned Playwright image (`mcr.microsoft.com/playwright:v1.60.0-noble`). Pixel values depend on fonts and the Chromium build, so a baseline recorded on another machine fails in CI.

When the gate fails in CI, the same job records a candidate baseline and uploads it in the `replay-fidelity-report` artifact:

- `candidate-thresholds.json` is the new baseline.
- `candidate-update.log` lists every `change:` and `downgrade:` line.

Review the log, copy the file over `examples/deviations/thresholds.json`, and commit it. A downgrade, a row that was passing and now fails, needs a stated reason in the commit message.

To record a baseline locally, for example inside the same image, run:

```sh
FIDELITY_UPDATE=1 bun run test:fidelity
```

An update run records the whole corpus three times. Each row stores `kinds`, the set of kinds it showed across the three runs, and `value`, its highest value. A row with more than one kind is unstable: its kind differs between runs, or its values lie on both sides of the limit. Identical values close to the limit are one kind and stay stable.

On a page and DPR where the recorder reported that it hit its cap in any run, every probe row also gets the kind `truncated`. Where the cap falls depends on host speed, so a faster host can cut off a probe that this host measured.

`thresholds.json` also stores, under `pages`, each page and DPR's recording: `earliestCut`, the index of the earliest probe the cap cut off in any run (`null` when no run was cut), and `bytes`, the most event bytes any run recorded.

The update run writes `thresholds.json` only when:

- every control passes in every run,
- every row was measured in every run, and
- no cell goes from `pass` to `known-gap`, and no row leaves a stable `ok` (`kinds` exactly `ok`), also inside a cell that is already a known gap. To record such a downgrade on purpose, add `FIDELITY_ALLOW_REGRESS=1`. The run prints each downgrade as a `downgrade:` line; name them in the commit message.

The run also prints a `change:` line for every row whose kinds or value changed in a cell that is a known gap before or after the update. Review these lines and the `thresholds.json` diff before you commit it.

## How the gate works

1. Two loopback origins start. `127.0.0.1` serves the pages. `localhost` on a second port serves the same files with CORS headers and acts as a cross-origin host. Chart and animation libraries come from `node_modules`.
2. Each page loads in Chromium at DPR 1 and again at DPR 2, with `observeReplay` and its default options attached. A page error, a failed request or a 4xx/5xx response during capture fails the run. Two `net::ERR_ABORTED` failures are expected and ignored: media requests, which Chromium aborts once it has buffered enough of a range, and requests of a document that a navigation replaced. No other failure is expected.
3. The page script runs interactions between probes. After a mouse action the probe waits 700 ms, because production samples mousemove every 100 ms and rrweb flushes the batch 500 ms later.
4. At each probe the gate freezes the page: the Playwright page clock stops timers and `requestAnimationFrame`, and videos pause. The probe keeps its list of paused videos in a page-scope handle, not in the DOM, and brackets the pause and resume with `fidelity-media-freeze` start and end markers so `withoutProbeMedia` removes only those media events by event order. It writes a `fidelity-probe` custom event, reads each cell's rectangle and readiness and the real pointer position, and takes two PNG screenshots at device scale.
5. Every probe shows the same animation phase on any host. Each probe has a scheduled time: 300 ms plus the `settleMs` of every step up to and including it, counted from when the page clock was installed after load.
   - CSS animations, CSS transitions and Web Animations: CDP `Animation.setPlaybackRate(0)` holds the document timeline still from page load on, so none advances or ends with wall time. Before the marker, the probe writes a `fidelity-seek` marker and sets `currentTime` of every animation in the document and in open shadow roots to the scheduled time. Animations inside iframes are not sought. Setting `currentTime` changes no DOM node; the `animation-seek-records-nothing` control checks that rrweb recorded no event between `fidelity-seek` and `fidelity-probe`.
   - Script animations: a page that animates on its own schedule defines page-scope `fidelityFreeze(ms)` and, if it needs one, `fidelityResume()`. The probe writes a `fidelity-freeze` marker before calling `fidelityFreeze` with the scheduled time, then writes `fidelity-seek` afterwards and calls `fidelityResume` after the screenshots. Lottie stops on the frame the time falls on (`goToAndStop`), and the `raf-2d` canvas draws the frame for that time. Lottie's SVG renderer writes that frame into the DOM, so rrweb records it before the marker; `freeze-hook-events` reports any events recorded between `fidelity-freeze` and `fidelity-seek`.
   - ECharts: the animated charts change data only when a probe step calls `fidelityUpdateCharts()`, never on a timer. The update animation lasts 300 ms and the probe waits 900 ms; the initial animation lasts 1 s and the first probe waits 2 s. Every probe therefore sees settled bars, so `echarts-canvas-animated` and `echarts-svg-animated` measure settled-state replay after updates. Probing mid-update is non-deterministic across runs even inside the 33 ms lag window; frame-by-frame mutation replay is covered by `motion/raf-style` and `stream/svg-stream`.
   - Videos play in real time, so `video-vp9` values still vary a little between runs.
6. Both origins stop. The gate removes the play and pause events between each `fidelity-media-freeze` start and end marker, then drives the production render page and session (`src/render/page.ts`, `src/render/session.ts`) at each probe's timestamp. Its settings mirror the MP4 path and are listed in `productionRenderOptions` in `test/fidelity/render.ts`. The route serves the production nonce Content-Security-Policy header (`renderPageDocument().csp`), runs `stripHandlers` and `canvasTouched` with `UNSAFE_replayCanvas: true`, waits for render settle, and takes screenshots with `animations: "disabled"`, as the earlier renderer did: every seek rebuilds the replay DOM and restarts CSS animations, so finished animations show their end state rather than their first frame. Using `openRenderSession` changes these gate measurements relative to the earlier inline renderer:
   - `shotWithEdits` waits one animation frame (`awaitPaint()`) after applying edits before taking the screenshot, which affects the negative and small-change controls.
   - The viewport uses the largest Meta or resize event in the document without clamping, instead of clamping the first Meta event to 320-1920 x 240-1080.
   - Recorded `colorScheme`, `locale`, `timezoneId`, `reducedMotion`, and `forcedColors` from `device` markers pass into the replay browser context through `prepareCaseRender` (no effect on corpus pages that emit no `device` marker).
   - `seek` pauses directly at `offsetMs + 1` with no clamp to the first snapshot (only the interactive viewer's scrub handler clamps to the first snapshot, and corpus probes always follow the snapshot).
   - Unsettled probe or candidate frames fail with kind `unsettled` instead of judging pixels.
7. rrweb's fake cursor is hidden in the pixel shots. Its position is compared with the real pointer in a separate `cursor-position` cell.
8. pixelmatch compares each cell over its content element: the `[data-fid-target]` inside the cell, or the whole cell when it has none. A label, border or background therefore cannot dilute a difference in the content.

### Limits

| Class | Limit | Rule |
| --- | --- | --- |
| static | 0.5% | The frame at the probe offset must match. Text cells use the strict pixelmatch settings. |
| temporal | 0.5% | The best frame from the probe offset and up to six earlier event timestamps in the last 33 ms counts. 33 ms is one frame of the MP4 path at `DEFAULT_FPS` (30 fps). `lagMs` says which frame matched. |
| data | 0.5% | Same as static, always with the strict settings. The rrweb data under the cell must also carry the cell's values: Input events, snapshot text or text mutations on the cell's own node ids. ui-verify's custom markers are never read. |
| pointer | 3 px | The replay cursor must sit within 3 CSS pixels of the real pointer. |

pixelmatch runs with threshold 0.1 and anti-aliased pixels ignored (loose), or with threshold 0.05 and anti-aliased pixels counted (strict). Strict is used for data cells and for static cells marked `text`, because a wrong character differs mostly in anti-aliased edges.

The renderer runs at DPR 1 as production does. A DPR 2 glyph box-filtered down to DPR 1 never equals a DPR 1 glyph: even in loose mode the right text measures about 5% against the replay, as much as one wrong character. So the DPR 2 verdict works in two ways:

- Text and data cells that also exist at DPR 1 compare the replay of the DPR 2 recording with the DPR 1 real capture of the same page and probe, with the strict settings. The `dpr2-real-matches-dpr1-reference` control checks that the DPR 2 real cell shows the same content as that reference.
- Every other cell compares the replay with the DPR 2 real cell box-filtered down to DPR 1, with the loose settings.

A separate `blur` row compares the DPR 2 page with the replay scaled up by two, which measures the sharpness the replay loses. Blur rows are ratcheted but do not decide the cell verdict. Cells that can only differ at DPR 2 (`device-pixel-ratio`, `hairline`) report `n/a` at DPR 1.

### What fails the gate

A cell's verdict for one DPR is `pass` when every row except blur is `ok` in every run, `n/a` when the cell does not apply, and `known-gap` otherwise. The gate compares every row with `thresholds.json` and fails when:

- a row shows a kind that is not in its stored `kinds`. A stable `ok` row that fails reads "regressed", a row that never passed in the baseline runs and now passes reads "known gap now passes" (rerun the update so the gain is kept), and any other new kind, such as `diff` to `marker-missing`, is named. There are two exceptions:
  - A row the cap cut off in every baseline run (`kinds` is only `truncated`) has no baseline to hold a slower host's measurement to.
  - In a temporal cell, a row that only ever failed with a measurement (`diff` or `blur`) and now passes is judged with its cell: the gate reads "known gap now passes" once the whole cell passes, unless a row of the cell passed in some baseline runs and failed in others, which lets the cell pass by chance.
- a `diff`, `blur` or `cursor` value rises by more than the larger of 0.5 percentage points and 25% of its baseline (2 px or 25% for cursor rows). A stable `ok` row is held to its own value, and so to the limit. In a temporal cell, a row that showed more than one kind across the baseline runs, or any row of `media/video-vp9` (whose video plays in real time), is held to the highest baseline value of its cell for that metric. Every other row is held to its own value,
- a passing cell's largest `lagMs` rises more than one 60 Hz frame (17 ms) above its baseline,
- the recorder's cap cuts a page off more than one probe earlier than the earliest cut in `pages` (and never before probe index 1 when the baseline measured at least one probe), or cuts a page that no baseline run cut,
- a page records more than 50% more event bytes than its `bytes` in `pages`,
- a row, cell or entry exists on only one side,
- any control fails.

### Controls

- `capture-clean`: no page error, failed request or 4xx/5xx response during capture.
- `real-page-cells-rendered`: no cell sets `data-fid-error` (the WebGL cells do this when the context is missing, lost, or draws no frames), and every `data-fid-ready` check holds: images complete with a natural width, a `FontFace` with the named family in `document.fonts` whose status is `loaded`, a page-scope ready signal (lottie `DOMLoaded`, the canvas iframe), video `readyState >= 2`, and canvases that are not one flat colour.
- `recording-complete-or-reported-truncated`: every probe marker is in the recording, or the recorder reported that it hit its cap and only the probes after that point are missing. A missing marker without that report fails here and reads `marker-missing` in its rows; a reported cut reads `truncated`.
- `real-video-advances`: the video's `currentTime` changes between probes.
- `frozen-page-screenshots-identical`: two screenshots of a frozen page are byte-identical. If they differ, the freeze leaks and every comparison on that page is noise.
- `probe-timestamps-track-wall-time`: each probe's recorded timestamp is later than the previous one and its gap stays within 250 ms of the wall-clock gap. This catches a recorder that read a faked `Date.now`.
- `probe-media-events-removed`: the gate removed one pause and one play event per video the probe paused, bounded by event order between `fidelity-media-freeze` start and end markers, so the replay cannot match only because of the probe.
- `cell-measured`: every corpus cell got at least one pixel row at each DPR (a cursor row for `cursor-position`). A stream row does not count, because it exists even when the cell is missing from the page. A typo in `data-fid-cell` or a cell pushed off-screen fails here.
- `gate-uses-production-render-page`: the gate's render-page route serves the production `renderPageDocument().csp` header (with per-session nonce and no meta CSP copy) and every renderer session exposes `window.uiVerifyRender`.
- `unsettled-probe-fails`: rendering a probe with a never-loading image times out during settle and produces an `unsettled` row that the baseline check rejects.
- `negative-control-hidden-cell-fails`: on the first canvas probe, the `static` cell matches, and hiding it inside the replay makes it fail.
- `animation-seek-records-nothing`: on every probe that sought at least one animation, rrweb recorded no event between `fidelity-seek` and `fidelity-probe`. The motion page must run it at both DPRs.
- `freeze-hook-events`: on every probe on a page with `fidelityFreeze` (`canvas`, `charts`), the freeze bracket precedes `fidelity-seek` and reports any events the hook wrote (such as `lottie-svg`'s `goToAndStop` DOM updates on `charts`).
- `dpr2-real-matches-dpr1-reference`: for every text and data cell whose DPR 2 verdict uses the DPR 1 capture, the DPR 2 real cell box-filtered down matches the DPR 1 real cell in loose mode within 15%. The same text measures up to 10.9% this way, from rasterising at two scales, on the tight crop of bold 20 px text in `nav-first`, and under 5% on the other cells. Content that changes with DPR, such as another word or image, fails; a single changed glyph can stay inside the margin.
- Small-change controls on the data page at DPR 1 and at DPR 2, probe `p5-blurred`, each measured the way that DPR's verdict is. The replay is given the real values, which must match (`small-change-real-values-match`). Then each change below must fail at the data limit:
  - `small-change-one-character-fails`: `Ada Lovelace` becomes `Ada Lovelacf` in `input-text`.
  - `small-change-2px-shift-fails`: the `input-text` value moves 2 px to the right.
  - `small-change-blank-select-fails`: the select shows no value.

## Reading the report

Each row in `fidelity-report.json` has these fields:

| Field | Meaning |
| --- | --- |
| `page`, `dpr`, `probe`, `cell` | Which comparison this is. Stream rows use the probe name `stream`. |
| `class` | `static`, `temporal`, `data` or `pointer`. |
| `metric` | `pixels` (the verdict), `blur`, `stream` or `cursor`. |
| `value` | Diff ratio for `pixels` and `blur`, cursor distance in CSS pixels for `cursor`, `null` otherwise. |
| `lagMs` | For temporal cells, how far before the probe the best frame was. |
| `kind` | `ok`, or why the row failed: `diff`, `blur`, `stream`, `cursor`, `truncated`, `marker-missing`, `no-snapshot`, `outside-frame`, `unsettled`. `n/a` when the cell does not apply. |
| `reason` | A readable version of the failure. |

`summary` counts cell verdicts per page and DPR, `cells` holds each cell's rows per DPR as stored in `thresholds.json`, and `controls` lists every control result. Start with `cells`, then open the PNG pair for any failing probe.

## Cells

| Page | Cell | Checks |
| --- | --- | --- |
| canvas | `raf-2d` | A 2D canvas redrawn every animation frame. |
| canvas | `webgl-preserve` | WebGL with `preserveDrawingBuffer: true`. |
| canvas | `webgl-default` | WebGL with the default drawing buffer, which the browser may clear after each frame. |
| canvas | `canvas-shadow` | A canvas inside an open shadow root. |
| canvas | `canvas-iframe` | A canvas inside a same-origin iframe. |
| charts | `echarts-canvas-static`, `echarts-canvas-animated` | ECharts with the canvas renderer, with `animation: false` and settled-state bars after animated updates complete. |
| charts | `echarts-svg-static`, `echarts-svg-animated` | The same charts with the SVG renderer (also settled-state after updates). |
| charts | `lottie-svg` | lottie-web SVG renderer, including an image asset embedded as a `data:` URL. |
| charts | `lottie-canvas` | lottie-web canvas renderer with the same animation. |
| motion | `css-finite`, `css-infinite` | A CSS keyframe animation that ends with `forwards`, and one that loops. |
| motion | `css-transition` | A CSS width transition started after load. |
| motion | `waapi` | `element.animate()`. |
| motion | `raf-style` | Inline `transform` styles written every animation frame. |
| stream | `svg-stream` | 400 SVG rects rewritten every frame plus a 1 ms timer. This hits the recorder's 2 MB and 20,000-event caps within seconds. |
| media | `video-vp9` | A muted looping VP9 `<video>`. |
| assets | `font-local`, `font-remote` | `@font-face` from the page origin and from the second origin. |
| assets | `font-api` | A font loaded with the `FontFace` constructor. |
| assets | `img-local`, `img-remote`, `img-query` | `<img>` from the page origin, from the second origin, and with a query string. |
| assets | `img-data`, `img-blob` | `<img>` with a `data:` URL and with a `blob:` URL. |
| assets | `img-srcset` | `<img srcset>` with a different 2x image. |
| assets | `css-background` | A CSS `background-image`. |
| assets | `css-data-url` | A CSS `background-image` with a `data:` URL in a stylesheet. Capture keeps it, unlike a `data:` URL in `src`. |
| structure | `iframe-same-origin`, `iframe-cross-origin` | An iframe from each origin. |
| structure | `shadow-open`, `shadow-closed` | Styled content in open and closed shadow roots. |
| structure | `adopted-stylesheet` | A constructed sheet in `document.adoptedStyleSheets`. |
| structure | `insert-rule` | A rule added with `CSSStyleSheet.insertRule` after load. |
| structure | `custom-element` | A custom element that renders its own content. |
| structure | `details-open` | `<details open>`. |
| state | `hover` | A `:hover` style under the mouse. |
| state | `focus-visible` | A `:focus-visible` outline after a Tab press. |
| state | `active` | An `:active` style while the mouse button is held. |
| state | `selection` | A text selection with a `::selection` style. |
| state | `element-scroll`, `page-scroll` | A scrolled container and a scrolled page. |
| state | `sticky`, `fixed` | A `position: sticky` header and a `position: fixed` badge. |
| state, data | `cursor-position` | The replay cursor against the real pointer after each mouse action. |
| toplayer | `dialog-modal` | `<dialog>` opened with `showModal()`, with a styled backdrop. |
| toplayer | `popover` | An element opened with `showPopover()`. |
| device | `color-scheme-dark` | `prefers-color-scheme: dark`. The page runs with a dark color scheme. |
| device | `viewport-resize` | A width media query that changes when the viewport shrinks between probes. |
| device | `device-pixel-ratio` | A `min-resolution: 2dppx` media query. `n/a` at DPR 1. |
| device | `hairline` | Half-pixel stripes and 11 px text, which only render sharply at DPR 2. `n/a` at DPR 1. |
| data | `input-text`, `input-password`, `textarea` | Typed values in text fields. |
| data | `input-checkbox`, `select` | A checked box and a chosen option. |
| data | `contenteditable` | Text typed into an editable element. |
| data | `rr-block`, `rr-mask`, `rr-ignore` | Elements with rrweb's block, mask and ignore classes. Their content must still show. |
| data | `data-replay-private`, `data-replay-block` | Elements with the production recorder's own mask and block markers. Their content must still show. |
| data | `ph-no-capture` | An app-convention marker that production does not treat as private. Its content must show. |
| navigation | `nav-first`, `nav-second` | A link click that loads a second document. |

Every page also has a `static` cell with plain CSS content. It is the positive control for that page.

The `input-password`, `rr-block`, `rr-mask`, `rr-ignore`, `data-replay-private`, `data-replay-block` and `ph-no-capture` cells check the policy that recordings are fully unmasked: the value must be in the rrweb data and visible in the replay.

## What no DOM recorder can capture

These are left out on purpose. A DOM recorder sees the page's document and nothing outside it.

| Case | Reason |
| --- | --- |
| Browser UI: tabs, address bar, download shelf, permission prompts | Drawn by the browser outside the page's document. |
| `alert()`, `confirm()`, `prompt()` and the print dialog | Native modal dialogs outside the DOM. Scripts can observe the call but not the dialog's pixels. |
| The native `<select>` popup | The open list is an OS or browser widget. The recorder sees only the chosen value. |
| The file picker | An OS dialog. The page sees only the selected `File` objects. |
| The OS cursor | Not part of the page. Replays draw their own cursor from recorded mouse positions. |
| MSE and DRM video | Media Source buffers and encrypted frames are not reachable from the DOM. A replay can only reference the element. |
| The text caret | Screenshots hide it and Chromium blinks it on its own timer, so pixels cannot be compared. The recorded selection covers its position. |
