/**
 * Язык проекта и его языковой сервер (порт `detect_language` из `PY/luna/extensions/lspnav.py`).
 * Отличие от Python (R5): серверы берутся только из `PATH` по фиксированной таблице, без
 * автоскачивания (`multilspy` скачивал их сам — риск цепочки поставок).
 */
import { existsSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { resolveWindowsCommand } from "../platform/process.ts";

const IS_WIN = process.platform === "win32";

/** Файлы-маркеры языка в корне проекта; порядок — как в Python (первый найденный решает). */
export const LANGUAGE_MARKERS = [
  ["pyproject.toml", "python"],
  ["setup.py", "python"],
  ["tsconfig.json", "typescript"],
  ["package.json", "javascript"],
  ["go.mod", "go"],
  ["Cargo.toml", "rust"],
] as const satisfies readonly (readonly [string, string])[];

/** Язык проекта по маркерам в `workdir` или `null`. */
export function detectLanguage(workdir: string): string | null {
  for (const [marker, language] of LANGUAGE_MARKERS) {
    const path = join(workdir, marker);
    try {
      if (existsSync(path) && statSync(path).isFile()) return language;
    } catch {
      // нет доступа — маркера как будто нет
    }
  }
  return null;
}

/** Кандидаты в языковые серверы по языку, в порядке предпочтения. */
export const LSP_SERVERS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  python: [
    ["pyright-langserver", "--stdio"],
    ["basedpyright-langserver", "--stdio"],
    ["pylsp"],
    ["jedi-language-server"],
  ],
  typescript: [["typescript-language-server", "--stdio"]],
  javascript: [["typescript-language-server", "--stdio"]],
  go: [["gopls"]],
  rust: [["rust-analyzer"]],
};

/**
 * Кандидаты для `language` (пусто для неизвестного). `[agent] language` задаёт пользователь:
 * `constructor`, `__proto__` и т.п. не должны браться из прототипа таблицы.
 */
export function serverCandidates(language: string): readonly (readonly string[])[] {
  return Object.hasOwn(LSP_SERVERS, language) ? (LSP_SERVERS[language] ?? []) : [];
}

/**
 * Первый кандидат для `language`, чья программа есть в `PATH` из `env`: argv с абсолютным
 * путём к программе, или `null`. На Windows поиск идёт по `PATH`×`PATHEXT` (имена переменных
 * без учёта регистра); `.cmd`-шимы потом запускает `spawnPiped`.
 */
export function findServer(
  language: string,
  env: Record<string, string | undefined>,
): string[] | null {
  for (const [program, ...args] of serverCandidates(language)) {
    if (program === undefined) continue;
    const found = IS_WIN
      ? resolveWindowsCommand(program, env)
      : Bun.which(program, { PATH: env.PATH ?? "" });
    if (found !== null) return [found, ...args];
  }
  return null;
}

const LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ".py": "python",
  ".pyi": "python",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".go": "go",
  ".rs": "rust",
};

/** `languageId` документа для `didOpen`: по расширению, иначе — язык проекта. */
export function languageIdFor(path: string, language: string): string {
  return LANGUAGE_IDS[extname(path).toLowerCase()] ?? language;
}
