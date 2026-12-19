import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { command, writeJSON } from "../../src/core.ts";
import { readMarkers } from "../../src/walkthrough/markers.ts";
import { loadTheme } from "../../src/walkthrough/theme.ts";

// The CLI runs under Bun, as it does when installed, so `bun` must be on PATH.
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const app =
  '<!doctype html><html lang="en"><body style="margin:0;background:#ff0000"><main><h1>Demo</h1><button>Save</button><input aria-label="Name"></main></body></html>';
// A scenario in the form a project writes, kept outside the package.
const scenarioSource = `import type { Scenario } from "ui-verify/walkthrough";

const scenario: Scenario = async ({ page, walk }) => {
  await page.goto("/");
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
};

export default scenario;
`;

test.describe("walkthrough", () => {
  test.describe.configure({ mode: "serial" });
  // A fixed folder under the OS temp directory, so collection creates nothing in the package.
  const root = path.join(os.tmpdir(), "ui-verify-browser-tests", "walkthrough");
  const dir = path.join(root, "recording");
  const scenario = path.join(root, "scenario.ts");
  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(app);
  });
  let url = "";

  test.beforeAll(async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(scenario, scenarioSource);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("The static server has no TCP port");
    }
    url = `http://127.0.0.1:${address.port}`;
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(root, { recursive: true, force: true });
  });

  test("records the scenario with the record CLI", async () => {
    await command([
      "bun", cli, "walkthrough", "record", "--url", url, "--scenario", scenario, "--dir", dir,
    ]);
  });

  test("a failing scenario exits 1 and prints Playwright's output", async () => {
    const failing = path.join(root, "failing.ts");
    await fs.writeFile(failing, 'export default async () => { throw new Error("scripted failure"); };\n');
    const failed = await command(
      ["bun", cli, "walkthrough", "record", "--url", url, "--scenario", failing, "--dir", path.join(root, "failing")],
      { allowFailure: true },
    );
    expect(failed.code, failed.stdout).toBe(1);
    expect(failed.stdout).toContain("scripted failure");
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
    await command(["bun", cli, "walkthrough", "build", "--dir", dir]);
    const verified = await command(
      ["bun", cli, "walkthrough", "verify", "--dir", dir, "--level", "full"],
      { allowFailure: true },
    );
    expect(verified.code, verified.stdout).toBe(0);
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
    // Playwright's recorder converts frames to a constant rate with ffmpeg, which can move a frame
    // by up to about one frame, so the check allows two frames either side of the marker.
    expect(name(colourAt(begin.tMs - 2 * frameMs))).toBe("red");
    expect(name(colourAt(begin.tMs + 2 * frameMs))).toBe("blue");
  });
});
