import {
  AutomationConfig,
  type AutomationItem,
  type AutomationNode,
  type AutomationValue,
  transformFor,
} from "@luna/protocol";

type Value = AutomationValue;
function invalid(): never {
  throw Error("invalid_transform");
}
function str(v: Value | undefined) {
  if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") return String(v);
  return invalid();
}
function number(v: Value) {
  const s = str(v).trim().replace(",", ".");
  if (!s || !Number.isFinite(Number(s))) invalid();
  return Number(s);
}
function count(s: string, max = 65536) {
  const n = number(s);
  if (!Number.isInteger(n) || n < 0 || n > max) invalid();
  return n;
}
function safeKey(s: string) {
  if (!s || Object.hasOwn(Object.prototype, s) || s === "prototype") invalid();
  return s;
}
function field(value: Value, path: string): Value {
  let current: unknown = typeof value === "string" ? JSON.parse(value) : value;
  for (const key of path.split(".")) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, safeKey(key))) invalid();
    current = (current as Record<string, unknown>)[key];
  }
  if (current === undefined) invalid();
  return current as Value;
}
function bounded(value: Value) {
  const data = JSON.stringify(value);
  if (data.length > 65536) invalid();
  // Parsed JSON is data only. Do not manufacture a trusted file/recipient reference.
  if (typeof value === "object" && value !== null && /"kind":"(?:file|recipient)"/.test(data))
    invalid();
  return value;
}
function convert(type: string, v: Value, arg: string, replace: string): Value {
  function items() {
    const list = Array.isArray(v) ? v : str(v).split(/\r?\n/);
    if (list.length > 4096) invalid();
    return list;
  }
  const strings = () => items().map(str);
  switch (type) {
    case "default":
      return v == null || v === "" ? arg : v;
    case "jsonField":
      return field(v, arg);
    case "wrapJson":
      return { [safeKey(arg)]: v };
    case "extractNumber": {
      const all = str(v).match(/[+-]?\d+(?:[.,]\d+)?/g);
      return number(all?.at(arg === "Последнее" ? -1 : 0) ?? "");
    }
    case "increase":
      return number(v) * (1 + number(arg) / 100);
    case "plus":
      return number(v) + number(arg);
    case "round":
      return Number(number(v).toFixed(count(arg, 12)));
    case "col":
      return items().map((r) => field(r, arg));
    case "fileName": {
      const full = str(v).split(/[\\/]/).pop() ?? "";
      const dot = full.lastIndexOf(".");
      if (arg === "Полное имя") return full;
      return arg === "Расширение"
        ? dot > 0
          ? full.slice(dot + 1)
          : ""
        : dot > 0
          ? full.slice(0, dot)
          : full;
    }
    case "lines":
      return str(v)
        .split(
          new Map([
            ["Запятая", ","],
            ["Точка с запятой", ";"],
            ["Пробел", " "],
            ["Точка", "."],
          ]).get(arg) ?? arg,
          4097,
        )
        .map((x) => x.trim());
    case "dedupe": {
      const used = new Set<string>();
      return strings().filter((item) => {
        const key = arg === "Учитывать" ? item : item.toLowerCase();
        if (used.has(key)) return false;
        used.add(key);
        return true;
      });
    }
    case "take":
      return items().slice(0, count(arg));
    case "where":
      return strings().filter((x) => x.toLowerCase().includes(arg.toLowerCase()));
    case "sum": {
      const list = items().map(number);
      if (!list.length) invalid();
      if (arg === "Минимум") return Math.min(...list);
      if (arg === "Максимум") return Math.max(...list);
      return list.reduce((x, y) => x + y, 0) / (arg === "Среднее" ? list.length : 1);
    }
    case "length":
      return arg === "Символы"
        ? Array.from(str(v)).length
        : arg === "Слова"
          ? str(v).split(/\s+/).filter(Boolean).length
          : items().length;
    case "order": {
      const compare = new Intl.Collator("ru", { numeric: true }).compare;
      return strings().sort((a, b) => (arg === "По убыванию" ? -1 : 1) * compare(a, b));
    }
    case "joinLines":
      return strings().join(arg);
    case "perLine": {
      let total = 0;
      return strings().map((line, i) => {
        total += arg.length * (1 + line.length);
        if (total > 262144) invalid();
        return arg.replaceAll("{номер}", String(i + 1)).replaceAll("{строка}", () => line);
      });
    }
    case "checklist":
      return [arg, ...strings().map((x) => `- [ ] ${x}`)].join("\n");
    case "letter":
      return arg === "Строчные буквы" ? str(v).toLowerCase() : str(v).toUpperCase();
    case "trim":
      return arg === "Теги HTML"
        ? str(v).replace(/<[^<>]{0,512}>/g, "")
        : arg === "Пустые строки"
          ? strings()
              .filter((x) => x.trim())
              .join("\n")
          : str(v).trim().replace(/\s+/g, " ");
    case "extractContact": {
      const text = str(v);
      return arg === "Ссылка"
        ? (text.match(/https?:\/\/[^\s<>]+/i)?.[0] ?? null)
        : (text.match(/[\w.+-]{1,128}@[\w.-]{1,255}\.[a-z]{2,32}/i)?.[0] ?? null);
    }
    case "prefix":
      return arg + str(v);
    case "cut":
      return Array.from(str(v)).slice(0, count(arg)).join("");
    case "replaceText": {
      const s = str(v);
      if (!arg || s.length * (1 + replace.length / arg.length) > 262144) invalid();
      return s.replaceAll(arg, () => replace);
    }
    case "addDays": {
      const text = str(v),
        date = new Date(`${text}T00:00:00Z`),
        days = number(arg);
      if (!Number.isSafeInteger(days) || date.toISOString().slice(0, 10) !== text) invalid();
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    }
    default:
      return invalid();
  }
}
function transformArguments(node: AutomationNode) {
  const option = transformFor(node.type);
  if (!option) invalid();
  const arg = node.config.arg ?? option.arg,
    replace = node.config.replace ?? "";
  if (
    typeof arg !== "string" ||
    arg.length > 512 ||
    typeof replace !== "string" ||
    replace.length > 512 ||
    (option.choices && !option.choices.includes(arg))
  )
    invalid();
  return { arg, replace };
}

/** Проверка параметров, которые не зависят от результата предыдущего шага. */
export function validateTransformArguments(node: AutomationNode) {
  const { arg } = transformArguments(node);
  switch (node.type) {
    case "take":
    case "cut":
      count(arg);
      break;
    case "increase":
    case "plus":
      number(arg);
      break;
    case "addDays":
      if (!Number.isSafeInteger(number(arg))) invalid();
      break;
    case "replaceText":
      if (!arg) invalid();
      break;
    case "wrapJson":
      safeKey(arg);
      break;
    case "jsonField":
    case "col":
      for (const key of arg.split(".")) safeKey(key);
      break;
  }
}

export function runTransform(node: AutomationNode, inputs: AutomationItem["fields"]) {
  const { arg, replace } = transformArguments(node);
  const source = inputs.value ?? inputs.text ?? inputs.items ?? null;
  const value = bounded(convert(node.type, bounded(source), arg, replace));
  if (
    (typeof value === "number" && !Number.isFinite(value)) ||
    (Array.isArray(value) && value.length > 4096)
  )
    invalid();
  return AutomationConfig.parse({
    value,
    ...(typeof value === "string" ? { text: value } : Array.isArray(value) ? { items: value } : {}),
  });
}
