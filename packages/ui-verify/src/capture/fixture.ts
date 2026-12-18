import path from "node:path";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";
import { parseIdentity, type Identity } from "../schemas.ts";
import { isRecord } from "../util.ts";
import { attachCapture } from "./attach.ts";
import { caseIdForTest } from "./identity.ts";
import { isLocatorErrorText, stripAnsi } from "./reporter.ts";

const INTERACTIVE_ARIA_RE =
  /- (textbox|spinbutton|searchbox|combobox|slider|switch|checkbox|radio|radiogroup|button|link|tab|menuitem|option|group|region|grid|table|status) "([^"]+)"/g;

function parseEnvIdentity(): Identity | undefined {
  const rawText = process.env.UI_VERIFY_TESTED_IDENTITY;
  if (!rawText) return undefined;
  const parsed: unknown = JSON.parse(rawText);
  if (isRecord(parsed) && Object.keys(parsed).length === 0) return undefined;
  return parseIdentity(parsed);
}

function extractNamedThings(snapshot: string): string[] {
  const found = new Set<string>();
  for (const match of snapshot.matchAll(INTERACTIVE_ARIA_RE)) {
    const role = match[1];
    const name = match[2];
    if (role && name) found.add(`${role} "${name}"`);
    if (found.size >= 50) break;
  }
  return [...found];
}

async function captureNamedThingsOnFailure(page: Page, timeout: number): Promise<string[]> {
  if (page.isClosed()) return [];
  const snapshot = await page.locator("body").ariaSnapshot({ timeout });
  return extractNamedThings(snapshot);
}

function bundleLocationForTest(
  testInfo: Pick<TestInfo, "testId" | "titlePath" | "project" | "annotations" | "outputPath">,
): { caseId: string; bundleDir: string } {
  const caseId = caseIdForTest({
    testId: testInfo.testId,
    titlePath: testInfo.titlePath,
    projectName: testInfo.project.name,
    annotations: testInfo.annotations,
  });
  const runDir = process.env.UI_VERIFY_RUN_DIR;
  const bundleDir = runDir
    ? path.join(runDir, "cases", caseId)
    : testInfo.outputPath("ui-verify-bundle");
  return { caseId, bundleDir };
}

export const test = base.extend<{}>({
  contextOptions: async ({ contextOptions }, use, testInfo) => {
    const { bundleDir } = bundleLocationForTest(testInfo);
    await use({
      ...contextOptions,
      bypassCSP: true,
      recordHar: {
        path: path.join(bundleDir, "network.har"),
        content: "attach",
        mode: "full",
      },
    });
  },
  context: async ({ context, bypassCSP }, use, testInfo) => {
    const { caseId, bundleDir } = bundleLocationForTest(testInfo);
    const runId = process.env.UI_VERIFY_RUN_ID || "standalone";
    const head = process.env.UI_VERIFY_TESTED_HEAD || undefined;
    const testedIdentity = parseEnvIdentity();

    const capture = await attachCapture(context, {
      bundleDir,
      caseId,
      testId: testInfo.testId,
      runId,
      source: "automated",
      head,
      testedIdentity,
      bypassCSP,
    });

    try {
      await use(context);
    } finally {
      if (
        testInfo.status !== testInfo.expectedStatus &&
        (testInfo.status === "timedOut" ||
          testInfo.errors.some((e) => isLocatorErrorText(`${e.message ?? ""}\n${e.value ?? ""}`)))
      ) {
        const activePage = context
          .pages()
          .filter((p) => !p.isClosed())
          .at(-1);
        if (activePage) {
          const snapTimeout = Math.min(1000, Math.max(250, Math.floor(testInfo.timeout / 2)));
          try {
            const named = await captureNamedThingsOnFailure(activePage, snapTimeout);
            if (named.length > 0) {
              await testInfo.attach("ui-verify-named", {
                body: Buffer.from(named.join(", "), "utf8"),
                contentType: "text/plain",
              });
            }
          } catch (snapError) {
            const raw = snapError instanceof Error ? snapError.message : String(snapError);
            const firstLine = stripAnsi(raw).split(/\r?\n/)[0]?.trim() || "snapshot failed";
            await testInfo.attach("ui-verify-named", {
              body: Buffer.from(`unavailable (${firstLine})`, "utf8"),
              contentType: "text/plain",
            });
          }
        } else {
          await testInfo.attach("ui-verify-named", {
            body: Buffer.from("unavailable (no open page)", "utf8"),
            contentType: "text/plain",
          });
        }
      }

      await capture.stop();
      await testInfo.attach("ui-verify-bundle", {
        body: Buffer.from(capture.dir, "utf8"),
        contentType: "text/plain",
      });
    }
  },
});

export { expect };

async function emitMark(
  page: Page,
  kind: string,
  data?: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(
    (payload) => {
      window.uiVerifyReplay?.mark?.(payload);
    },
    { ...(data ?? {}), kind },
  );
}

/** Emits a custom semantic marker into the active rrweb capture stream. */
export const mark = Object.assign(emitMark, {
  event: emitMark,
  async state(page: Page, text: string): Promise<void> {
    await emitMark(page, "state", { text });
  },
  async step<T>(id: string, fn: () => Promise<T>, page?: Page): Promise<T> {
    return test.step(id, async () => {
      if (page) await emitMark(page, "step-begin", { id });
      try {
        return await fn();
      } finally {
        if (page) await emitMark(page, "step-end", { id });
      }
    });
  },
});
