import { createHash } from "node:crypto";
import path from "node:path";

export interface TestIdentityInput {
  testId: string;
  titlePath: readonly string[];
  projectName?: string;
  annotations?: ReadonlyArray<{ type: string; description?: string }>;
}

const SPEC_EXT = /\.(?:spec|test)\.[cm]?[jt]sx?$|(?:\.[cm]?[jt]sx?)$/i;

function stripEmptyAndProject(
  titlePath: readonly string[],
  projectName?: string,
): string[] {
  let start = 0;
  if (titlePath[start] === "") start++;
  if (projectName !== undefined && titlePath[start] === projectName) start++;
  return titlePath.slice(start).filter((segment) => segment.length > 0);
}

/** Formats a readable `file > describe > test` title from Playwright's titlePath. */
export function displayTitleForTest(
  titlePath: readonly string[],
  projectName?: string,
): string {
  const parts = stripEmptyAndProject(titlePath, projectName);
  if (parts.length === 0) return "unnamed";
  const first = parts[0];
  if (first !== undefined && SPEC_EXT.test(first)) {
    const normalized = first.replace(/\\/g, "/");
    const stripped = normalized.replace(SPEC_EXT, "");
    parts[0] = path.posix.basename(stripped) || stripped;
  }
  return parts.join(" > ");
}

function slugify(value: string, maxLen: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
}

function sanitizeCaseAnnotation(description: string): string {
  return description
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Computes a deterministic, path-safe case ID from `testId`, `titlePath`, and optional `{ type: "case" }` annotation. */
export function caseIdForTest(input: TestIdentityInput): string {
  const annotation = input.annotations?.find(
    (entry) => entry.type === "case" && typeof entry.description === "string" && entry.description.trim().length > 0,
  );
  if (annotation?.description) {
    const override = sanitizeCaseAnnotation(annotation.description);
    if (override.length > 0) return override;
  }
  const titleSlug = slugify(displayTitleForTest(input.titlePath, input.projectName), 48) || "case";
  const idInput = input.testId || input.titlePath.join(">");
  const suffix = createHash("sha256").update(idInput).digest("hex").slice(0, 8);
  return `${titleSlug}-${suffix}`;
}
