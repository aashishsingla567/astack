import { test as base, expect, type Request } from "@playwright/test";
import type { withEvidence as WithEvidenceFn } from "@aashishsingla567/ui-verify/playwright";

const captureModule: unknown = await import(
  process.env.UI_VERIFY_CAPTURE_MODULE ?? "@aashishsingla567/ui-verify/playwright"
);
function isCaptureModule(value: unknown): value is { withEvidence: typeof WithEvidenceFn } {
  return (
    typeof value === "object" &&
    value !== null &&
    "withEvidence" in value &&
    typeof value.withEvidence === "function"
  );
}
if (!isCaptureModule(captureModule)) {
  throw new Error("Invalid ui-verify capture module");
}
const test = captureModule.withEvidence(base);

test("[FORM-EMPTY] empty name blocks submission", async ({ evidence }) => {
  const page = await evidence.page();
  await page.goto("/");
  await page.getByRole("button", { name: "Save account" }).click();
  expect(
    await page
      .getByLabel("Account name")
      .evaluate((input: HTMLInputElement) => input.validity.valueMissing),
  ).toBe(true);
  await expect(page.locator("output")).toBeEmpty();
});

test("[FORM-SAVE] exact payload and persisted value", async ({ evidence }) => {
  const page = await evidence.page();
  await page.goto("/");
  await page.getByLabel("Account name").fill("Demo");
  const request = page.waitForRequest(
    (r: Request) => r.url().endsWith("/save") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Save account" }).click();
  expect((await request).postDataJSON()).toEqual({ name: "Demo", amount: 42 });
  await expect(page.locator("output")).toHaveText("Saved Demo amount 42");
  const savedRaw = await page.evaluate(() => localStorage.getItem("saved"));
  expect(savedRaw ? JSON.parse(savedRaw) : null).toEqual({
    name: "Demo",
    amount: 42,
  });
});

test("[POPUP-OPEN] both source pages retain evidence", async ({ evidence }) => {
  const page = await evidence.page();
  await page.goto("/");
  const created = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open receipt" }).click();
  const popup = await created;
  await expect(popup.getByRole("heading")).toHaveText("Receipt preview");
  await popup.close(); // Closed pages must retain their recorded evidence.
  await expect(page.getByRole("heading")).toHaveText("Synthetic account form");
});

test("[IDLE-HOLD] setup wait is not recorded", async ({ evidence }) => {
  // Synthetic slow setup happens before a recording context exists.
  await new Promise((resolve) => setTimeout(resolve, 2600));
  const page = await evidence.page();
  await page.goto("/");
  await expect(page.getByRole("heading")).toHaveText("Synthetic account form");
});
