// e2e приложения (Playwright + Electron): `bun run desktop:e2e` из корня репозитория.
// Файлы сценариев — `*.e2e.ts`: `bun test` их не подхватывает.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  outputDir: "test-results",
  // одно окно на файл; сценарии идут по порядку
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI !== undefined ? [["list"], ["github"]] : "list",
});
