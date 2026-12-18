import type { Page } from "@playwright/test";

/**
 * How a cell is judged.
 * - static: the replay frame at the probe offset must match the real screenshot.
 * - temporal: the best match inside a one-frame lag window before the probe counts.
 * - data: like static with strict text matching, and the recorded rrweb data under the
 *   cell must carry every `stream` value.
 * - pointer: no DOM element; the replay cursor must sit where the real pointer was.
 *
 * Pixels are compared over the cell's `[data-fid-target]` element when it has one, so a
 * label, border or background cannot dilute a difference in the content.
 */
export type CellClass = "static" | "temporal" | "data" | "pointer";

/** A fact the rrweb events under the cell's nodes must contain. Custom markers never count. */
export type StreamCheck =
  /** Text in the full snapshot, a text mutation, an added text node or an Input event. */
  | { kind: "text"; value: string }
  /** An rrweb Input event on a node inside the cell carries exactly this value. */
  | { kind: "input"; value: string }
  /** An rrweb Input event on a node inside the cell checks it. */
  | { kind: "checked" };

export interface CellSpec {
  name: string;
  class: CellClass;
  stream?: StreamCheck[];
  /** DPRs at which the cell can differ at all; at other DPRs it reports n/a. */
  dprs?: readonly number[];
  /** A static cell whose content is text, compared with the strict text settings. */
  text?: boolean;
  /** Real-time playback cannot freeze to one phase across runs, so failing rows keep the cell ceiling. */
  realTime?: boolean;
}

export interface ProbeStep {
  id: string;
  /** Interaction run before the probe. */
  act?: (page: Page) => Promise<void>;
  /** Real milliseconds to let the page run after `act` and before freezing it. */
  settleMs: number;
}

export interface PageSpec {
  name: string;
  path: string;
  cells: CellSpec[];
  probes: ProbeStep[];
  colorScheme?: "light" | "dark";
}

const timed = (count: number, settleMs: number, firstSettleMs = settleMs): ProbeStep[] =>
  Array.from({ length: count }, (_, i) => ({ id: `p${i + 1}`, settleMs: i === 0 ? firstSettleMs : settleMs }));

const staticCell: CellSpec = { name: "static", class: "static" };
/** Compares the replay cursor with the real pointer on every probe after the mouse moved. */
const pointerCell: CellSpec = { name: "cursor-position", class: "pointer" };

/**
 * Settle after a mouse action. Production samples mousemove every 100 ms and rrweb flushes
 * the batched positions 500 ms later, so a shorter settle probes before the move is recorded.
 */
export const mouseSettleMs = 700;

/** Gives the animated charts on pages/charts.html their next data set. */
async function updateCharts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const update: unknown = Reflect.get(window, "fidelityUpdateCharts");
    if (typeof update !== "function") throw new Error("charts page has no fidelityUpdateCharts");
    Reflect.apply(update, window, []);
  });
}

async function center(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} has no layout box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export const corpus: PageSpec[] = [
  {
    name: "canvas",
    path: "/pages/canvas.html",
    cells: [
      staticCell,
      { name: "raf-2d", class: "temporal" },
      { name: "webgl-preserve", class: "temporal" },
      { name: "webgl-default", class: "temporal" },
      { name: "canvas-shadow", class: "static" },
      { name: "canvas-iframe", class: "static" },
    ],
    probes: timed(5, 700),
  },
  {
    name: "charts",
    path: "/pages/charts.html",
    cells: [
      staticCell,
      { name: "echarts-canvas-static", class: "static" },
      // Measures settled post-update bars after fidelityUpdateCharts() finishes (not mid-update frames).
      { name: "echarts-canvas-animated", class: "temporal" },
      { name: "echarts-svg-static", class: "static" },
      // Measures settled post-update bars after fidelityUpdateCharts() finishes (not mid-update frames).
      { name: "echarts-svg-animated", class: "temporal" },
      { name: "lottie-svg", class: "temporal" },
      { name: "lottie-canvas", class: "temporal" },
    ],
    // Every probe lands after the echarts animation it follows has ended, so host speed
    // cannot move a bar: p1 waits 2 s for the 1 s initial animation, and each later probe
    // starts a 300 ms update and waits 900 ms (pages/charts.html). Probing mid-update is
    // non-deterministic across runs even inside the 33 ms lag window; frame-by-frame
    // mutation replay is covered by motion/raf-style and stream/svg-stream instead.
    probes: timed(5, 900, 2000).map((step, i) => (i === 0 ? step : { ...step, act: updateCharts })),
  },
  {
    name: "motion",
    path: "/pages/motion.html",
    cells: [
      staticCell,
      { name: "css-finite", class: "temporal" },
      { name: "css-infinite", class: "temporal" },
      { name: "css-transition", class: "temporal" },
      { name: "waapi", class: "temporal" },
      { name: "raf-style", class: "temporal" },
    ],
    probes: timed(5, 600),
  },
  {
    name: "stream",
    path: "/pages/stream.html",
    cells: [staticCell, { name: "svg-stream", class: "temporal" }],
    probes: timed(5, 900),
  },
  {
    name: "media",
    path: "/pages/media.html",
    cells: [staticCell, { name: "video-vp9", class: "temporal", realTime: true }],
    probes: timed(5, 700),
  },
  {
    name: "assets",
    path: "/pages/assets.html",
    cells: [
      staticCell,
      { name: "font-local", class: "static", text: true },
      { name: "font-remote", class: "static", text: true },
      { name: "font-api", class: "static", text: true },
      { name: "img-local", class: "static" },
      { name: "img-remote", class: "static" },
      { name: "img-query", class: "static" },
      { name: "img-data", class: "static" },
      { name: "img-blob", class: "static" },
      { name: "img-srcset", class: "static" },
      { name: "css-background", class: "static" },
      { name: "css-data-url", class: "static" },
    ],
    probes: timed(3, 600),
  },
  {
    name: "structure",
    path: "/pages/structure.html",
    cells: [
      staticCell,
      { name: "iframe-same-origin", class: "static" },
      { name: "iframe-cross-origin", class: "static" },
      { name: "shadow-open", class: "static" },
      { name: "shadow-closed", class: "static" },
      { name: "adopted-stylesheet", class: "static" },
      { name: "insert-rule", class: "static" },
      { name: "custom-element", class: "static" },
      { name: "details-open", class: "static" },
    ],
    probes: timed(3, 600),
  },
  {
    name: "state",
    path: "/pages/state.html",
    cells: [
      staticCell,
      { name: "hover", class: "static" },
      { name: "focus-visible", class: "static" },
      { name: "active", class: "static" },
      { name: "selection", class: "static", text: true },
      { name: "element-scroll", class: "static" },
      { name: "page-scroll", class: "static" },
      { name: "sticky", class: "static" },
      { name: "fixed", class: "static" },
      pointerCell,
    ],
    probes: [
      { id: "p1-initial", settleMs: 400 },
      {
        id: "p2-hover",
        settleMs: mouseSettleMs,
        act: async (page) => {
          const { x, y } = await center(page, "#hoverCard");
          await page.mouse.move(x, y, { steps: 4 });
        },
      },
      {
        id: "p3-focus-select",
        settleMs: mouseSettleMs,
        act: async (page) => {
          await page.mouse.move(5, 300);
          await page.keyboard.press("Tab");
          await page.evaluate(() => {
            const text = document.getElementById("selectText")?.firstChild;
            const selection = window.getSelection();
            if (!text || !selection) throw new Error("selection target missing");
            const range = document.createRange();
            range.setStart(text, 0);
            range.setEnd(text, 14);
            selection.removeAllRanges();
            selection.addRange(range);
          });
        },
      },
      {
        id: "p4-active-element-scroll",
        settleMs: mouseSettleMs,
        act: async (page) => {
          const scroller = await center(page, "#scroller");
          await page.mouse.move(scroller.x, scroller.y);
          await page.mouse.wheel(0, 240);
          const button = await center(page, "#activeButton");
          await page.mouse.move(button.x, button.y, { steps: 3 });
          await page.mouse.down();
        },
      },
      {
        id: "p5-page-scroll",
        settleMs: mouseSettleMs,
        act: async (page) => {
          await page.mouse.up();
          await page.mouse.move(5, 300);
          await page.mouse.wheel(0, 600);
        },
      },
    ],
  },
  {
    name: "toplayer",
    path: "/pages/toplayer.html",
    cells: [
      staticCell,
      { name: "dialog-modal", class: "static" },
      { name: "popover", class: "static" },
    ],
    probes: [
      { id: "p1-initial", settleMs: 300 },
      {
        id: "p2-dialog",
        settleMs: 400,
        act: (page) =>
          page.evaluate(() => {
            const dialog = document.getElementById("dialog");
            if (!(dialog instanceof HTMLDialogElement)) throw new Error("dialog missing");
            dialog.showModal();
          }),
      },
      {
        id: "p3-popover",
        settleMs: 400,
        act: (page) =>
          page.evaluate(() => {
            const dialog = document.getElementById("dialog");
            if (!(dialog instanceof HTMLDialogElement)) throw new Error("dialog missing");
            dialog.close();
            document.getElementById("popover")?.showPopover();
          }),
      },
      {
        id: "p4-closed",
        settleMs: 400,
        act: (page) =>
          page.evaluate(() => {
            document.getElementById("popover")?.hidePopover();
          }),
      },
    ],
  },
  {
    name: "device",
    path: "/pages/device.html",
    colorScheme: "dark",
    cells: [
      staticCell,
      { name: "color-scheme-dark", class: "static" },
      { name: "viewport-resize", class: "static" },
      { name: "device-pixel-ratio", class: "static", dprs: [2] },
      { name: "hairline", class: "static", text: true, dprs: [2] },
    ],
    probes: [
      { id: "p1-wide", settleMs: 300 },
      { id: "p2-wide", settleMs: 300 },
      {
        id: "p3-narrow",
        settleMs: 500,
        act: (page) => page.setViewportSize({ width: 860, height: 720 }),
      },
      { id: "p4-narrow", settleMs: 300 },
    ],
  },
  {
    name: "data",
    path: "/pages/data.html",
    cells: [
      staticCell,
      { name: "input-text", class: "data", stream: [{ kind: "input", value: "Ada Lovelace" }] },
      { name: "input-password", class: "data", stream: [{ kind: "input", value: "hunter2-secret" }] },
      { name: "input-checkbox", class: "data", stream: [{ kind: "checked" }] },
      { name: "select", class: "data", stream: [{ kind: "input", value: "Mango" }] },
      { name: "textarea", class: "data", stream: [{ kind: "input", value: "Line one" }] },
      { name: "contenteditable", class: "data", stream: [{ kind: "text", value: "Edited by hand" }] },
      { name: "rr-block", class: "data", stream: [{ kind: "text", value: "Block content 41" }] },
      { name: "rr-mask", class: "data", stream: [{ kind: "text", value: "Mask content 42" }] },
      { name: "rr-ignore", class: "data", stream: [{ kind: "input", value: "Ignore value 43" }] },
      { name: "data-replay-private", class: "data", stream: [{ kind: "text", value: "Private content 44" }] },
      { name: "data-replay-block", class: "data", stream: [{ kind: "text", value: "Replay block 46" }] },
      // An app-convention marker that production does not treat as private. It must show.
      { name: "ph-no-capture", class: "data", stream: [{ kind: "text", value: "Nocapture content 45" }] },
      pointerCell,
    ],
    probes: [
      { id: "p1-empty", settleMs: 300 },
      {
        id: "p2-text",
        settleMs: 400,
        act: async (page) => {
          await page.locator("#text").pressSequentially("Ada Lovelace");
          await page.locator("#password").pressSequentially("hunter2-secret");
        },
      },
      {
        id: "p3-choices",
        settleMs: mouseSettleMs,
        act: async (page) => {
          await page.locator("#checkbox").check();
          await page.locator("#select").selectOption("Mango");
        },
      },
      {
        id: "p4-free-text",
        settleMs: mouseSettleMs,
        act: async (page) => {
          await page.locator("#textarea").pressSequentially("Line one");
          await page.locator("#editable").click();
          await page.keyboard.type("Edited by hand");
          await page.locator("#ignored").pressSequentially("Ignore value 43");
        },
      },
      {
        id: "p5-blurred",
        settleMs: mouseSettleMs,
        act: async (page) => {
          await page.mouse.click(5, 5);
        },
      },
    ],
  },
  {
    name: "navigation",
    path: "/pages/nav-first.html",
    cells: [
      staticCell,
      { name: "nav-first", class: "static", text: true },
      { name: "nav-second", class: "static", text: true },
    ],
    probes: [
      { id: "p1-first", settleMs: 300 },
      { id: "p2-first", settleMs: 300 },
      {
        id: "p3-second",
        settleMs: 500,
        act: async (page) => {
          await Promise.all([page.waitForURL("**/nav-second.html"), page.locator("#next").click()]);
          await page.waitForLoadState("load");
        },
      },
      { id: "p4-second", settleMs: 300 },
    ],
  },
];
