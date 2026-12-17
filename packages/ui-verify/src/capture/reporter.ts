import fs from "node:fs";
import path from "node:path";
import type { Reporter, TestCase, TestError, TestResult } from "@playwright/test/reporter";
import type { VerdictRecord, VerdictStatus } from "../types.ts";
import { caseIdForTest, displayTitleForTest } from "./identity.ts";

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const STACK_LINE_RE = /^\s+at\s|^at\s+\S+\s+\(/;
const MAX_DETAIL_LINES = 8;
const MAX_NAMED_ITEMS = 25;

export interface VerdictTestCase {
  id: string;
  titlePath(): string[];
  annotations: Array<{ type: string; description?: string }>;
  expectedStatus: VerdictStatus;
  outcome(): "skipped" | "expected" | "unexpected" | "flaky";
  parent: {
    project(): { name: string } | undefined;
  };
}

export interface VerdictTestResult {
  status: VerdictStatus;
  duration: number;
  annotations: Array<{ type: string; description?: string }>;
  errors: Array<Pick<TestError, "message" | "value">>;
  attachments: Array<{
    name: string;
    contentType: string;
    path?: string;
    body?: Buffer;
  }>;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function isLocatorErrorText(text: string): boolean {
  return (
    text.includes("Call log:") ||
    text.includes("Locator:") ||
    text.includes("strict mode violation") ||
    text.includes("waiting for ") ||
    /locator\.|getBy(?:Role|Label|Text|Placeholder|TestId)|toMatchAriaSnapshot/.test(text)
  );
}

function extractNamedThingsFromText(message: string): string[] {
  const names = new Set<string>();

  for (const match of message.matchAll(
    /- (textbox|spinbutton|searchbox|combobox|slider|switch|checkbox|radio|radiogroup|button|link|tab|menuitem|option|group|region|grid|table|status) "([^"]+)"/g,
  )) {
    if (match[1] && match[2]) names.add(`${match[1]} "${match[2]}"`);
  }

  for (const match of message.matchAll(
    /getByRole\(\s*['"]([a-z0-9-]+)['"]\s*(?:,\s*\{[^}]*?name:\s*['"]([^'"]+)['"][^}]*\})?/gi,
  )) {
    if (match[1] && match[2]) names.add(`${match[1]} "${match[2]}"`);
    else if (match[1]) names.add(match[1]);
  }

  for (const [pattern, prefix] of [
    [/getByLabel\(\s*['"]([^'"]+)['"]/g, "label"],
    [/getByPlaceholder\(\s*['"]([^'"]+)['"]/g, "placeholder"],
    [/getByText\(\s*['"]([^'"]+)['"]/g, "text"],
    [/getByTestId\(\s*['"]([^'"]+)['"]/g, "testid"],
  ] as const) {
    for (const match of message.matchAll(pattern)) {
      if (match[1]) names.add(`${prefix} "${match[1]}"`);
    }
  }

  for (const match of message.matchAll(
    /resolved to (?:visible |hidden )?<([a-z0-9-]+)[^>]*>([^<]+)<\/\1>/gi,
  )) {
    const tag = match[1];
    const inner = match[2]?.trim();
    if (tag && inner && inner !== "…" && inner.length <= 60) {
      names.add(`${tag} "${inner}"`);
    }
  }

  return [...names].slice(0, MAX_NAMED_ITEMS);
}

function readAttachmentText(
  attachment: VerdictTestResult["attachments"][number] | undefined,
): string {
  if (!attachment) return "";
  if (attachment.body) return attachment.body.toString("utf8").trim();
  if (attachment.path) {
    try {
      return fs.readFileSync(attachment.path, "utf8").trim();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return `unavailable (${msg})`;
    }
  }
  return "";
}

/** Strips ANSI and stack lines, caps at 8 lines, and appends Named things here for locator failures. */
export function trimErrorDetail(
  rawMessage: string,
  options: { attachedNamed?: string } = {},
): string {
  const clean = stripAnsi(rawMessage);
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !STACK_LINE_RE.test(line));

  const namedFromAttachment = options.attachedNamed?.trim() ?? "";
  const isLocator = isLocatorErrorText(clean) || namedFromAttachment.length > 0;
  let namedLine = "";
  if (isLocator && !lines.some((line) => line.includes("Named things here:"))) {
    if (namedFromAttachment.length > 0 && !namedFromAttachment.startsWith("unavailable")) {
      namedLine = `Named things here: ${namedFromAttachment}`;
    } else {
      const fromError = extractNamedThingsFromText(clean);
      if (fromError.length > 0) {
        namedLine = `Named things here: ${fromError.join(", ")}`;
      }
    }
  }

  if (namedLine) {
    const capped = lines.slice(0, MAX_DETAIL_LINES - 1);
    return [...capped, namedLine].join("\n");
  }
  return lines.slice(0, MAX_DETAIL_LINES).join("\n");
}

export function buildTestVerdict(test: VerdictTestCase, result: VerdictTestResult): VerdictRecord {
  const titlePath = test.titlePath();
  const projectName = test.parent.project()?.name;
  const annotations = result.annotations.length > 0 ? result.annotations : test.annotations;
  const caseId = caseIdForTest({
    testId: test.id,
    titlePath,
    projectName,
    annotations,
  });
  const title = displayTitleForTest(titlePath, projectName);
  const bundleAttachment = result.attachments.find((a) => a.name === "ui-verify-bundle");
  let bundlePath: string | undefined;
  if (bundleAttachment?.body && bundleAttachment.body.length > 0) {
    const dir = bundleAttachment.body.toString("utf8").trim();
    if (dir.length > 0) bundlePath = path.resolve(dir);
  } else if (typeof bundleAttachment?.path === "string" && bundleAttachment.path.length > 0) {
    bundlePath = path.dirname(path.resolve(bundleAttachment.path));
  }

  const rawMessages = result.errors
    .map((e) => e.message ?? e.value ?? "")
    .filter((text) => text.trim().length > 0);
  const failed =
    result.status !== "passed" && result.status !== "skipped"
      ? true
      : result.status === "passed" &&
        (test.outcome() === "unexpected" || rawMessages.length > 0);

  let errorDetail: string | undefined;
  if (failed || rawMessages.length > 0) {
    const attachedNamed = readAttachmentText(
      result.attachments.find((a) => a.name === "ui-verify-named"),
    );
    const combined =
      rawMessages.length > 0
        ? rawMessages.join("\n")
        : `Test ended with status ${result.status}`;
    errorDetail = trimErrorDetail(combined, { attachedNamed });
  }

  return {
    kind: "test",
    caseId,
    testId: test.id,
    titlePath,
    title,
    status: failed && result.status === "passed" ? "failed" : result.status,
    expectedStatus: test.expectedStatus,
    durationMs: Math.round(result.duration),
    ...(errorDetail !== undefined ? { error: errorDetail } : {}),
    ...(bundlePath !== undefined ? { bundlePath } : {}),
  };
}

export default class UiVerifyReporter implements Reporter {
  private readonly outputFile: string;
  private initialized = false;

  constructor(options: { outputFile?: string } = {}) {
    this.outputFile = path.resolve(
      options.outputFile ??
        path.join(process.env.UI_VERIFY_RUN_DIR ?? ".", "verdicts.jsonl"),
    );
    this.initFile();
  }

  private initFile(): void {
    if (this.initialized) return;
    fs.mkdirSync(path.dirname(this.outputFile), { recursive: true });
    fs.writeFileSync(this.outputFile, "", { mode: 0o600 });
    this.initialized = true;
  }

  private appendRecord(record: VerdictRecord): void {
    this.initFile();
    fs.appendFileSync(this.outputFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  onBegin(): void {
    this.initFile();
  }

  onError(error: TestError): void {
    const raw = error.message ?? error.value ?? "Unknown Playwright runner error";
    const trimmed = trimErrorDetail(raw);
    this.appendRecord({
      kind: "error",
      message: trimmed || "Unknown Playwright runner error",
    });
  }

  onTestEnd(test: VerdictTestCase, result: VerdictTestResult): void {
    this.appendRecord(buildTestVerdict(test, result));
  }
}

export type { TestCase, TestResult };
