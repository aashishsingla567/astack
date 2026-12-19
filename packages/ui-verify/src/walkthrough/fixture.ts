import fs from "node:fs/promises";
import path from "node:path";
import { test, type expect, type Page } from "@playwright/test";
import { runAll } from "../core.ts";
import { writeMarkers, type Marker } from "./markers.ts";
import { keycapHtml, loadTheme, titleCardHtml } from "./theme.ts";

const PRESS_OVERLAY_MS = 1200;

export interface Walk {
  /** Wraps `test.step` and records the step's begin and end. */
  step<T>(id: string, body: () => T | Promise<T>): Promise<T>;
  /** Shows a keycap for the key press, then presses the key. */
  press(keys: string, options?: { display?: string }): Promise<void>;
  chapter(title: string, options?: { description?: string }): Promise<void>;
  /** Shows the theme title card for its configured duration. */
  title(): Promise<void>;
  hold(ms: number): Promise<void>;
}

/** A scenario is a module whose default export drives the page while the walkthrough records. */
export type Scenario = (args: { page: Page; walk: Walk; expect: typeof expect }) => Promise<void>;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Records `page` with page.screencast into `<dir>/capture.webm` while `run` drives it through
 * `walk`, and writes `markers.json` when `run` ends, even after a failure. The theme is read from
 * `theme.json` in `dir`. Internal: `walkthrough record` is the only caller.
 */
export async function withWalk(options: {
  page: Page;
  dir: string;
  run: (walk: Walk) => Promise<void>;
}): Promise<void> {
  const { page, dir, run } = options;
  const theme = await loadTheme(dir);
  await fs.mkdir(dir, { recursive: true });
  const screencast = page.screencast;
  const size = page.viewportSize() ?? { width: theme.canvas.width, height: theme.canvas.height };
  // Frame timestamps and Date.now() are both epoch milliseconds on the browser's wall clock.
  // ffmpeg makes the first delivered frame time zero, so marks are measured from that frame.
  let firstFrameMs: number | undefined;
  const startedMs = Date.now();
  await screencast.start({
    path: path.join(dir, "capture.webm"),
    size,
    fps: theme.canvas.fps,
    onFrame: ({ timestamp }) => {
      firstFrameMs ??= timestamp;
    },
  });
  const marks: Array<{ marker: Omit<Marker, "tMs">; atMs: number }> = [];
  try {
    const mark = (marker: Omit<Marker, "tMs">) => {
      marks.push({ marker, atMs: Date.now() });
    };
    await screencast.showActions({
      cursor: theme.cursor.visible ? "pointer" : "none",
      style: { highlight: `outline: 3px solid ${theme.colors.accent}` },
    });
    page.on("pageerror", (error) => mark({ kind: "error", label: error.message }));
    page.on("console", (message) => {
      if (message.type() === "error") mark({ kind: "error", label: message.text() });
    });
    const walk: Walk = {
      async step(id, body) {
        mark({ kind: "step-begin", id });
        try {
          return await test.step(id, body);
        } finally {
          mark({ kind: "step-end", id });
        }
      },
      async press(keys, options = {}) {
        const label = options.display ?? keys;
        const keycap = await screencast.showOverlay(keycapHtml(theme, label));
        mark({ kind: "press", label });
        await page.keyboard.press(keys);
        await wait(PRESS_OVERLAY_MS);
        await keycap.dispose();
      },
      async chapter(title, options = {}) {
        mark({ kind: "chapter", label: title });
        await screencast.showChapter(title, { description: options.description });
      },
      async title() {
        mark({ kind: "title", label: theme.title.heading });
        const card = await screencast.showOverlay(titleCardHtml(theme));
        await wait(theme.title.durationMs);
        await card.dispose();
      },
      async hold(ms) {
        mark({ kind: "hold" });
        await wait(ms);
      },
    };
    await run(walk);
  } finally {
    await runAll(
      [
        () => screencast.stop(),
        () =>
          // Marks before the first frame sit at zero, where the video starts.
          writeMarkers(
            dir,
            marks.map(({ marker, atMs }) => ({
              ...marker,
              tMs: Math.max(0, Math.round(atMs - (firstFrameMs ?? startedMs))),
            })),
          ),
      ],
      "Walkthrough teardown failed",
    );
  }
}
