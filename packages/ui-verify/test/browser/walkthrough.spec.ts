import { test as base, expect } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { command, writeJSON } from "../../src/core.ts";
import { buildWalkthrough } from "../../src/walkthrough/build.ts";
import { withWalkthrough } from "../../src/walkthrough/fixture.ts";
import { readMarkers } from "../../src/walkthrough/markers.ts";
import { loadTheme } from "../../src/walkthrough/theme.ts";
import { verifyWalkthrough } from "../../src/walkthrough/verify.ts";

// A fixed folder under the Playwright output directory, so collection creates nothing in tmp.
const dir = path.join(os.tmpdir(), "ui-verify-browser-tests", "walkthrough");
const test = withWalkthrough(base);
test.use({ walkthroughDir: dir });

test.describe("walkthrough", () => {
  test.describe.configure({ mode: "serial" });
  test.afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  test("records a three-cue walkthrough", async ({ page, walk }) => {
    await page.setContent(
      '<body style="margin:0;background:#ff0000"><main><h1>Demo</h1><button>Save</button><input aria-label="Name"></main></body>',
    );
    await walk.hold(600);
    await walk.step("paint", () =>
      page.evaluate(() => {
        document.body.style.background = "#0000ff";
      }),
    );
    // The title card covers the page, so the blue frame needs time on screen first.
    await walk.hold(600);
    await walk.step("title", () => walk.title());
    await walk.step("save", () => page.getByRole("button", { name: "Save" }).click());
    await walk.step("name", async () => {
      await walk.chapter("Keyboard");
      await page.getByLabel("Name").focus();
      await walk.press("Tab");
    });
  });

  test("builds and verifies the recording at full level", async () => {
    await writeJSON(path.join(dir, "script.json"), {
      title: "Walkthrough check",
      cues: [
        { id: "intro", step: "title", say: "Welcome to the demo." },
        { id: "save", step: "save", say: "Save the account." },
        { id: "name", step: "name", say: "Type a name." },
      ],
    });
    await buildWalkthrough(dir, { kind: "silent" });
    const results = await verifyWalkthrough(dir, "full");
    expect(results.filter((r) => !r.ok)).toEqual([]);
    await fs.access(path.join(dir, "out", "walkthrough-check.mp4"));
    await fs.access(path.join(dir, "out", "walkthrough-check.srt"));
    await fs.access(path.join(dir, "out", "poster.png"));
    await fs.access(path.join(dir, "out", "contact-sheet.png"));
  });

  test("the paint marker lands on the frame where the page turns blue", async ({}, testInfo) => {
    const begin = (await readMarkers(dir)).find((m) => m.kind === "step-begin" && m.id === "paint");
    if (begin === undefined) throw new Error("markers.json has no step-begin for paint");
    const fps = (await loadTheme(dir)).canvas.fps;
    const frameMs = 1000 / fps;
    const rgb = testInfo.outputPath("colour.rgb");
    await command([
      "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
      "-i", path.join(dir, "capture.webm"),
      "-vf", `fps=${fps},format=rgb24,crop=1:1:0:0`,
      "-f", "rawvideo", "-pix_fmt", "rgb24", rgb,
    ]);
    const pixels = await fs.readFile(rgb);
    // The top-left pixel of the output frame at `ms`, on the same frame grid the EDL uses.
    const colourAt = (ms: number) => {
      const at = Math.round(ms / frameMs) * 3;
      return { r: pixels[at] ?? 0, g: pixels[at + 1] ?? 0, b: pixels[at + 2] ?? 0 };
    };
    const name = ({ r, g, b }: { r: number; g: number; b: number }) =>
      r > 200 && b < 60 ? "red" : b > 200 && r < 60 ? "blue" : `rgb(${r},${g},${b})`;
    expect(name(colourAt(begin.tMs - frameMs))).toBe("red");
    expect(name(colourAt(begin.tMs + frameMs))).toBe("blue");
  });
});
