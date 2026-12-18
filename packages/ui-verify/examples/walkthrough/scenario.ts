// Records the app at --url: its landing page, then a Tab press. From the package folder:
//   bun src/cli.ts walkthrough record --url <URL> --scenario examples/walkthrough/scenario.ts --dir <dir>
// Use synthetic data only: recordings are not masked.
import type { Scenario } from "ui-verify/walkthrough";

const scenario: Scenario = async ({ page, walk }) => {
  await page.goto("/");
  await walk.step("title", () => walk.title());
  await walk.step("landing", async () => {
    await walk.chapter("Landing page");
    await walk.hold(1500);
  });
  await walk.step("keyboard", async () => {
    await walk.chapter("Keyboard");
    await walk.press("Tab");
  });
};

export default scenario;
