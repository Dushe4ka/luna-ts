/**
 * Строковые операции Python, от которых зависит паритет политики (`str.strip()`,
 * `str.split()`, `str.lower()`, `str.casefold()`, `repr`).
 *
 * Классы символов берутся из сгенерированного `unicode-py.ts`: встроенные `\s`,
 * `toLowerCase()` и т. п. в JS следуют другой версии Unicode и другим определениям.
 */

import { PY_CASEFOLD, PY_SPACE, PY_UNASSIGNED } from "./unicode-py.ts";

// таблица по кодовым единицам: все пробельные Python — в BMP, суррогаты пробелами не бывают
const SPACE_CODE = (() => {
  const re = new RegExp(`^[${PY_SPACE}]$`, "u");
  const table = new Uint8Array(0x10000);
  for (let c = 0; c < 0x10000; c++) {
    if (c < 0xd800 || c > 0xdfff) table[c] = re.test(String.fromCharCode(c)) ? 1 : 0;
  }
  return table;
})();

/** Python `str.isspace()` для одного символа (все пробельные Python — в BMP). */
export const isSpace = (ch: string): boolean => SPACE_CODE[ch.charCodeAt(0)] === 1;

/**
 * Python `str.strip()` без аргументов. Двумя индексами, а не `^\s+|\s+$`: такое выражение
 * пробует `\s+$` с каждой позиции серии пробелов — квадратично. Суррогаты пробелами не
 * бывают, поэтому проход по кодовым единицам совпадает с проходом по кодовым точкам.
 */
export function strip(s: string): string {
  let lo = 0;
  let hi = s.length;
  while (lo < hi && isSpace(s[lo] as string)) lo++;
  while (hi > lo && isSpace(s[hi - 1] as string)) hi--;
  return lo === 0 && hi === s.length ? s : s.slice(lo, hi);
}

/** Python `str.split()` без аргументов (одним проходом: регулярка на длинной строке медленна). */
export function splitWords(s: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let k = 0; k < s.length; k++) {
    if (SPACE_CODE[s.charCodeAt(k)]) {
      if (start >= 0) out.push(s.slice(start, k));
      start = -1;
    } else if (start < 0) {
      start = k;
    }
  }
  if (start >= 0) out.push(s.slice(start));
  return out;
}

const UNASSIGNED_RUNS = new RegExp(`([${PY_UNASSIGNED}]+)`, "u");

/**
 * Python `str.lower()`. Отличие от `toLowerCase()` — только символы, которых нет в Unicode
 * Python (15.0), но у которых в Unicode движка есть строчная пара (55 кодовых точек в
 * Unicode 16): Python их не меняет. Отрезки между ними переводятся по отдельности.
 */
export function pyLower(s: string): string {
  return s
    .split(UNASSIGNED_RUNS)
    .map((part, k) => (k % 2 ? part : part.toLowerCase()))
    .join("");
}

let foldTable: Map<string, string> | null = null;

function casefoldTable(): Map<string, string> {
  if (!foldTable) {
    foldTable = new Map();
    for (const entry of PY_CASEFOLD.split(",")) {
      const source = String.fromCodePoint(entry.codePointAt(0) as number);
      foldTable.set(source, entry.slice(source.length));
    }
  }
  return foldTable;
}

/**
 * Python `str.casefold()`: полная свёртка регистра по кодовым точкам, без контекста
 * (в отличие от `lower()`, `Σ` всегда даёт `σ`). Таблица — из Unicode Python.
 */
export function pyCasefold(s: string): string {
  const table = casefoldTable();
  let out = "";
  for (const ch of s) out += table.get(ch) ?? ch;
  return out;
}

const NOT_PRINTABLE = new RegExp(`^[\\p{C}\\p{Z}${PY_UNASSIGNED}]$`, "u");

const hex = (code: number, width: number): string => code.toString(16).padStart(width, "0");

/** Python `repr(str)`: кавычки, экранирование и `str.isprintable()`. */
export function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const code = ch.codePointAt(0) as number;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\x${hex(code, 2)}`;
    else if (code < 0x7f || ch === " " || !NOT_PRINTABLE.test(ch)) out += ch;
    else if (code <= 0xff) out += `\\x${hex(code, 2)}`;
    else if (code <= 0xffff) out += `\\u${hex(code, 4)}`;
    else out += `\\U${hex(code, 8)}`;
  }
  return out + quote;
}
