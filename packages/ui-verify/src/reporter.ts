import fs from "node:fs";
import path from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestError,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";
import type { RawTestReport, TestAttempt } from "./types.ts";

export default class EvidenceReporter implements Reporter {
  options: { outputFile: string };
  tests: TestAttempt[] = [];
  errors: Array<{ message?: string }> = [];
  playwrightVersion?: string;
  discovered: Array<{ title: string; file: string }> = [];

  constructor(options: { outputFile: string }) {
    this.options = options;
  }

  onBegin(config: FullConfig, suite: Suite) {
    this.playwrightVersion = config.version;
    this.discovered = suite.allTests().map((t) => ({ title: t.title, file: t.location.file }));
  }

  onError(error: TestError) {
    this.errors.push({ message: error.message });
  }

  onTestEnd(test: TestCase, result: TestResult) {
    let assertions = 0;
    let assertionErrors = 0;
    const inspect = (steps: TestStep[]) => {
      for (const step of steps) {
        if (step.category === "expect") {
          if (step.error) assertionErrors++;
          else assertions++;
        } else {
          inspect(step.steps ?? []);
        }
      }
    };
    inspect(result.steps);
    this.tests.push({
      id: test.title.match(/^\[([A-Z][A-Z0-9_-]+)\]/)?.[1] ?? null,
      title: test.title,
      file: test.location.file,
      project: test.parent.project()?.name,
      status: result.status,
      expectedStatus: test.expectedStatus,
      retry: result.retry,
      startTime: result.startTime.toISOString(),
      duration: result.duration,
      assertions,
      assertionErrors,
      errors: result.errors.map((e) => ({ message: e.message })),
      attachments: result.attachments.flatMap((a) =>
        a.path ? [{ name: a.name, contentType: a.contentType, path: path.resolve(a.path) }] : [],
      ),
    });
  }

  onEnd(result: FullResult) {
    const report: RawTestReport = {
      status: result.status,
      playwrightVersion: this.playwrightVersion,
      discovered: this.discovered,
      tests: this.tests,
      errors: this.errors,
    };
    fs.writeFileSync(this.options.outputFile, JSON.stringify(report, null, 2));
  }
}
