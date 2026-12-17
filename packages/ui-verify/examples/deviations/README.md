# Replay deviation corpus

These pages hold one example for each way an rrweb replay can differ from a screen recording of the same browser session. The fidelity gate in `test/fidelity` records each page through the production capture path, renders the replay at the same moments and compares the pixels. `thresholds.json` records which cells match today and which are known gaps.

## Run it

From `packages/ui-verify`:

```sh
bun install
bunx playwright install chromium
bun run test:fidelity
```

The gate needs `ffmpeg` with `libvpx-vp9` on the `PATH`. It writes a short VP9 test clip at setup, because Playwright's Chromium cannot play H.264.

All output goes to `.ui-verify/fidelity/`, which git ignores:

- `fidelity-report.json` has one row per page, DPR, probe and cell.
- `<page>-dpr<n>/<probe>-real.png` is the frozen browser page.
- `<page>-dpr<n>/<probe>-replay.png` is the replay frame at the same offset.

After a change that makes a known gap pass, run `FIDELITY_UPDATE=1 bun run test:fidelity`. It rewrites `thresholds.json` from the run, so review the diff before committing it.

## How the gate works

1. Two loopback origins start. `127.0.0.1` serves the pages. `localhost` on a second port serves the same files with CORS headers and acts as a cross-origin host. Chart and animation libraries come from `node_modules`.
2. Each page loads in Chromium at DPR 1 and again at DPR 2, with `observeReplay` and its default options attached.
3. The page script runs interactions between probes. At each probe the gate freezes the page: the Playwright page clock stops timers and `requestAnimationFrame`, CDP `Animation.setPlaybackRate(0)` stops CSS and Web Animations, and videos pause. It then writes a `fidelity-probe` custom event with every cell's rectangle and takes two PNG screenshots at device scale.
4. Both origins stop. An rrweb `Replayer` renders the recording at each probe's timestamp. Its settings mirror the production renderers and are listed in `productionRenderOptions` in `test/fidelity/render.ts`, with the source line each one copies.
5. pixelmatch compares each cell (threshold 0.1, anti-aliasing ignored).

A cell passes when its diff ratio stays under the limit for its class:

| Class | Limit | Rule |
| --- | --- | --- |
| static | 0.5% | The frame at the probe offset must match. |
| temporal | 2% | The best frame from the probe offset and up to six earlier event timestamps in the last 250 ms counts. `lagMs` in the report says which one. |
| data | 0.5% | Same as static. The listed values must also appear in the recorded events. The report adds a `stream` row for this check. |

A cell's verdict for one DPR is `pass` only if every row passes. The gate fails when:

- a cell marked `pass` in `thresholds.json` fails,
- a cell marked `known-gap` passes (update `thresholds.json` so the gain is kept),
- a corpus cell is missing from `thresholds.json`, or an entry there has no cell,
- any control fails.

The four controls are:

- A cell that cannot render on the real page sets `data-fid-error` (the WebGL cells do this when the context is missing, lost, or draws no frames). Any such cell fails the run, because a blank real cell would match a blank replay.
- Two screenshots of a frozen page must be byte-identical. If they differ, the freeze leaks and every comparison on that page is noise.
- Each probe's recorded timestamp must be later than the previous one and its gap must stay within 250 ms of the wall-clock gap. This catches a recorder that read a faked `Date.now`.
- On the first canvas probe, the `static` cell must match, and hiding it inside the replay must make it fail. This proves the comparison can fail.

The renderer runs at DPR 1 as production does. On DPR 2 pages the gate scales the replay cell up by two with nearest-neighbour sampling before comparing, so text and thin lines show the loss.

## Reading the report

Each row in `fidelity-report.json` has these fields:

| Field | Meaning |
| --- | --- |
| `page`, `dpr`, `probe`, `cell` | Which comparison this is. |
| `class` | `static`, `temporal` or `data`. |
| `ratio` | Share of differing pixels in the cell, or `null` when no comparison was possible. |
| `lagMs` | For temporal cells, how far before the probe the best frame was. |
| `verdict` | `pass` or `fail`. |
| `reason` | Why a row failed: the diff, a missing probe marker after truncation, or values missing from the event stream. |

`cells` sums up each cell per DPR, and `controls` lists every control result. Start with `cells`, then open the PNG pair for any failing probe.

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
| toplayer | `dialog-modal` | `<dialog>` opened with `showModal()`, with a styled backdrop. |
| toplayer | `popover` | An element opened with `showPopover()`. |
| device | `color-scheme-dark` | `prefers-color-scheme: dark`. The page runs with a dark color scheme. |
| device | `viewport-resize` | A width media query that changes when the viewport shrinks between probes. |
| device | `device-pixel-ratio` | A `min-resolution: 2dppx` media query. |
| device | `hairline` | Half-pixel stripes and 11 px text, which only render sharply at DPR 2. |
| data | `input-text`, `input-password`, `textarea` | Typed values in text fields. |
| data | `input-checkbox`, `select` | A checked box and a chosen option. |
| data | `contenteditable` | Text typed into an editable element. |
| data | `rr-block`, `rr-mask`, `rr-ignore` | Elements with rrweb's block, mask and ignore classes. Their content must still show. |
| data | `data-replay-private`, `ph-no-capture` | Elements with other common privacy markers. Their content must still show. |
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
