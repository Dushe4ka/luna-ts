/**
 * Навигация через языковой сервер (порт `make_tools` из `PY/luna/extensions/lspnav.py`):
 * `goto_definition`, `find_references`, `hover`, `symbol_range`. Только чтение, без
 * подтверждений; любая неудача — строка `LSP unavailable: <причина>`, а не ошибка
 * инструмента (паритет: Python возвращает строки).
 *
 * Отличия от Python: путь `file` разрешается через `Workspace` (R7), сервер получает
 * окружение без секретов (R6), колонка считается в UTF-16 по строкам, разделённым `\n` без
 * хвостового `\r`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { scrubEnv } from "../platform/env.ts";
import type { AbsPath } from "../platform/paths.ts";
import { argsPreview, ok, type Tool } from "../tools/base.ts";
import { type ArgSchema, jsonTool } from "../tools/json.ts";
import { isWithin } from "../util/fsx.ts";
import { PathLocks } from "../util/pathlocks.ts";
import type { Workspace } from "../workspace.ts";
import type { LspClient, LspDocument, LspLocation, LspSymbol } from "./client.ts";
import { defaultLspPool, type LspPool } from "./pool.ts";
import { languageIdFor } from "./servers.ts";

export interface LspToolsOptions {
  workspace: Workspace;
  language: string;
  /** Команда сервера (результат `findServer`). */
  argv: readonly string[];
  /** По умолчанию — {@link defaultLspPool}. */
  pool?: LspPool;
  /** По умолчанию `process.env`; в сервер идёт `scrubEnv(env)`. */
  env?: Record<string, string | undefined>;
}

export const LSP_TOOL_NAMES: readonly string[] = Object.freeze([
  "goto_definition",
  "find_references",
  "hover",
  "symbol_range",
]);

const FILE: ArgSchema = { type: "string", description: "File relative to the project root." };
const LINE: ArgSchema = {
  type: "integer",
  description: "1-based line where the symbol appears.",
  minimum: 1,
};
const SYMBOL: ArgSchema = { type: "string", description: "The symbol's name." };

const SYMBOL_RANGE_DESCRIPTION = `Return the exact current source text of a symbol in a file.

Resolved via the language server's document-symbol index — use this
instead of guessing at old_string for edit_file when the name might
match more than one location. The first line of the response is a
\`file:start-end\` header, not source text — pass only the lines after
it as old_string. If edit_file still reports multiple occurrences,
widen old_string with a line of context instead of using replace_all.`;

/** Неудача, которую инструмент отдаёт текстом `LSP unavailable: <причина>`. */
class Unavailable extends Error {}

const unavailable = (err: unknown): Unavailable =>
  new Unavailable(`LSP unavailable: ${err instanceof Error ? err.message : String(err)}`);

/**
 * Очереди запросов по файлам на каждый клиент: `didOpen`/`didClose` одного URI от
 * параллельных вызовов не должны перемешиваться (сервер закрыл бы документ чужого запроса).
 */
const documentLocks = new WeakMap<LspClient, PathLocks>();

function locksFor(client: LspClient): PathLocks {
  let locks = documentLocks.get(client);
  if (locks === undefined) {
    locks = new PathLocks();
    documentLocks.set(client, locks);
  }
  return locks;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Строки текста: по `\n`, хвостовой `\r` отрезается (CRLF). Как Python `splitlines()`,
 * завершающий `\n` не даёт лишней пустой строки в конце.
 */
function splitLines(text: string): string[] {
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Python `_find_column`: первое вхождение `symbol` в строке `line` (1-based), иначе 0. */
function findColumn(lines: readonly string[], line: number, symbol: string): number {
  const target = lines[line - 1];
  return target === undefined ? 0 : Math.max(0, target.indexOf(symbol));
}

/**
 * Путь `file` внутри проекта, канонический (все симлинки раскрыты, включая последний
 * компонент), иначе ошибка с текстом `Workspace`. `Workspace.resolve` не меняется для других
 * инструментов; здесь — отдельная проверка прямо перед чтением: файл, подменённый симлинком
 * наружу, не уходит языковому серверу.
 */
function canonicalInside(workspace: Workspace, file: string): AbsPath {
  const real = realpathSync.native(workspace.resolve(file));
  if (!isWithin(real, workspace.root)) {
    throw new Error(`outside the project: ${file} (project root is ${workspace.root})`);
  }
  return real as AbsPath;
}

export function lspTools(opts: LspToolsOptions): Tool[] {
  const { workspace, language, argv } = opts;
  const pool = opts.pool ?? defaultLspPool();
  const env = scrubEnv(opts.env ?? process.env);

  /** `<путь>:<строка>`: относительно корня, если файл в проекте, иначе абсолютный. */
  const where = (loc: LspLocation): string => {
    let path: string = loc.path;
    try {
      path = workspace.rel(loc.path);
    } catch {
      // вне проекта — абсолютный путь
    }
    return `${path}:${loc.line + 1}`;
  };

  /**
   * Прочитать файл и выполнить запрос к серверу в очереди этого файла. Любая неудача
   * (путь, чтение, старт, запрос) — {@link Unavailable}.
   */
  async function withDocument<T>(
    file: string,
    fn: (client: LspClient, doc: LspDocument, lines: string[]) => Promise<T>,
  ): Promise<T> {
    let path: AbsPath;
    let text: string;
    try {
      path = canonicalInside(workspace, file);
      text = UTF8.decode(readFileSync(path));
    } catch (err) {
      throw unavailable(err);
    }
    try {
      const client = await pool.client(workspace.root, language, argv, env);
      const doc: LspDocument = { path, text, languageId: languageIdFor(path, language) };
      return await locksFor(client).hold([path], () => fn(client, doc, splitLines(text)));
    } catch (err) {
      throw unavailable(err);
    }
  }

  /** Тело инструмента: {@link Unavailable} становится обычным текстом результата. */
  const run =
    (body: (args: Record<string, unknown>) => Promise<string>) =>
    async (args: Record<string, unknown>) => {
      try {
        return ok(await body(args));
      } catch (err) {
        if (err instanceof Unavailable) return ok(err.message);
        throw err;
      }
    };

  const position = (
    name: string,
    description: string,
    request: (client: LspClient, doc: LspDocument, line: number, col: number) => Promise<string>,
  ): Tool =>
    jsonTool({
      name,
      description,
      properties: { file: FILE, line: LINE, symbol: SYMBOL },
      required: ["file", "line", "symbol"],
      mutating: false,
      describe: argsPreview,
      run: run(async (args) => {
        const line = args.line as number;
        const symbol = args.symbol as string;
        return withDocument(args.file as string, (client, doc, lines) =>
          request(client, doc, line - 1, findColumn(lines, line, symbol)),
        );
      }),
    });

  const listing = (locations: readonly LspLocation[], empty: string): string =>
    locations.length === 0 ? empty : locations.map(where).join("\n");

  return [
    position("goto_definition", "Find where a symbol is defined.", async (c, doc, line, col) =>
      listing(await c.definition(doc, line, col), "no definition found"),
    ),
    position("find_references", "Find callers and usages of a symbol.", async (c, doc, line, col) =>
      listing(await c.references(doc, line, col), "no references found"),
    ),
    position(
      "hover",
      "Show type and documentation info for a symbol.",
      async (c, doc, line, col) => (await c.hover(doc, line, col)) ?? "no hover info",
    ),
    jsonTool({
      name: "symbol_range",
      description: SYMBOL_RANGE_DESCRIPTION,
      properties: {
        file: FILE,
        symbol: SYMBOL,
        line: {
          type: "integer",
          description: "1-based line to pick one match when the name is ambiguous.",
          minimum: 1,
        },
      },
      required: ["file", "symbol"],
      mutating: false,
      describe: argsPreview,
      run: run(async (args) => {
        const file = args.file as string;
        const symbol = args.symbol as string;
        const line = typeof args.line === "number" ? args.line : null;
        return withDocument(file, async (client, doc, lines) =>
          symbolRange(await client.documentSymbols(doc), lines, file, symbol, line),
        );
      }),
    }),
  ];
}

/** Python `_symbol_range`: текст символа с заголовком `<file>:<start>-<end>` или пояснение. */
function symbolRange(
  symbols: readonly LspSymbol[],
  lines: readonly string[],
  file: string,
  symbol: string,
  line: number | null,
): string {
  const matches = symbols.filter((s) => s.name === symbol);
  let chosen = matches[0];
  if (chosen === undefined) return `no symbol named '${symbol}' found in ${file}`;
  if (matches.length > 1) {
    if (line === null) {
      const spans = matches.map((s) => `${s.startLine + 1}-${s.endLine + 1}`).join(", ");
      return (
        `multiple symbols named '${symbol}' found in ${file} ` +
        `(lines ${spans}) — pass line= to disambiguate`
      );
    }
    chosen = matches.find((s) => s.startLine <= line - 1 && line - 1 <= s.endLine);
    if (chosen === undefined) {
      return `no symbol named '${symbol}' found containing line ${line} in ${file}`;
    }
  }
  const text = lines.slice(chosen.startLine, chosen.endLine + 1).join("\n");
  return `${file}:${chosen.startLine + 1}-${chosen.endLine + 1}\n${text}`;
}
