// Walkthrough example for the fixture app. Start the server, then record and build:
//   node examples/fixture/server.ts 4173
//   cp examples/fixture/walkthrough/script.json <dir outside the repo>/
//   FIXTURE_URL=http://127.0.0.1:4173 WALKTHROUGH_DIR=<dir> playwright test -c examples/fixture/walkthrough
//   ui-verify walkthrough build --dir <dir> && ui-verify walkthrough verify --dir <dir>
import { test as base, expect } from "@playwright/test";
import { withWalkthrough } from "@aashishsingla567/ui-verify/walkthrough";

const test = withWalkthrough(base);
test.use({ walkthroughDir: process.env.WALKTHROUGH_DIR ?? "" });

test("fixture account form walkthrough", async ({ page, walk }) => {
  await walk.step("title", () => walk.title());
  await page.goto("/");
  await walk.step("save", async () => {
    await page.getByLabel("Account name").fill("Demo");
    await page.getByRole("button", { name: "Save account" }).click();
    await expect(page.locator("output")).toHaveText("Saved Demo amount 42");
  });
  await walk.step("keyboard", async () => {
    await walk.chapter("Keyboard");
    await page.getByLabel("Amount").focus();
    await walk.press("Enter");
  });
});
