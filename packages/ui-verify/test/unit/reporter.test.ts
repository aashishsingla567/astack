import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Reporter } from "@playwright/test/reporter";
import { caseIdForTest, displayTitleForTest } from "../../src/capture/identity.ts";
import UiVerifyReporter, {
  type VerdictTestCase,
  type VerdictTestResult,
} from "../../src/capture/reporter.ts";
import { parse } from "../../src/schema.ts";
import { verdictRecordSchema, type VerdictRecord } from "../../src/types.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function makeTestCase(options: {
  id: string;
  titlePath: string[];
  projectName?: string;
  file?: string;
  annotations?: Array<{ type: string; description?: string }>;
  expectedStatus?: VerdictTestCase["expectedStatus"];
  outcome?: ReturnType<VerdictTestCase["outcome"]>;
}): VerdictTestCase {
  return {
    id: options.id,
    titlePath: () => options.titlePath,
    ...(options.file !== undefined ? { location: { file: options.file, line: 1, column: 1 } } : {}),
    annotations: options.annotations ?? [],
    expectedStatus: options.expectedStatus ?? "passed",
    outcome: () => options.outcome ?? "expected",
    parent: {
      project: () => (options.projectName ? { name: options.projectName } : undefined),
    },
  };
}

function makeTestResult(overrides: Partial<VerdictTestResult> = {}): VerdictTestResult {
  return {
    status: "passed",
    duration: 1250,
    annotations: [],
    errors: [],
    attachments: [],
    ...overrides,
  };
}

test("UiVerifyReporter satisfies Playwright Reporter interface", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-reporter-iface-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const reporter: Reporter = new UiVerifyReporter({
    outputFile: path.join(root, "unused.jsonl"),
  });
  assert.equal(typeof reporter.onTestEnd, "function");
  assert.equal(typeof reporter.onError, "function");
});

test("caseIdForTest uses testId + titlePath slug and supports case annotation override", () => {
  const idA = caseIdForTest({
    testId: "abc123-def456",
    titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
    projectName: "chromium",
  });
  const idB = caseIdForTest({
    testId: "abc123-999999",
    titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
    projectName: "chromium",
  });
  assert.match(idA, /^form-saves-the-amount-[a-f0-9]{8}$/);
  assert.notEqual(idA, idB);

  const annotated = caseIdForTest({
    testId: "abc123-def456",
    titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
    projectName: "chromium",
    annotations: [{ type: "case", description: "FORM-SAVE" }],
  });
  assert.equal(annotated, "FORM-SAVE");

  assert.equal(
    displayTitleForTest(["", "chromium", "form.spec.ts", "saves the amount"], "chromium"),
    "form > saves the amount",
  );
});

test("reporter writes typed verdicts.jsonl lines for pass, fail, skip, and locator failure", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-reporter-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const verdictsPath = path.join(root, "verdicts.jsonl");
  const namedPath = path.join(root, "named.txt");
  await fs.writeFile(namedPath, 'textbox "Amount", button "Save"');

  const reporter = new UiVerifyReporter({ outputFile: verdictsPath });

  // 1. PASS
  reporter.onTestEnd(
    makeTestCase({
      id: "test-1",
      titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
      projectName: "chromium",
      file: "/project/tests/form.spec.ts",
    }),
    makeTestResult({
      status: "passed",
      duration: 2100,
      attachments: [
        {
          name: "ui-verify-bundle",
          contentType: "application/json",
          path: path.join(root, "cases/case-1/meta.json"),
        },
      ],
    }),
  );

  // 2. FAIL with ANSI codes, stack lines, and >8 lines -> stripped and capped
  reporter.onTestEnd(
    makeTestCase({
      id: "test-2",
      titlePath: ["", "chromium", "form.spec.ts", "rejects negative amount"],
      projectName: "chromium",
    }),
    makeTestResult({
      status: "failed",
      duration: 900,
      errors: [
        {
          message: [
            "\x1b[31mError: expected \"Amount must be positive\", got \"\"\x1b[39m",
            "Line 2",
            "    at /project/tests/form.spec.ts:14:5",
            "Line 3",
            "Line 4",
            "Line 5",
            "Line 6",
            "Line 7",
            "Line 8",
            "Line 9 should be trimmed",
          ].join("\n"),
        },
      ],
    }),
  );

  // 3. SKIP
  reporter.onTestEnd(
    makeTestCase({
      id: "test-3",
      titlePath: ["", "chromium", "form.spec.ts", "pending feature"],
      projectName: "chromium",
      expectedStatus: "skipped",
    }),
    makeTestResult({
      status: "skipped",
      duration: 0,
    }),
  );

  // 4. Locator FAIL from call log (without attachment) gets "Named things here"
  reporter.onTestEnd(
    makeTestCase({
      id: "test-4",
      titlePath: ["", "chromium", "form.spec.ts", "clicks missing save"],
      projectName: "chromium",
    }),
    makeTestResult({
      status: "failed",
      duration: 5000,
      errors: [
        {
          message: [
            "Error: strict mode violation: getByRole('button') resolved to 2 elements:",
            "    1) <button>Save</button> aka getByRole('button', { name: 'Save' })",
            "    2) <button>Cancel</button> aka getByRole('button', { name: 'Cancel' })",
            "Call log:",
            "  - waiting for getByRole('button')",
            "    at /project/tests/form.spec.ts:22:3",
          ].join("\n"),
        },
      ],
    }),
  );

  // 5. Locator FAIL with ui-verify-named attachment uses the captured named controls
  reporter.onTestEnd(
    makeTestCase({
      id: "test-5",
      titlePath: ["", "chromium", "form.spec.ts", "timeout on missing control"],
      projectName: "chromium",
    }),
    makeTestResult({
      status: "timedOut",
      duration: 10_000,
      errors: [
        {
          message:
            "TimeoutError: locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Submit' })",
        },
      ],
      attachments: [
        {
          name: "ui-verify-named",
          contentType: "text/plain",
          path: namedPath,
        },
      ],
    }),
  );

  const lines = (await fs.readFile(verdictsPath, "utf8"))
    .trim()
    .split("\n")
    .map((line): VerdictRecord => parse(verdictRecordSchema, JSON.parse(line), "verdict line"));

  assert.equal(lines.length, 5);
  const [passLine, failLine, skipLine, locatorCallLogLine, locatorAttachLine] = lines;
  assert.ok(passLine?.kind === "test");
  assert.equal(passLine.status, "passed");
  assert.equal(passLine.title, "form > saves the amount");
  assert.equal(passLine.file, "/project/tests/form.spec.ts");
  assert.equal(passLine.durationMs, 2100);
  assert.equal(passLine.bundlePath, path.join(root, "cases/case-1"));

  assert.ok(failLine?.kind === "test");
  assert.equal(failLine.status, "failed");
  assert.ok(failLine.error);
  assert.equal(failLine.error.includes("\x1b["), false);
  assert.equal(failLine.error.includes("at /project"), false);
  assert.ok(failLine.error.split("\n").length <= 8);
  assert.equal(failLine.error.includes("Line 9 should be trimmed"), false);

  assert.ok(skipLine?.kind === "test");
  assert.equal(skipLine.status, "skipped");

  assert.ok(locatorCallLogLine?.kind === "test");
  assert.equal(locatorCallLogLine.status, "failed");
  assert.match(locatorCallLogLine.error ?? "", /Named things here:.*button "Save".*button "Cancel"/);

  assert.ok(locatorAttachLine?.kind === "test");
  assert.equal(locatorAttachLine.status, "timedOut");
  assert.match(
    locatorAttachLine.error ?? "",
    /Named things here:.*textbox "Amount", button "Save"/,
  );

  // 6. Body-encoded ui-verify-bundle attachment resolves bundlePath directly
  reporter.onTestEnd(
    makeTestCase({
      id: "test-6",
      titlePath: ["", "chromium", "form.spec.ts", "body bundle attachment"],
      projectName: "chromium",
    }),
    makeTestResult({
      status: "passed",
      duration: 500,
      attachments: [
        {
          name: "ui-verify-bundle",
          contentType: "text/plain",
          body: Buffer.from(path.join(root, "cases/case-body"), "utf8"),
        },
      ],
    }),
  );
  const allLines = (await fs.readFile(verdictsPath, "utf8"))
    .trim()
    .split("\n")
    .map((line): VerdictRecord => parse(verdictRecordSchema, JSON.parse(line), "verdict line"));
  const bodyLine = allLines[5];
  assert.ok(bodyLine?.kind === "test");
  assert.equal(bodyLine.bundlePath, path.join(root, "cases/case-body"));
});
