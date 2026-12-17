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

After a change to rendering or to the corpus, run:

```sh
FIDELITY_UPDATE=1 bun run test:fidelity
```

An update run records the whole corpus three times. Two runs were not enough to catch the charts `p1` probe, which lands in echarts' fast initial animation. It writes `thresholds.json` only when:

- every control passes in every run, and
- no cell goes from `pass` to `known-gap`. To record such a downgrade on purpose, add `FIDELITY_ALLOW_REGRESS=1`. The run prints each downgrade as a `downgrade:` line; name them in the commit message.

A row is stored as `unstable` when its kind differs between runs, or when any value lies within 25% of its limit, because a later run can land on either side. An unstable row never makes its cell `pass`; the gate still holds its value to the ratchet bound. Review the `thresholds.json` diff before you commit it.

## How the gate works

1. Two loopback origins start. `127.0.0.1` serves the pages. `localhost` on a second port serves the same files with CORS headers and acts as a cross-origin host. Chart and animation libraries come from `node_modules`.
2. Each page loads in Chromium at DPR 1 and again at DPR 2, with `observeReplay` and its default options attached. A page error, a failed request or a 4xx/5xx response during capture fails the run.
3. The page script runs interactions between probes. After a mouse action the probe waits 700 ms, because production samples mousemove every 100 ms and rrweb flushes the batch 500 ms later.
4. At each probe the gate freezes the page: the Playwright page clock stops timers and `requestAnimationFrame`, CDP `Animation.setPlaybackRate(0)` stops CSS and Web Animations, and videos pause. The probe keeps its list of paused videos in a page-scope handle, not in the DOM. It writes a `fidelity-probe` custom event, reads each cell's rectangle and readiness and the real pointer position, and takes two PNG screenshots at device scale.
5. Both origins stop. The gate removes the play and pause events that the probe itself caused, then an rrweb `Replayer` renders the recording at each probe's timestamp. Its settings mirror the MP4 path and are listed in `productionRenderOptions` in `test/fidelity/render.ts`, with the source line each one copies. The render page sends the production player's Content-Security-Policy. Step screenshots (`src/replay-steps.ts`) use Playwright's default `animations: "allow"` instead of `"disabled"`, so the CSS animation verdicts here hold for the MP4, not for step screenshots.
6. rrweb's fake cursor is hidden in the pixel shots. Its position is compared with the real pointer in a separate `cursor-position` cell.
7. pixelmatch compares each cell over its content element: the `[data-fid-target]` inside the cell, or the whole cell when it has none. A label, border or background therefore cannot dilute a difference in the content.

### Limits

| Class | Limit | Rule |
| --- | --- | --- |
| static | 0.5% | The frame at the probe offset must match. Text cells use the strict pixelmatch settings. |
| temporal | 0.5% | The best frame from the probe offset and up to six earlier event timestamps in the last 100 ms counts. 100 ms is one frame of the MP4 path, which renders at 10 fps. `lagMs` says which frame matched. |
| data | 0.5% | Same as static, always with the strict settings. The rrweb data under the cell must also carry the cell's values: Input events, snapshot text or text mutations on the cell's own node ids. ui-verify's custom markers are never read. |
| pointer | 3 px | The replay cursor must sit within 3 CSS pixels of the real pointer. |

pixelmatch runs with threshold 0.1 and anti-aliased pixels ignored (loose), or with threshold 0.05 and anti-aliased pixels counted (strict). Strict is used for data cells and for static cells marked `text`, because a wrong character differs mostly in anti-aliased edges.

The renderer runs at DPR 1 as production does. At DPR 2 the verdict compares the real cell box-filtered down to DPR 1 with the replay. A separate `blur` row compares the DPR 2 page with the replay scaled up by two, which measures the sharpness the replay loses. Blur rows are ratcheted but do not decide the cell verdict. Cells that can only differ at DPR 2 (`device-pixel-ratio`, `hairline`) report `n/a` at DPR 1.

### What fails the gate

A cell's verdict for one DPR is `pass` when every row except blur passes, `n/a` when the cell does not apply, and `known-gap` otherwise. The gate compares every row with `thresholds.json` and fails when:

- a row that passed now fails, except inside a known-gap temporal cell (see below),
- a known-gap row of a static, data or pointer cell now passes (rerun the update so the gain is kept),
- a row's failure kind changes, for example from `diff` to `marker-missing` or `stream`,
- a known-gap or unstable row's value rises by more than the larger of 0.5 percentage points and 25% of its baseline (2 px or 25% for cursor rows). A temporal row is held to the highest baseline value of its cell for that metric, because its value depends on the animation phase at the freeze, which shifts with host speed,
- a passing temporal cell's largest `lagMs` rises above its baseline,
- a known-gap temporal cell passes in every row. In such a cell a single row can land on either side of the limit by animation phase alone, so single-row flips there do not fail the gate; their values are still held to the cell's ceiling,
- a row, cell or entry exists on only one side,
- any control fails.

### Controls

- `capture-clean`: no page error, failed request or 4xx/5xx response during capture.
- `real-page-cells-rendered`: no cell sets `data-fid-error` (the WebGL cells do this when the context is missing, lost, or draws no frames), and every `data-fid-ready` check holds: images complete with a natural width, `document.fonts.check` for the named font, a page-scope ready signal (lottie `DOMLoaded`, the canvas iframe), video `readyState >= 2`, and canvases that are not one flat colour.
- `real-video-advances`: the video's `currentTime` changes between probes.
- `frozen-page-screenshots-identical`: two screenshots of a frozen page are byte-identical. If they differ, the freeze leaks and every comparison on that page is noise.
- `probe-timestamps-track-wall-time`: each probe's recorded timestamp is later than the previous one and its gap stays within 250 ms of the wall-clock gap. This catches a recorder that read a faked `Date.now`.
- `probe-media-events-removed`: the gate removed exactly one pause and one play event per video the probe paused, so the replay cannot match only because of the probe.
- `cell-measured`: every corpus cell got at least one row at each DPR. A typo in `data-fid-cell` or a cell pushed off-screen fails here.
- `render-page-csp-matches-player`: the production player still sends the CSP the render page copies.
- `negative-control-hidden-cell-fails`: on the first canvas probe, the `static` cell matches, and hiding it inside the replay makes it fail.
- Small-change controls on the data page at DPR 1, probe `p5-blurred`. The replay is given the real values, which must match (`small-change-real-values-match`). Then each change below must fail at the data limit:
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
| `kind` | `ok`, or why the row failed: `diff`, `blur`, `stream`, `cursor`, `marker-missing`, `no-snapshot`, `outside-frame`. `n/a` when the cell does not apply. |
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
| charts | `echarts-canvas-static`, `echarts-canvas-animated` | ECharts with the canvas renderer, with `animation: false` and with animated data updates. |
| charts | `echarts-svg-static`, `echarts-svg-animated` | The same charts with the SVG renderer. |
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
