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

/** Python `str.rstrip()` без аргументов. */
export function rstrip(s: string): string {
  let hi = s.length;
  while (hi > 0 && isSpace(s[hi - 1] as string)) hi--;
  return hi === s.length ? s : s.slice(0, hi);
}

/** Сравнение строк по code point, как `sorted()` в Python. */
export function comparePy(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const d = (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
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

/**
 * Python `repr(float)`: кратчайшие цифры (как в JS), но экспонента при порядке `< -4` или
 * `>= 16`, со знаком и минимум двумя цифрами (`1e+21`, `1.5e-07`), а целое — с `.0`.
 */
function floatRepr(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "nan" : n > 0 ? "inf" : "-inf";
  const [mantissa, exp] = n.toExponential().split("e") as [string, string];
  const power = Number(exp);
  if (power < -4 || power >= 16) {
    const sign = power < 0 ? "-" : "+";
    return `${mantissa}e${sign}${String(Math.abs(power)).padStart(2, "0")}`;
  }
  const fixed = String(n);
  return fixed.includes(".") ? fixed : `${fixed}.0`;
}

/**
 * Python `str()` для значения из JSON-аргументов (`json.loads`): `None`, `True`, списки и
 * словари — как их `repr`. JSON-числа JS не различает (`1` и `1.0`): безопасное целое
 * печатается как Python `int`, остальное — как `float`.
 */
export function pyStr(value: unknown): string {
  return typeof value === "string" ? value : pyValueRepr(value);
}

function pyValueRepr(value: unknown): string {
  if (typeof value === "string") return pyRepr(value);
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? String(value) : floatRepr(value);
  }
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return `[${value.map(pyValueRepr).join(", ")}]`;
  if (typeof value === "object") {
    const items = Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyValueRepr(v)}`);
    return `{${items.join(", ")}}`;
  }
  return String(value);
}

/** Python `bool(value)` для JSON-значений (общий с клиентом, в `@luna/protocol`). */
export { pyTruthy } from "@luna/protocol";

/** Разделители строк Python `str.splitlines()` (кроме пары `\r\n`). */
const LINE_BREAKS = new Set([
  "\n",
  "\r",
  "\v",
  "\f",
  "\x1c",
  "\x1d",
  "\x1e",
  "\x85",
  "\u2028",
  "\u2029",
]);

/** Python `str.splitlines()` (без концов строк). */
export function splitlines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k] ?? "";
    if (!LINE_BREAKS.has(ch)) continue;
    lines.push(text.slice(start, k));
    if (ch === "\r" && text[k + 1] === "\n") k++;
    start = k + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Python `format(n, "g")`: 6 значащих цифр, без хвостовых нулей, экспонента вне `[-4, 6)`. */
export function pyFormatG(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "nan" : n > 0 ? "inf" : "-inf";
  if (n === 0) return Object.is(n, -0) ? "-0" : "0";
  const sign = n < 0 ? "-" : "";
  // `toExponential` округляет середину вверх, Python — к чётному по точному значению double:
  // 101 точная значащая цифра, округление до 6 — вручную
  const [m, e] = Math.abs(n).toExponential(100).split("e") as [string, string];
  const all = m.replace(".", "");
  let power = Number(e);
  let head = all.slice(0, 6);
  const rest = all.slice(6);
  const up =
    rest[0] !== undefined &&
    (rest[0] > "5" ||
      (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || Number(head.at(-1)) % 2 === 1)));
  if (up) {
    head = String(Number(head) + 1);
    if (head.length > 6) {
      head = head.slice(0, 6);
      power++;
    }
  }
  const trimZeros = (s: string) => s.replace(/0+$/, "");
  if (power < -4 || power >= 6) {
    const frac = trimZeros(head.slice(1));
    const exp = `e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
    return `${sign}${head[0]}${frac ? `.${frac}` : ""}${exp}`;
  }
  const digits = power < 0 ? `${"0".repeat(-power)}${head}` : head;
  const point = power < 0 ? 1 : power + 1;
  const frac = trimZeros(digits.slice(point));
  return `${sign}${digits.slice(0, point)}${frac ? `.${frac}` : ""}`;
}

/**
 * Python `f"{x:.{digits}f}"`. `toFixed` округляет середину вверх, Python — к чётному по
 * точному значению double (`0.03125` → `0.0312`, не `0.0313`), поэтому значение раскладывается
 * в точную дробь `m / 2^k` и округляется в целых BigInt. Знак минус у отрицательного нуля и у
 * отрицательных чисел, округлившихся до нуля, сохраняется, как в Python.
 */
export function pyFixed(x: number, digits: number): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  if (!Number.isInteger(digits) || digits < 0) throw new RangeError(`bad digits: ${digits}`);
  const negative = x < 0 || Object.is(x, -0);
  // |x| = mantissa * 2^exponent точно (IEEE 754 binary64)
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(x));
  const bits = view.getBigUint64(0);
  const biased = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
  const exponent = (biased === 0 ? 1 : biased) - 1075;
  const scaled = mantissa * 10n ** BigInt(digits);
  let q: bigint;
  if (exponent >= 0) {
    q = scaled << BigInt(exponent);
  } else {
    const shift = BigInt(-exponent);
    const den = 1n << shift;
    q = scaled >> shift;
    const twice = (scaled - (q << shift)) * 2n;
    if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
  }
  let body = q.toString();
  if (digits > 0) {
    body = body.padStart(digits + 1, "0");
    body = `${body.slice(0, -digits)}.${body.slice(-digits)}`;
  }
  return `${negative ? "-" : ""}${body}`;
}

/**
 * Python `json.dumps(value, ensure_ascii=False)`: разделители `", "` и `": "`, не-ASCII как
 * есть. Числа — как в {@link pyStr}: безопасное целое как `int`, остальное как `float`.
 */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
    return Number.isSafeInteger(value) ? String(value) : floatRepr(value);
  }
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(", ")}]`;
  if (typeof value === "object") {
    const items = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${JSON.stringify(k)}: ${pyJsonDumps(v)}`);
    return `{${items.join(", ")}}`;
  }
  return JSON.stringify(String(value));
}

/** Python `json.dumps(value)` (по умолчанию `ensure_ascii=True`): не-ASCII как `\\uXXXX`. */
export function pyJsonDumpsAscii(value: unknown): string {
  return pyJsonDumps(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const SURROGATE = /[\uD800-\uDFFF]/;

/** Python `len(s)`: число кодовых точек, а не кодовых единиц UTF-16. */
export function pyLen(s: string): number {
  if (!SURROGATE.test(s)) return s.length;
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Python `s[start:end]` по кодовым точкам (отрицательные индексы — от конца). */
export function pySlice(s: string, start?: number, end?: number): string {
  const points = SURROGATE.test(s) ? Array.from(s) : null;
  const len = points?.length ?? s.length;
  const bound = (i: number | undefined, fallback: number) =>
    i === undefined ? fallback : i < 0 ? Math.max(0, len + i) : Math.min(i, len);
  const lo = bound(start, 0);
  const hi = bound(end, len);
  if (hi <= lo) return "";
  return points ? points.slice(lo, hi).join("") : s.slice(lo, hi);
}

/** Локальная дата `YYYY-MM-DD` (Python `date.today().isoformat()`). */
export function localIsoDate(now: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
