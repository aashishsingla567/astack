import { test } from "bun:test";
import assert from "node:assert/strict";
import { renderCheckVerdicts, type CheckBundleInfo } from "../../src/check.ts";
import type { VerdictRecord } from "../../src/types.ts";

test("verdict printer formats PASS, FAIL, SKIP, RUN, RESULT and exits 0 on all-pass", () => {
  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "form-save-11111111",
      testId: "t1",
      titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
      title: "form > saves the amount",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 2100,
      bundlePath: "/repo/.ui-verify/runs/run-1/cases/form-save-11111111",
    },
  ];
  const bundles = new Map<string, CheckBundleInfo>([
    [
      "form-save-11111111",
      { status: "recorded", bytes: 42_000, captureErrors: [] },
    ],
  ]);

  const out = renderCheckVerdicts({
    records,
    bundles,
    runDirDisplay: ".ui-verify/runs/run-1",
  });
  assert.equal(out.exitCode, 0);
  const lines = out.text.split("\n");
  assert.equal(lines[0], "PASS form > saves the amount (2.1 s)");
  assert.match(lines[1] ?? "", /^RUN \.ui-verify\/runs\/run-1\s+1 case, 41 KB$/);
  assert.equal(lines.at(-1), "RESULT 1 passed");
});

test("verdict printer exits 1 on failed or skipped tests and strips ANSI/stack to <= 8 detail lines", () => {
  const longDetail = [
    "\x1b[31mexpected \"Amount must be positive\", got \"\"\x1b[39m",
    "    at /abs/path/form.spec.ts:12:5",
    "Line 2",
    "Line 3",
    "Line 4",
    "Line 5",
    "Line 6",
    "Line 7",
    "Line 8",
    "Line 9 omitted",
  ].join("\n");

  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "c1",
      testId: "t1",
      titlePath: ["", "chromium", "form.spec.ts", "rejects negative"],
      title: "form > rejects negative",
      status: "failed",
      expectedStatus: "passed",
      durationMs: 400,
      error: longDetail,
    },
    {
      kind: "test",
      caseId: "c2",
      testId: "t2",
      titlePath: ["", "chromium", "form.spec.ts", "skipped case"],
      title: "form > skipped case",
      status: "skipped",
      expectedStatus: "skipped",
      durationMs: 0,
    },
  ];

  const out = renderCheckVerdicts({
    records,
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-2",
  });
  assert.equal(out.exitCode, 1);
  assert.equal(out.text.includes("\x1b["), false);
  assert.equal(out.text.includes("at /abs/path"), false);
  assert.equal(out.text.includes("Line 9 omitted"), false);
  const failDetailLines = out.text
    .split("\n")
    .filter((line) => line.startsWith("    "));
  assert.ok(failDetailLines.length <= 8);
  assert.match(out.text, /^SKIP form > skipped case$/m);
  assert.equal(out.text.split("\n").at(-1), "RESULT 0 passed, 1 failed, 1 skipped");
});

test("verdict printer exits 2 when no tests, cap hit, runner error, or truncated bundle", () => {
  const noTests = renderCheckVerdicts({
    records: [],
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-3",
  });
  assert.equal(noTests.exitCode, 2);
  assert.match(noTests.text, /^ERROR no tests found/m);
  assert.match(noTests.text.split("\n").at(-1) ?? "", /^RESULT /);

  const capHit = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "c1",
        testId: "t1",
        titlePath: ["form.spec.ts", "ok"],
        title: "form > ok",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
      },
    ],
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-4",
    errors: ["stopped after 540s cap"],
  });
  assert.equal(capHit.exitCode, 2);
  assert.match(capHit.text, /^ERROR stopped after 540s cap/m);
  assert.match(capHit.text.split("\n").at(-1) ?? "", /^RESULT /);

  const truncated = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "c1",
        testId: "t1",
        titlePath: ["form.spec.ts", "ok"],
        title: "form > ok",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
      },
    ],
    bundles: new Map([
      ["c1", { status: "truncated", bytes: 1000, atMs: 2500, captureErrors: [] }],
    ]),
    runDirDisplay: ".ui-verify/runs/run-5",
  });
  assert.equal(truncated.exitCode, 2);
  assert.match(truncated.text, /^ERROR .*truncated/mi);
  assert.match(truncated.text.split("\n").at(-1) ?? "", /^RESULT /);
});
