import { DEFAULT_PLATFORM, globIgnoresCase, type PolicyPlatform } from "./platform.ts";

const cache = new Map<string, RegExp>();
// только синтаксические символы: любой другой экранированный в режиме `u` — SyntaxError
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Python `fnmatch.translate` (3.12): `*`, `?`, `[seq]`, `[!seq]`, незакрытая `[` — литерал. */
function translate(pat: string): string {
  // `res` копит куски; STAR — маркер `*` (подряд идущие `*` сжимаются в один)
  const parts: (string | typeof STAR)[] = [];
  let res = "";
  const flush = () => {
    if (res) parts.push(res);
    res = "";
  };
  let i = 0;
  const n = pat.length;
  while (i < n) {
    const c = pat[i++] as string;
    if (c === "*") {
      flush();
      if (parts.at(-1) !== STAR) parts.push(STAR);
    } else if (c === "?") {
      res += ".";
    } else if (c === "[") {
      let j = i;
      if (j < n && pat[j] === "!") j++;
      if (j < n && pat[j] === "]") j++;
      while (j < n && pat[j] !== "]") j++;
      if (j >= n) {
        res += "\\[";
        continue;
      }
      let stuff = pat.slice(i, j);
      i = j + 1;
      if (!stuff.includes("-")) {
        stuff = stuff.replaceAll("\\", "\\\\");
      } else {
        // диапазоны: пустые (`c-a`) выбрасываются, как в Python 3.12
        // индексы по кодовым точкам, как в Python (`k = idx + 3`)
        const cps = Array.from(stuff);
        const chunks: string[][] = [];
        let start = 0;
        let k = cps[0] === "!" ? 2 : 1;
        for (;;) {
          const idx = cps.indexOf("-", k);
          if (idx < 0) break;
          chunks.push(cps.slice(start, idx));
          start = idx + 1;
          k = idx + 3;
        }
        const last = cps.slice(start);
        if (last.length) chunks.push(last);
        else (chunks[chunks.length - 1] as string[]).push("-");
        for (let m = chunks.length - 1; m > 0; m--) {
          const prev = chunks[m - 1] as string[];
          const cur = chunks[m] as string[];
          // сравнение по кодовым точкам (не по UTF-16 единицам), как `str >` в Python
          if ((prev.at(-1)?.codePointAt(0) ?? -1) > (cur[0]?.codePointAt(0) ?? -1)) {
            chunks[m - 1] = [...prev.slice(0, -1), ...cur.slice(1)];
            chunks.splice(m, 1);
          }
        }
        stuff = chunks
          .map((c) => c.join("").replaceAll("\\", "\\\\").replaceAll("-", "\\-"))
          .join("-");
      }
      // ведущий `]` в классе — литерал (в JS `[]` пуст); после `!`/`^`-обработки ниже
      if (stuff.startsWith("]")) stuff = `\\${stuff}`;
      else if (stuff.startsWith("!]")) stuff = `!\\${stuff.slice(1)}`;
      if (!stuff) res += "(?!)";
      else if (stuff === "!") res += ".";
      else {
        if (stuff[0] === "!") stuff = `^${stuff.slice(1)}`;
        else if (stuff[0] === "^" || stuff[0] === "[") stuff = `\\${stuff}`;
        res += `[${stuff}]`;
      }
    } else {
      res += escapeRe(c);
    }
  }
  flush();
  return `^(?:${joinStars(parts)})$`;
}

const STAR: unique symbol = Symbol("star");

/**
 * Python 3.12: внутренняя пара `STAR fixed` становится атомарной группой `(?>.*?fixed)` —
 * минимальный захват без отката, поэтому сопоставление линейно (простой `.*` на каждую
 * звёздочку даёт экспоненциальный откат: `*a*a*a*b` против `"a" * 400`). В JS нет `(?>...)`,
 * поэтому, как CPython до 3.11, — опережающая проверка и обратная ссылка:
 * `(?=(.*?fixed))\N`. Других захватывающих групп перевод не порождает, номера идут подряд.
 */
function joinStars(parts: readonly (string | typeof STAR)[]): string {
  let out = "";
  let k = 0;
  while (k < parts.length && parts[k] !== STAR) out += parts[k++] as string;
  let group = 0;
  while (k < parts.length) {
    k++; // STAR
    let fixed = "";
    while (k < parts.length && parts[k] !== STAR) fixed += parts[k++] as string;
    if (k === parts.length) {
      out += `.*${fixed}`;
    } else {
      group++;
      out += `(?=(.*?${fixed}))\\${group}`;
    }
  }
  return out;
}

export function fnmatchcase(name: string, pattern: string): boolean {
  let re = cache.get(pattern);
  if (!re) {
    // `u`: `.` и классы работают по кодовым точкам, как в Python
    re = new RegExp(translate(pattern), "su");
    if (cache.size > 1024) cache.clear();
    cache.set(pattern, re);
  }
  return re.test(name);
}

/** Python `fnmatch.fnmatch`: при `globIgnoresCase` обе стороны через `ntpath.normcase`. */
export function fnmatch(
  name: string,
  pattern: string,
  platform: PolicyPlatform = DEFAULT_PLATFORM,
): boolean {
  if (!globIgnoresCase(platform)) return fnmatchcase(name, pattern);
  // `toLowerCase()` лишь приближает `str.lower()` (редкие отличия, напр. `İ`)
  const norm = (s: string) => s.toLowerCase().replaceAll("/", "\\");
  return fnmatchcase(norm(name), norm(pattern));
}
