// Uses Playwright's native context recording; no second browser driver.
// Pass the project's test object so module/version resolution stays project-owned.
import fs from "node:fs/promises";
import { openBundleWriter, type BundleWriter } from "./bundle.ts";
import assets from "./replay-assets.ts";
import { observeReplay, replayConfig } from "./replay.ts";
import type { BrowserContext, BrowserContextOptions, Page, test } from "@playwright/test";
import { isRecord, parseIdentity, type Recording, type ReplayOptions } from "./types.ts";

export interface Evidence {
  page(options?: { storageState?: BrowserContextOptions["storageState"] }): Promise<Page>;
  stop(page: Page): Promise<void>;
}

interface OwnedContextEntry {
  context: BrowserContext;
  closed: boolean;
  collectReplay: () => Promise<Recording>;
}

/** Extends a project's Playwright `test` instance with scoped `evidence` capture via rrweb replay. */
export function withEvidence(
  base: typeof test,
  { replay }: { replay?: ReplayOptions } = {},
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
      const replayOptions = replayConfig(rawReplay ?? { provider: "rrweb" });
      if (!replayOptions) {
        throw new Error("Replay configuration is required for page evidence");
      }
      const maxBytes = replayOptions.maxBytes;

      const rawIdentity: unknown = process.env.UI_VERIFY_TESTED_IDENTITY
        ? JSON.parse(process.env.UI_VERIFY_TESTED_IDENTITY)
        : undefined;
      const hasIdentity =
        rawIdentity !== undefined &&
        (!isRecord(rawIdentity) || Object.keys(rawIdentity).length > 0);
      const testedIdentity = hasIdentity ? parseIdentity(rawIdentity) : undefined;
      const runId = process.env.UI_VERIFY_RUN_ID ?? "standalone";
      const caseId = testInfo.title.match(/^\[([A-Z][A-Z0-9_-]+)\]/)?.[1] ?? "unlabelled";
      const head = process.env.UI_VERIFY_TESTED_HEAD;

      let writer: BundleWriter | undefined;
      const missingPages: string[] = [];
      let truncated = false;

      async function ensureWriter(): Promise<BundleWriter> {
        if (writer) return writer;
        writer = await openBundleWriter(testInfo.outputPath("replay-bundle"), {
          caseId,
          testId: testInfo.testId,
          runId,
          source: "automated",
          testedCommit: head || "unknown",
          ...(testedIdentity !== undefined ? { testedIdentity } : {}),
          recorderVersion: assets.version,
          maxBytes,
        });
        return writer;
      }

      async function stop(page: Page) {
        const entry = owned.get(page);
        if (!entry || entry.closed) return;
        entry.closed = true;
        const result = await entry.collectReplay();
        if (result.missingPages?.length) {
          missingPages.push(...result.missingPages);
        }
        if (result.truncated) {
          truncated = true;
        }
        await entry.context.close();
      }

      try {
        await use({
          async page(pageOptions: { storageState?: BrowserContextOptions["storageState"] } = {}) {
            if (Object.keys(pageOptions).some((k) => k !== "storageState")) {
              throw new Error("Scoped capture accepts only explicit fixture storageState");
            }
            const bundle = await ensureWriter();
            const captured = await browser.newContext({
              baseURL: options.baseURL,
              viewport: size,
              storageState: pageOptions.storageState ?? (await context.storageState()),
              ignoreHTTPSErrors: false,
            });
            const collectReplay = await observeReplay(captured, testInfo, replayOptions, {
              runId,
              caseId,
              testId: testInfo.testId,
              head,
              testedIdentity,
              contextId: `context-${owned.size + 1}`,
              bundle,
            });
            const page = await captured.newPage();
            owned.set(page, { context: captured, closed: false, collectReplay });
            return page;
          },
          stop,
        });
      } finally {
        for (const page of owned.keys()) await stop(page);
        if (writer) {
          await writer.finalize({
            ...(missingPages.length ? { missingPages } : {}),
            ...(truncated ? { truncated: true } : {}),
          });
          const receiptPath = testInfo.outputPath("replay-receipt.json");
          await fs.writeFile(
            receiptPath,
            JSON.stringify({
              version: 1,
              kind: "bundle-receipt",
              bundleDir: writer.dir,
            }),
            { mode: 0o600 },
          );
          await testInfo.attach("rrweb-replay", {
            path: receiptPath,
            contentType: "application/json",
          });
        }
      }
    },
  });
}
