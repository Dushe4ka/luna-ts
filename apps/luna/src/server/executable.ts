import { join } from "node:path";
/** Путь модуля внутри бинарника `bun build --compile`: `/$bunfs/…` или `B:\~BUN\…`. */
export function isCompiled(path: string = import.meta.path): boolean {
  return /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(path);
}

/** Пустой `bunfig.toml` для dev-запуска сервера: `bunfig.toml` из cwd не читается. */
export const DEV_BUNFIG = join(import.meta.dir, "..", "..", "serve.bunfig.toml");

/**
 * Подпроцесс Luna для сервера и встроенных MCP. Бинарник —
 * он сам с аргументами (собран без автозагрузки `.env`/`bunfig.toml`); dev-режим — тот же bun со
 * скриптом `cli.ts`, `--no-env-file` (`.env` из cwd не читается) и `--config=<пустой файл>`
 * (`bunfig.toml` из cwd с его `preload` — тоже). Форма `--config=…` обязательна: `-c путь`
 * съел бы путь скрипта.
 */
export function lunaCommand(...args: string[]): string[] {
  if (isCompiled()) return [process.execPath, ...args];
  return [
    process.execPath,
    "--no-env-file",
    `--config=${DEV_BUNFIG}`,
    join(import.meta.dir, "..", "cli.ts"),
    ...args,
  ];
}
