// Uses Playwright's native context recording; no second browser driver.
// Pass the project's test object so module/version resolution stays project-owned.
import fs from "node:fs/promises";
import { observeReplay, replayConfig } from "./replay.ts";
import type {
  BrowserContext,
  BrowserContextOptions,
  Page,
  Video,
  test,
} from "@playwright/test";
import { isRecord, parseIdentity, type Recording, type ReplayOptions } from "./types.ts";

export interface Evidence {
  page(options?: { storageState?: BrowserContextOptions["storageState"] }): Promise<Page>;
  stop(page: Page): Promise<void>;
}

interface OwnedContextEntry {
  context: BrowserContext;
  pages: Page[];
  closed: boolean;
  collectReplay: (() => Promise<Recording>) | null;
}

/** Extends a project's Playwright `test` instance with scoped `evidence` capture. */
export function withEvidence(
  base: typeof test,
  { replay, nativeVideo }: { replay?: ReplayOptions; nativeVideo?: boolean } = {},
) {
  return base.extend<{ evidence: Evidence }>({
    evidence: async ({ browser, context }, use, testInfo) => {
      const owned = new Map<Page, OwnedContextEntry>();
      const options = testInfo.project.use;
      const size = options.viewport ?? { width: 1280, height: 800 };
      const rawReplay: unknown =
        replay ??
        (process.env.UI_VERIFY_REPLAY_CONFIG
          ? JSON.parse(process.env.UI_VERIFY_REPLAY_CONFIG)
          : undefined);
      const replayOptions = replayConfig(rawReplay) ?? undefined;
      // The replay is the recording; its video is rendered from it. Native video is an explicit opt-in without rrweb.
      const recordVideo =
        !replayOptions && (nativeVideo ?? process.env.UI_VERIFY_NATIVE_VIDEO === "1");
      const receipts: Recording[] = [];

      async function stop(page: Page) {
        const entry = owned.get(page);
        if (!entry || entry.closed) return;
        entry.closed = true;
        const videos = entry.pages.map((p) => p.video()).filter((v): v is Video => v !== null);
        if (entry.collectReplay) receipts.push(await entry.collectReplay());
        await entry.context.close();
        for (const video of videos) {
          await testInfo.attach("video", { path: await video.path(), contentType: "video/webm" });
        }
      }

      try {
        await use({
          async page(pageOptions: { storageState?: BrowserContextOptions["storageState"] } = {}) {
            if (Object.keys(pageOptions).some((k) => k !== "storageState")) {
              throw new Error("Scoped capture accepts only explicit fixture storageState");
            }
            const captured = await browser.newContext({
              baseURL: options.baseURL,
              viewport: size,
              storageState: pageOptions.storageState ?? (await context.storageState()),
              ...(recordVideo
                ? { recordVideo: { dir: testInfo.outputPath("capture"), size } }
                : {}),
              ignoreHTTPSErrors: false,
            });
            const pages: Page[] = [];
            captured.on("page", (p: Page) => pages.push(p));
            const rawIdentity: unknown = process.env.UI_VERIFY_TESTED_IDENTITY
              ? JSON.parse(process.env.UI_VERIFY_TESTED_IDENTITY)
              : undefined;
            const hasIdentity =
              rawIdentity !== undefined &&
              (!isRecord(rawIdentity) || Object.keys(rawIdentity).length > 0);
            const collectReplay = replayOptions
              ? await observeReplay(captured, testInfo, replayOptions, {
                  head: process.env.UI_VERIFY_TESTED_HEAD,
                  testedIdentity: hasIdentity ? parseIdentity(rawIdentity) : undefined,
                  contextId: `context-${owned.size + 1}`,
                })
              : null;
            const page = await captured.newPage();
            owned.set(page, { context: captured, pages, closed: false, collectReplay });
            return page;
          },
          stop,
        });
      } finally {
        for (const page of owned.keys()) await stop(page);
        if (replayOptions) {
          const receiptPath = testInfo.outputPath("rrweb-replay.json");
          await fs.writeFile(receiptPath, JSON.stringify(receipts), { mode: 0o600 });
          await testInfo.attach("rrweb-replay", {
            path: receiptPath,
            contentType: "application/json",
          });
        }
      }
    },
  });
}
