// e2e приложения (Playwright + Electron): `bun run desktop:e2e` из корня репозитория.
// Файлы сценариев — `*.e2e.ts`: `bun test` их не подхватывает. Снимки: `bun run desktop:screens`.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // «e2e» — проверки (CI, `desktop:e2e`); «screens» — снимки экранов для дизайн-прохода
  // (`desktop:screens`, только локально)
  projects: [
    {
      name: "e2e",
      testMatch: [
        "**/app.e2e.ts",
        "**/planner.e2e.ts",
        "**/automation.e2e.ts",
        "**/branches.e2e.ts",
        "**/plugins.e2e.ts",
        "**/profiles.e2e.ts",
        "**/orb.e2e.ts",
        "**/canvas*.e2e.ts",
        "**/sources*.e2e.ts",
        "**/ocr.e2e.ts",
      ],
    },
    { name: "screens", testMatch: "**/screens.e2e.ts", timeout: 300_000 },
  ],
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
