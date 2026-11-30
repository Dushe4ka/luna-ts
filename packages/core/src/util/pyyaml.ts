/**
 * YAML как у PyYAML `safe_load` / `safe_dump` поверх библиотеки `yaml` (схема 1.1).
 *
 * Схема `yaml-1.1` библиотеки разрешает простые скаляры не так, как PyYAML: `y`/`n` у неё
 * булевы, `1e3` — число, `2024-1-1` — дата, `=` — строка. Здесь bool/int/float/timestamp
 * заменены тегами с регулярками
 * PyYAML (`yaml/resolver.py`, дословно), а `=` (тег `value`, у `safe_load` нет конструктора)
 * — ошибка разбора, как `ConstructorError`. При записи те же теги и «сторож» со всеми
 * неявными регулярками PyYAML заставляют библиотеку брать в кавычки любую строку, которую
 * PyYAML прочитал бы не строкой.
 */

import {
  type DocumentOptions,
  type ParseOptions,
  parseDocument,
  type ScalarTag,
  type SchemaOptions,
  stringify,
  type Tags,
  type ToStringOptions,
} from "yaml";

const T = "tag:yaml.org,2002:";

const PY_TRUE = /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const PY_FALSE = /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const PY_INT =
  /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const PY_FLOAT =
  /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const PY_NULL = /^(?:~|null|Null|NULL|)$/;
const PY_TIMESTAMP =
  /^(?:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]|[0-9][0-9][0-9][0-9]-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9][0-9]:[0-9][0-9](?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9][0-9])?))?)$/;
/** PyYAML `construct_yaml_timestamp`: части метки, найденной `PY_TIMESTAMP`. */
const PY_TIMESTAMP_PARTS =
  /^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:(?:[Tt]|[ \t]+)([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?(?:[ \t]*(Z|([-+])([0-9]{1,2})(?::([0-9]{2}))?))?)?$/;
const PY_MERGE = /^(?:<<)$/;
const PY_VALUE = /^(?:=)$/;
/** Не входит в `Reader.NON_PRINTABLE` PyYAML наоборот: такие символы он не читает как есть. */
export const PY_UNPRINTABLE = /[^\t\n\r\x20-\x7e\x85\xa0-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;

/** PyYAML `construct_yaml_int`/`float`: `a:b:c` — по основанию 60. */
function sexagesimal(digits: string): number {
  return digits.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

function pyInt(source: string): number {
  let s = source.replaceAll("_", "");
  let sign = 1;
  if (s[0] === "-") sign = -1;
  if (s[0] === "-" || s[0] === "+") s = s.slice(1);
  if (s === "0") return 0;
  if (s.startsWith("0b")) return sign * Number.parseInt(s.slice(2), 2);
  if (s.startsWith("0x")) return sign * Number.parseInt(s.slice(2), 16);
  if (s[0] === "0") return sign * Number.parseInt(s, 8);
  if (s.includes(":")) return sign * sexagesimal(s);
  return sign * Number(s);
}

function pyFloat(source: string): number {
  let s = source.replaceAll("_", "").toLowerCase();
  let sign = 1;
  if (s[0] === "-") sign = -1;
  if (s[0] === "-" || s[0] === "+") s = s.slice(1);
  if (s === ".inf") return sign * Number.POSITIVE_INFINITY;
  if (s === ".nan") return Number.NaN;
  if (s.includes(":")) return sign * sexagesimal(s);
  return sign * Number.parseFloat(s);
}

/**
 * Python `date`/`datetime` из метки времени (UTC; смещение зоны учтено). Несуществующая дата
 * (`2024-13-45`) у Python — `ValueError` из конструктора, здесь — ошибка разбора.
 */
function pyTimestamp(source: string, onError: (message: string) => void): Date | null {
  const m = PY_TIMESTAMP_PARTS.exec(source);
  if (!m) {
    onError(`invalid timestamp: ${source}`);
    return null;
  }
  const [, y, mo, d, h, mi, sec, frac, tz, sign, tzh, tzm] = m;
  const num = (v: string | undefined) => Number(v ?? 0);
  const ms = Math.trunc(Number(`0.${frac || "0"}`) * 1000);
  const at = new Date(Date.UTC(num(y), num(mo) - 1, num(d), num(h), num(mi), num(sec), ms));
  const valid =
    at.getUTCFullYear() === num(y) &&
    at.getUTCMonth() === num(mo) - 1 &&
    at.getUTCDate() === num(d) &&
    at.getUTCHours() === num(h) &&
    at.getUTCMinutes() === num(mi) &&
    at.getUTCSeconds() === num(sec);
  if (!valid) {
    onError(`invalid timestamp: ${source}`);
    return null;
  }
  if (tz !== undefined && tz !== "Z") {
    const offset = (num(tzh) * 60 + num(tzm)) * 60_000;
    return new Date(at.getTime() - (sign === "-" ? -offset : offset));
  }
  return at;
}

const boolTag = (value: boolean, test: RegExp): ScalarTag => ({
  identify: (v) => v === value,
  default: true,
  tag: `${T}bool`,
  test,
  resolve: () => value,
  stringify: () => (value ? "true" : "false"),
});

const PY_TAGS: ScalarTag[] = [
  boolTag(true, PY_TRUE),
  boolTag(false, PY_FALSE),
  {
    identify: (v) => typeof v === "number" && Number.isInteger(v),
    default: true,
    tag: `${T}int`,
    test: PY_INT,
    resolve: pyInt,
    stringify: ({ value }) => String(value),
  },
  {
    identify: (v) => typeof v === "number",
    default: true,
    tag: `${T}float`,
    test: PY_FLOAT,
    resolve: pyFloat,
    stringify: ({ value }) => String(value),
  },
  {
    identify: (v) => v instanceof Date,
    default: true,
    tag: `${T}timestamp`,
    test: PY_TIMESTAMP,
    resolve: pyTimestamp,
    stringify: ({ value }) => (value as Date).toISOString(),
  },
  {
    identify: () => false,
    default: true,
    tag: `${T}value`,
    test: PY_VALUE,
    resolve: (_s, onError) => {
      onError("could not determine a constructor for the tag 'tag:yaml.org,2002:value'");
      return null;
    },
  },
];

const REPLACED: ReadonlySet<string> = new Set([
  `${T}bool`,
  `${T}int`,
  `${T}float`,
  `${T}timestamp`,
]);

/**
 * `<<` значением (не ключом): у `safe_load` для него нет конструктора — ошибка. Стоит после
 * тега `merge` библиотеки, так что ключ `<<` по-прежнему сливает отображения.
 */
const MERGE_VALUE: ScalarTag = {
  identify: () => false,
  default: true,
  tag: `${T}merge`,
  test: PY_MERGE,
  resolve: (_s, onError) => {
    onError("could not determine a constructor for the tag 'tag:yaml.org,2002:merge'");
    return null;
  },
};

/** Теги `yaml-1.1` с bool/int/float/timestamp/value/`<<` по правилам PyYAML. */
function pyTags(tags: Tags): Tags {
  const kept = tags.filter((t) => typeof t === "string" || !REPLACED.has(t.tag));
  return [...PY_TAGS, ...kept, MERGE_VALUE];
}

/**
 * Только для записи: ни одна строка, похожая на неявный скаляр PyYAML (в том числе `<<`
 * и метку времени), и ни одна строка с табуляцией (PyYAML не читает её в простом скаляре)
 * не пишется без кавычек. `identify` не узнаёт ни одно значение.
 */
const DUMP_GUARD: ScalarTag = {
  identify: () => false,
  default: true,
  tag: "tag:luna,2026:pyyaml-implicit",
  test: new RegExp(
    [PY_TRUE, PY_FALSE, PY_INT, PY_FLOAT, PY_NULL, PY_TIMESTAMP, PY_MERGE, PY_VALUE]
      .map((re) => `(?:${re.source})`)
      .concat("\t")
      .join("|"),
  ),
  resolve: (s) => s,
};

type Options = DocumentOptions & SchemaOptions & ParseOptions;

/** Python `yaml.safe_load`: YAML 1.1, повторный ключ — последний побеждает. */
const LOAD_OPTIONS: Options = {
  version: "1.1",
  uniqueKeys: false,
  customTags: pyTags,
  // предупреждения (неизвестный тег) — отказ в `pyYamlLoad`, не строка в stderr
  logLevel: "error",
};

/**
 * Python `yaml.safe_dump(allow_unicode=True, sort_keys=False, width=10_000)`: одна строка на
 * значение, юникод как есть, порядок ключей сохранён, одинарные кавычки, где их хватает.
 */
const DUMP_OPTIONS: Options & ToStringOptions = {
  version: "1.1",
  // тег `merge` узнаёт строку `<<` и пишет её без кавычек — для записи он не нужен
  customTags: (tags) => [
    ...pyTags(tags).filter((t) => typeof t === "string" || t.tag !== `${T}merge`),
    DUMP_GUARD,
  ],
  lineWidth: 0,
  minContentWidth: 0,
  sortMapEntries: false,
  singleQuote: true,
};

/** Разобрать документ как PyYAML `safe_load`; ошибка или предупреждение — исключение. */
export function pyYamlLoad(text: string): unknown {
  const doc = parseDocument(text, LOAD_OPTIONS);
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw problem;
  return doc.toJS();
}

/**
 * Записать отображение строк, которое PyYAML `safe_load` прочитает обратно тем же. Строки
 * с непечатаемыми для PyYAML символами (`PY_UNPRINTABLE`) вызывающий отсекает сам:
 * библиотека пишет часть из них (`\x7f`…`\x9f`) как есть, и PyYAML такой файл не читает.
 */
export function pyYamlDump(value: Record<string, string>): string {
  return stringify(value, DUMP_OPTIONS);
}
