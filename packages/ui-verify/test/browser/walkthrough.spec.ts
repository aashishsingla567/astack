import { test as base, expect } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJSON } from "../../src/core.ts";
import { buildWalkthrough } from "../../src/walkthrough/build.ts";
import { withWalkthrough } from "../../src/walkthrough/fixture.ts";
import { verifyWalkthrough } from "../../src/walkthrough/verify.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-walkthrough-"));
const test = withWalkthrough(base);
test.use({ walkthroughDir: dir });

test.describe("walkthrough", () => {
  test.describe.configure({ mode: "serial" });
  test.afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  test("records a three-cue walkthrough", async ({ page, walk }) => {
    await page.setContent('<main><h1>Demo</h1><button>Save</button><input aria-label="Name"></main>');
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
});
