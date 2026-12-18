// Runs one scenario for `walkthrough record`. The CLI sets UI_VERIFY_SCENARIO and UI_VERIFY_WORKDIR.
import { expect, test } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { isRecord } from "../schema.ts";
import { withWalk } from "./fixture.ts";
import type { Scenario } from "./scenario.ts";

const requiredEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const isScenario = (value: unknown): value is Scenario => typeof value === "function";

test("records the scenario", async ({ page }) => {
  const file = requiredEnv("UI_VERIFY_SCENARIO");
  const dir = requiredEnv("UI_VERIFY_WORKDIR");
  const loaded: unknown = await import(pathToFileURL(file).href);
  const scenario = isRecord(loaded) ? loaded.default : undefined;
  if (!isScenario(scenario)) throw new Error(`${file} must default-export an async function`);
  await withWalk({ page, dir, run: (walk) => scenario({ page, walk, expect }) });
});
