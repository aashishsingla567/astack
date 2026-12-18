import fs from "node:fs/promises";
import path from "node:path";
import type { test } from "@playwright/test";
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

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Extends the project's Playwright `test` with a `walk` fixture. It records the test page with
 * page.screencast into `<walkthroughDir>/capture.webm` and writes `markers.json` at teardown,
 * even after a failed test.
 *
 * `walkthroughDir` defaults to the `WALKTHROUGH_DIR` environment variable when it is set, and
 * otherwise to the `walkthrough` folder in the test's output. Put `theme.json` and `script.json`
 * in that directory: the theme is read while recording, and `build` reads the script.
 */
export function withWalkthrough(base: typeof test) {
  return base.extend<{ walkthroughDir: string; walk: Walk }>({
    walkthroughDir: [process.env.WALKTHROUGH_DIR ?? "", { option: true }],
    walk: async ({ page, walkthroughDir }, use, testInfo) => {
      const dir = walkthroughDir || testInfo.outputPath("walkthrough");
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
              return await base.step(id, body);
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
        await use(walk);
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
    },
  });
}
