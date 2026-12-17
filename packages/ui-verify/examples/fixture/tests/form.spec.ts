import { expect, mark, test } from "@aashishsingla567/ui-verify/playwright";
import type { Request } from "@playwright/test";

test("empty name blocks submission", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Save account" }).click();
  expect(
    await page
      .getByLabel("Account name")
      .evaluate((input: HTMLInputElement) => input.validity.valueMissing),
  ).toBe(true);
  await expect(page.locator("output")).toBeEmpty();
});

test("exact payload and persisted value", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Account name").fill("Demo");
  const request = page.waitForRequest(
    (r: Request) => r.url().endsWith("/save") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Save account" }).click();
  expect((await request).postDataJSON()).toEqual({ name: "Demo", amount: 42 });
  await expect(page.locator("output")).toHaveText("Saved Demo amount 42");
  await mark.state(page, "saved Demo amount 42");
  const savedRaw = await page.evaluate(() => localStorage.getItem("saved"));
  expect(savedRaw ? JSON.parse(savedRaw) : null).toEqual({
    name: "Demo",
    amount: 42,
  });
});

test("both source pages retain evidence", async ({ page }) => {
  await page.goto("/");
  const created = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open receipt" }).click();
  const popup = await created;
  await expect(popup.getByRole("heading")).toHaveText("Receipt preview");
  await popup.close(); // Closed pages must retain their recorded evidence.
  await expect(page.getByRole("heading")).toHaveText("Synthetic account form");
});
