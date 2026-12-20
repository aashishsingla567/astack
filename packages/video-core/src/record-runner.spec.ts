// Runs one scenario for `video-core record`. The CLI sets VIDEO_CORE_SCENARIO and VIDEO_CORE_WORKDIR.
import { expect, test } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { isRecord } from "automation-core/schema";
import { withWalk, type Scenario } from "./fixture.ts";

const requiredEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const isScenario = (value: unknown): value is Scenario => typeof value === "function";

/**
 * The scenario's default export. A scenario outside an ESM package is compiled to CommonJS, and
 * `import()` then wraps it as `{ default: module.exports }`, so its own default sits one level down.
 */
const defaultExport = (loaded: unknown): unknown => {
  const outer = isRecord(loaded) ? loaded.default : undefined;
  return isRecord(outer) && typeof outer.default === "function" ? outer.default : outer;
};

test("records the scenario", async ({ page }) => {
  const file = requiredEnv("VIDEO_CORE_SCENARIO");
  const dir = requiredEnv("VIDEO_CORE_WORKDIR");
  const loaded: unknown = await import(pathToFileURL(file).href);
  const scenario = defaultExport(loaded);
  if (!isScenario(scenario)) throw new Error(`${file} must default-export an async function`);
  await withWalk({ page, dir, run: (walk) => scenario({ page, walk, expect }) });
});
