// Каталоги, которые не показываются в подсказке `@`. Копия `IGNORED_DIRS` из
// `packages/core/src/workspace.ts` (правило R2: десктоп не импортирует @luna/core);
// равенство проверяет test/ipc.test.ts.
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".luna",
  "dist",
  "build",
  ".tox",
]);
