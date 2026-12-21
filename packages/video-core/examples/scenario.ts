// Records the app at --url: its landing page, then a Tab press. From the package folder:
//   bun src/main.ts record --url <URL> --scenario examples/scenario.ts --dir <dir>
// Use synthetic data only: recordings are not masked.
import type { Scenario } from "video-core";

const scenario: Scenario = async ({ page, walk }) => {
  await page.goto("/");
  await walk.step("title", () => walk.title());
  await walk.step("landing", async () => {
    await walk.chapter("Landing page");
    await walk.hold(1500);
  });
  await walk.step("keyboard", async () => {
    await walk.chapter("Keyboard");
    await walk.press("Tab", { note: "Focus the first control" });
  });
};

export default scenario;
