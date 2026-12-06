/**
 * Поддельный язык-сервер для тестов LSP-клиента: самостоятельный скрипт для `bun` без
 * зависимостей, кадры `Content-Length` разбираются вручную.
 *
 * `FAKE_LSP_MODE`: `ok` (по умолчанию), `links` (definition — `LocationLink[]`), `hang`
 * (definition без ответа), `crash` (definition — `process.exit(3)`), `no-init` (нет ответа
 * на `initialize`), `exit-after-init` (ответ на `initialize` и сразу `exit(4)`). `FAKE_LSP_LOG` — файл, куда каждое принятое сообщение пишется одной
 * строкой JSON.
 */
import { appendFileSync } from "node:fs";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
interface Position {
  line: number;
  character: number;
}
interface Range {
  start: Position;
  end: Position;
}

const MODE = process.env.FAKE_LSP_MODE || "ok";
const LOG = process.env.FAKE_LSP_LOG;
const WORD = /[A-Za-z0-9_]/;
const FUNC = /^\s*function ([A-Za-z0-9_]+)\(/;

/** Открытые документы: URI → текст. */
const docs = new Map<string, string>();
const encoder = new TextEncoder();

function send(msg: Obj): void {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  process.stdout.write(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`);
}

function reply(id: Json, result: Json): void {
  send({ id, result });
}

/** Строки документа: по `\n`, `\r` в конце отрезается. */
function lines(uri: string): string[] {
  return (docs.get(uri) ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
}

/** Слово под позицией (индексы UTF-16) или `null`. */
function wordAt(uri: string, pos: Position): string | null {
  const text = lines(uri)[pos.line];
  if (text === undefined) return null;
  let start = pos.character;
  let end = pos.character;
  while (start > 0 && WORD.test(text[start - 1] ?? "")) start--;
  while (end < text.length && WORD.test(text[end] ?? "")) end++;
  return end > start ? text.slice(start, end) : null;
}

function range(line: number, character: number, length: number): Range {
  return { start: { line, character }, end: { line, character: character + length } };
}

function definition(uri: string, pos: Position): Json {
  const word = wordAt(uri, pos);
  if (word === null) return null;
  const all = lines(uri);
  for (let i = 0; i < all.length; i++) {
    const col = (all[i] ?? "").indexOf(`function ${word}`);
    if (col === -1) continue;
    const r = range(i, col, `function ${word}`.length);
    if (MODE === "links") {
      return [{ targetUri: uri, targetRange: r, targetSelectionRange: r } as unknown as Json];
    }
    return { uri, range: r } as unknown as Json;
  }
  return null;
}

function references(uri: string, pos: Position): Json {
  const word = wordAt(uri, pos);
  if (word === null) return null;
  const re = new RegExp(`(?<![A-Za-z0-9_])${word}(?![A-Za-z0-9_])`);
  const out: Json[] = [];
  lines(uri).forEach((text, i) => {
    const m = re.exec(text);
    if (m) out.push({ uri, range: range(i, m.index, word.length) } as unknown as Json);
  });
  return out;
}

interface Sym {
  name: string;
  kind: number;
  range: Range;
  selectionRange: Range;
  children: Sym[];
}

/**
 * `DocumentSymbol` на каждую строку `function X(`: конец — парная строка `}` (стек
 * открытых функций), вложенные функции — `children`.
 */
function documentSymbols(uri: string): Json {
  const roots: Sym[] = [];
  const stack: Sym[] = [];
  lines(uri).forEach((text, i) => {
    const m = FUNC.exec(text);
    if (m) {
      const name = m[1] ?? "";
      const col = text.indexOf(name);
      const sym: Sym = {
        name,
        kind: 12,
        range: range(i, 0, text.length),
        selectionRange: range(i, col, name.length),
        children: [],
      };
      (stack.at(-1)?.children ?? roots).push(sym);
      stack.push(sym);
    } else if (text.trim() === "}") {
      const top = stack.pop();
      if (top) top.range.end = { line: i, character: text.length };
    }
  });
  return roots as unknown as Json;
}

function hover(uri: string, pos: Position): Json {
  const word = wordAt(uri, pos);
  return word === null ? null : { contents: { kind: "markdown", value: `**${word}**` } };
}

function handle(msg: Obj): void {
  const method = typeof msg.method === "string" ? msg.method : undefined;
  const id = msg.id ?? null;
  const params = (msg.params ?? {}) as Obj;
  const td = (params.textDocument ?? {}) as Obj;
  const uri = typeof td.uri === "string" ? td.uri : "";
  const pos = (params.position ?? { line: 0, character: 0 }) as unknown as Position;
  switch (method) {
    case undefined:
      return; // ответ клиента на наш запрос — уже в логе
    case "initialize":
      if (MODE === "no-init") return;
      reply(id, {
        capabilities: {
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          documentSymbolProvider: true,
        },
      });
      if (MODE === "exit-after-init") process.exit(4);
      return;
    case "initialized":
      send({
        id: "cfg-1",
        method: "workspace/configuration",
        params: { items: [{ section: "x" }] },
      });
      return;
    case "textDocument/didOpen":
      docs.set(uri, typeof td.text === "string" ? td.text : "");
      return;
    case "textDocument/didClose":
      docs.delete(uri);
      return;
    case "textDocument/definition":
      if (MODE === "crash") process.exit(3);
      if (MODE === "hang") return;
      reply(id, definition(uri, pos));
      return;
    case "textDocument/references":
      reply(id, references(uri, pos));
      return;
    case "textDocument/hover":
      reply(id, hover(uri, pos));
      return;
    case "textDocument/documentSymbol":
      reply(id, documentSymbols(uri));
      return;
    case "shutdown":
      reply(id, null);
      return;
    case "exit":
      process.exit(0);
      return;
    default:
      if (msg.id !== undefined) send({ id, error: { code: -32601, message: `no ${method}` } });
  }
}

const HEADER_END = encoder.encode("\r\n\r\n");

function indexOfSeq(buf: Uint8Array, seq: Uint8Array): number {
  outer: for (let i = 0; i + seq.length <= buf.length; i++) {
    for (let j = 0; j < seq.length; j++) if (buf[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

const decoder = new TextDecoder();
let buffer = new Uint8Array(0);
for await (const chunk of process.stdin) {
  const next = new Uint8Array(buffer.length + (chunk as Uint8Array).length);
  next.set(buffer);
  next.set(chunk as Uint8Array, buffer.length);
  buffer = next;
  for (;;) {
    const end = indexOfSeq(buffer, HEADER_END);
    if (end === -1) break;
    const header = decoder.decode(buffer.subarray(0, end));
    const m = /content-length:\s*(\d+)/i.exec(header);
    const length = Number(m?.[1] ?? 0);
    const start = end + HEADER_END.length;
    if (buffer.length < start + length) break;
    const body = decoder.decode(buffer.subarray(start, start + length));
    buffer = buffer.slice(start + length);
    const msg = JSON.parse(body) as Obj;
    if (LOG) appendFileSync(LOG, `${JSON.stringify(msg)}\n`);
    handle(msg);
  }
}
