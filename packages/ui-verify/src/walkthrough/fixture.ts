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
 * even after a failed test. The default directory is the test's output folder.
 */
export function withWalkthrough(base: typeof test) {
  return base.extend<{ walkthroughDir: string; walk: Walk }>({
    walkthroughDir: ["", { option: true }],
    walk: async ({ page, walkthroughDir }, use, testInfo) => {
      const dir = walkthroughDir || testInfo.outputPath("walkthrough");
      const theme = await loadTheme(dir);
      await fs.mkdir(dir, { recursive: true });
      const screencast = page.screencast;
      const size = testInfo.project.use.viewport ?? {
        width: theme.canvas.width,
        height: theme.canvas.height,
      };
      await screencast.start({
        path: path.join(dir, "capture.webm"),
        size,
        fps: theme.canvas.fps,
      });
      const markers: Marker[] = [];
      try {
        const t0 = performance.now();
        const mark = (marker: Omit<Marker, "tMs">) => {
          markers.push({ ...marker, tMs: Math.round(performance.now() - t0) });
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
            await screencast.showOverlay(keycapHtml(theme, label), {
              duration: PRESS_OVERLAY_MS,
            });
            mark({ kind: "press", label });
            await page.keyboard.press(keys);
          },
          async chapter(title, options = {}) {
            mark({ kind: "chapter", label: title });
            await screencast.showChapter(title, { description: options.description });
          },
          async title() {
            mark({ kind: "title", label: theme.title.heading });
            await screencast.showOverlay(titleCardHtml(theme), {
              duration: theme.title.durationMs,
            });
            await wait(theme.title.durationMs);
          },
          async hold(ms) {
            mark({ kind: "hold" });
            await wait(ms);
          },
        };
        await use(walk);
      } finally {
        await runAll([() => screencast.stop(), () => writeMarkers(dir, markers)]);
      }
    },
  });
}
