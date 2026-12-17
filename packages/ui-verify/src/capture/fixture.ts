import path from "node:path";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";
import { isRecord, parseIdentity, type Identity } from "../types.ts";
import { attachCapture } from "./attach.ts";
import { caseIdForTest } from "./identity.ts";

const INTERACTIVE_ARIA_RE =
  /- (textbox|spinbutton|searchbox|combobox|slider|switch|checkbox|radio|radiogroup|button|link|tab|menuitem|option|group|region|grid|table|status) "([^"]+)"/g;

function parseEnvIdentity(): Identity | undefined {
  const rawText = process.env.UI_VERIFY_TESTED_IDENTITY;
  if (!rawText) return undefined;
  const parsed: unknown = JSON.parse(rawText);
  if (isRecord(parsed) && Object.keys(parsed).length === 0) return undefined;
  return parseIdentity(parsed);
}

function isLocatorError(error: TestInfo["errors"][number]): boolean {
  const text = `${error.message ?? ""}\n${error.value ?? ""}`;
  return (
    text.includes("Call log:") ||
    text.includes("Locator:") ||
    text.includes("strict mode violation") ||
    text.includes("waiting for ") ||
    /locator\.|getBy(?:Role|Label|Text|Placeholder|TestId)|toMatchAriaSnapshot/.test(text)
  );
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

async function captureNamedThingsOnFailure(page: Page): Promise<string[]> {
  if (page.isClosed()) return [];
  const snapshot = await page.locator("body").ariaSnapshot({ timeout: 1000 });
  return extractNamedThings(snapshot);
}

export const test = base.extend<{}>({
  contextOptions: async ({ contextOptions }, use) => {
    await use({ ...contextOptions });
  },
  context: async ({ context }, use, testInfo) => {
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
    });

    try {
      await use(context);
    } finally {
      if (
        testInfo.status !== testInfo.expectedStatus &&
        testInfo.status !== "timedOut" &&
        testInfo.errors.some(isLocatorError)
      ) {
        const activePage = context
          .pages()
          .filter((p) => !p.isClosed())
          .at(-1);
        if (activePage) {
          try {
            const named = await captureNamedThingsOnFailure(activePage);
            if (named.length > 0) {
              await testInfo.attach("ui-verify-named", {
                body: Buffer.from(named.join(", "), "utf8"),
                contentType: "text/plain",
              });
            }
          } catch (snapError) {
            const msg = snapError instanceof Error ? snapError.message : String(snapError);
            if (!msg.includes("closed")) {
              await testInfo.attach("ui-verify-named", {
                body: Buffer.from(`unavailable (${msg})`, "utf8"),
                contentType: "text/plain",
              });
            }
          }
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
