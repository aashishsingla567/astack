import type { Page } from "@playwright/test";

/**
 * How a cell is judged.
 * - static: the replay frame at the probe offset must match the real screenshot.
 * - temporal: the best match inside a bounded lag window before the probe counts.
 * - data: like static, and every listed value must also appear in the recorded event stream.
 */
export type CellClass = "static" | "temporal" | "data";

export interface CellSpec {
  name: string;
  class: CellClass;
  /** Text the event stream must contain (data cells). */
  values?: string[];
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

const timed = (count: number, settleMs: number): ProbeStep[] =>
  Array.from({ length: count }, (_, i) => ({ id: `p${i + 1}`, settleMs }));

const staticCell: CellSpec = { name: "static", class: "static" };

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
      { name: "echarts-canvas-animated", class: "temporal" },
      { name: "echarts-svg-static", class: "static" },
      { name: "echarts-svg-animated", class: "temporal" },
      { name: "lottie-svg", class: "temporal" },
      { name: "lottie-canvas", class: "temporal" },
    ],
    probes: timed(5, 700),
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
    cells: [staticCell, { name: "video-vp9", class: "temporal" }],
    probes: timed(5, 700),
  },
  {
    name: "assets",
    path: "/pages/assets.html",
    cells: [
      staticCell,
      { name: "font-local", class: "static" },
      { name: "font-remote", class: "static" },
      { name: "font-api", class: "static" },
      { name: "img-local", class: "static" },
      { name: "img-remote", class: "static" },
      { name: "img-query", class: "static" },
      { name: "img-data", class: "static" },
      { name: "img-blob", class: "static" },
      { name: "img-srcset", class: "static" },
      { name: "css-background", class: "static" },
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
      { name: "selection", class: "static" },
      { name: "element-scroll", class: "static" },
      { name: "page-scroll", class: "static" },
      { name: "sticky", class: "static" },
      { name: "fixed", class: "static" },
    ],
    probes: [
      { id: "p1-initial", settleMs: 400 },
      {
        id: "p2-hover",
        settleMs: 400,
        act: async (page) => {
          const { x, y } = await center(page, "#hoverCard");
          await page.mouse.move(x, y, { steps: 4 });
        },
      },
      {
        id: "p3-focus-select",
        settleMs: 400,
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
        settleMs: 400,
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
        settleMs: 500,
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
      { name: "device-pixel-ratio", class: "static" },
      { name: "hairline", class: "static" },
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
      { name: "input-text", class: "data", values: ["Ada Lovelace"] },
      { name: "input-password", class: "data", values: ["hunter2-secret"] },
      { name: "input-checkbox", class: "data", values: ['"isChecked":true'] },
      { name: "select", class: "data", values: ["Mango"] },
      { name: "textarea", class: "data", values: ["Line one"] },
      { name: "contenteditable", class: "data", values: ["Edited by hand"] },
      { name: "rr-block", class: "data", values: ["Block content 41"] },
      { name: "rr-mask", class: "data", values: ["Mask content 42"] },
      { name: "rr-ignore", class: "data", values: ["Ignore value 43"] },
      { name: "data-replay-private", class: "data", values: ["Private content 44"] },
      { name: "ph-no-capture", class: "data", values: ["Nocapture content 45"] },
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
        settleMs: 400,
        act: async (page) => {
          await page.locator("#checkbox").check();
          await page.locator("#select").selectOption("Mango");
        },
      },
      {
        id: "p4-free-text",
        settleMs: 400,
        act: async (page) => {
          await page.locator("#textarea").pressSequentially("Line one");
          await page.locator("#editable").click();
          await page.keyboard.type("Edited by hand");
          await page.locator("#ignored").pressSequentially("Ignore value 43");
        },
      },
      {
        id: "p5-blurred",
        settleMs: 400,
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
      { name: "nav-first", class: "static" },
      { name: "nav-second", class: "static" },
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
