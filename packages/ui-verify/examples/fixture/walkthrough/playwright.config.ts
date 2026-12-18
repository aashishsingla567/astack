import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  use: { baseURL: process.env.FIXTURE_URL },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
