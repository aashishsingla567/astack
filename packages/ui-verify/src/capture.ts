// Uses Playwright's native context recording and tracing; no second browser driver.
// Pass the project's test object so module/version resolution stays project-owned.
import type {
  BrowserContext,
  BrowserContextOptions,
  Page,
  PlaywrightTestOptions,
  Video,
  test,
} from "@playwright/test";

export interface Evidence {
  page(options?: { storageState?: BrowserContextOptions["storageState"] }): Promise<Page>;
  stop(page: Page): Promise<void>;
}

interface OwnedContextEntry {
  index: number;
  context: BrowserContext;
  pages: Page[];
  closed: boolean;
}

function isTraceActive(trace: PlaywrightTestOptions["trace"] | undefined): boolean {
  if (!trace || trace === "off") return false;
  return typeof trace === "string" ? true : trace.mode !== "off";
}

async function runAllRethrowFirst(tasks: Array<() => Promise<void>>): Promise<void> {
  let firstError: unknown;
  let hasError = false;
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
  }
  if (hasError) throw firstError;
}

/** Extends a project's Playwright `test` instance with scoped `evidence` capture. */
export function withEvidence(base: typeof test) {
  return base.extend<{ evidence: Evidence }>({
    evidence: async ({ browser, context, trace }, use, testInfo) => {
      const options = testInfo.project.use;
      if (isTraceActive(trace) || isTraceActive(options.trace)) {
        throw new Error(
          'withEvidence requires scoped capture (set captureMode to "scoped" and Playwright trace to "off")',
        );
      }
      const owned = new Map<Page, OwnedContextEntry>();
      const size = options.viewport ?? { width: 1280, height: 800 };

      async function stop(page: Page) {
        const entry = owned.get(page);
        if (!entry || entry.closed) return;
        entry.closed = true;
        const videos = entry.pages.map((p) => p.video()).filter((v): v is Video => v !== null);
        const tracePath = testInfo.outputPath(`trace-${entry.index}.zip`);
        await runAllRethrowFirst([
          () => entry.context.tracing.stop({ path: tracePath }),
          () => entry.context.close(),
        ]);
        for (const video of videos) {
          await testInfo.attach("video", { path: await video.path(), contentType: "video/webm" });
        }
        await testInfo.attach("trace", { path: tracePath, contentType: "application/zip" });
      }

      try {
        await use({
          async page(pageOptions: { storageState?: BrowserContextOptions["storageState"] } = {}) {
            if (Object.keys(pageOptions).some((k) => k !== "storageState")) {
              throw new Error("Scoped capture accepts only explicit fixture storageState");
            }
            const index = owned.size + 1;
            // recordVideo.showActions drives Playwright's page.screencast recorder and preserves closed popup videos.
            const captured = await browser.newContext({
              baseURL: options.baseURL,
              viewport: size,
              storageState: pageOptions.storageState ?? (await context.storageState()),
              recordVideo: {
                dir: testInfo.outputPath("capture"),
                size,
                showActions: { position: "top-right" },
              },
              ignoreHTTPSErrors: false,
            });
            try {
              const pages: Page[] = [];
              captured.on("page", (p: Page) => pages.push(p));
              await captured.tracing.start({
                screenshots: true,
                snapshots: { dom: true, aria: true, screen: true },
                sources: false,
              });
              const page = await captured.newPage();
              if (!pages.includes(page)) pages.push(page);
              owned.set(page, { index, context: captured, pages, closed: false });
              return page;
            } catch (error) {
              await captured.close();
              throw error;
            }
          },
          stop,
        });
      } finally {
        await runAllRethrowFirst([...owned.keys()].map((page) => () => stop(page)));
      }
    },
  });
}
