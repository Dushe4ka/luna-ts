import type { AutomationNode } from "@luna/protocol";

/** Only data operations. No calls by name, jumps, user functions or host bindings. */
type Operation =
  | { op: "literal"; value: string | number | boolean | null }
  | { op: "load" | "store"; name: string }
  | { op: "field"; key: string | number }
  | { op: "unary" | "binary"; operator: string }
  | { op: "array"; count: number }
  | { op: "object"; keys: string[] };

export class ScriptError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_input" | "limit" = "invalid_input",
  ) {
    super(message);
  }
}

export function limit(message: string): never {
  throw new ScriptError(message, "limit");
}

export function checkKey(key: string) {
  if (key.startsWith("__") || key === "prototype" || Object.hasOwn(Object.prototype, key))
    throw new ScriptError("Служебные поля недоступны.");
}

const namePattern = /^[\p{L}_][\p{L}\p{M}\d_]*$/u;
const reserved = new Set(
  "input inputs return const let var import from class function for while if else def lambda in new await async yield global this true false null True False None".split(
    " ",
  ),
);
const escapes = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

function unquote(token: string) {
  return token.slice(1, -1).replace(/\\(.)/g, (_, ch: string) => escapes.get(ch) ?? ch);
}

function tokenize(code: string, python: boolean, checkTime: () => void) {
  // Sticky matching keeps a bad character from being skipped. No user regexes.
  const token =
    /[ \t]+|\r\n?|\n|\/\/[^\r\n]*|#[^\r\n]*|"(?:[^"\\\r\n]|\\[nrt"'\\])*"|'(?:[^'\\\r\n]|\\[nrt"'\\])*'|[\p{L}_][\p{L}\p{M}\d_]*|(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|===?|!==?|<=|>=|[+*/=<>.,:;()[\]{}-]/uy;
  const tokens: { text: string; line: number }[] = [];
  let line = 1;
  while (token.lastIndex < code.length) {
    checkTime();
    const text = token.exec(code)?.[0];
    if (!text || (python ? text.startsWith("//") : text.startsWith("#")))
      throw new ScriptError(`Недопустимый символ или строка. Строка ${line}.`);
    if (text[0] === "\r" || text[0] === "\n") line++;
    else if (!/^(?:[ \t#]|\/\/)/.test(text)) {
      if (tokens.length >= 1024) limit("Слишком длинное выражение.");
      tokens.push({ text, line });
    }
  }
  return tokens;
}

/** Разбор всего текста до чтения входа. Последнее выражение — результат шага. */
export function parseScript(node: AutomationNode, checkTime: () => void) {
  const { language, code } = node.config;
  if (node.type !== "script" || (language !== "javascript" && language !== "python"))
    throw new ScriptError("Выберите JavaScript или Python для шага.");
  if (typeof code !== "string" || !code) throw new ScriptError("Введите код шага.");
  if (code.length > 8192) limit("Код длиннее 8192 символов.");
  const python = language === "python";
  const tokens = tokenize(code, python, checkTime);
  const ops: Operation[] = [];
  const names = new Set(["input", "inputs"]);
  const constants = new Map<string, boolean | null>([
    [python ? "True" : "true", true],
    [python ? "False" : "false", false],
    [python ? "None" : "null", null],
  ]);
  const functions = python ? ["len", "int", "float", "str"] : ["Number", "String"];
  const methods = python ? ["strip", "upper", "lower"] : ["trim", "toUpperCase", "toLowerCase"];
  const precedence = new Map<string, number>([
    [python ? "==" : "===", 1],
    [python ? "!=" : "!==", 1],
    ["<", 2],
    [">", 2],
    ["<=", 2],
    [">=", 2],
    ["+", 3],
    ["-", 3],
    ["*", 4],
    ["/", 4],
  ]);
  let pos = 0;
  function invalid(message = "Проверьте синтаксис выражения."): never {
    const line = tokens[pos]?.line ?? tokens.at(-1)?.line ?? 1;
    throw new ScriptError(`${message} Строка ${line}.`);
  }
  function peek() {
    return tokens[pos]?.text ?? "";
  }
  function take() {
    const text = peek();
    if (!text) invalid();
    pos++;
    return text;
  }
  function match(text: string) {
    if (peek() !== text) return false;
    pos++;
    return true;
  }
  function need(text: string) {
    if (!match(text)) invalid(`Ожидается «${text}».`);
  }
  function emit(op: Operation) {
    checkTime();
    if (ops.length >= 512) limit("Превышен лимит в 512 операций.");
    ops.push(op);
  }
  function key(token: string) {
    if (!/^["']/.test(token) && (python || !namePattern.test(token)))
      invalid("Укажите имя поля в кавычках.");
    const value = /^["']/.test(token) ? unquote(token) : token;
    checkKey(value);
    return value;
  }
  function atom(depth: number) {
    const part = take();
    if (part === "(") {
      expression(depth + 1);
      need(")");
    } else if (part === "-" || part === "+") {
      expression(depth + 1, 5);
      emit({ op: "unary", operator: part });
    } else if (part === "[" || part === "{") {
      const object = part === "{";
      const close = object ? "}" : "]";
      const keys = new Set<string>();
      let count = 0;
      while (peek() !== close) {
        if (object) {
          const field = key(take());
          if (keys.has(field)) invalid("Поле указано дважды.");
          keys.add(field);
          need(":");
        }
        expression(depth + 1);
        count++;
        if (!match(",")) break;
      }
      need(close);
      emit(object ? { op: "object", keys: [...keys] } : { op: "array", count });
    } else if (/^["']/.test(part)) emit({ op: "literal", value: unquote(part) });
    else if (/^\d/.test(part)) {
      const value = Number(part);
      if (!Number.isFinite(value)) invalid("Число слишком велико.");
      emit({ op: "literal", value });
    } else if (constants.has(part)) emit({ op: "literal", value: constants.get(part) ?? null });
    else if (functions.includes(part)) {
      need("(");
      expression(depth + 1);
      need(")");
      emit({ op: "unary", operator: part });
    } else if (names.has(part)) emit({ op: "load", name: part });
    else invalid("Неизвестное имя или команда.");
  }
  function expression(depth: number, min = 1) {
    if (depth > 32) limit("Слишком много вложенных выражений.");
    atom(depth);
    while (true) {
      if (match("[")) {
        const index = take();
        if (/^\d+$/.test(index) && Number.isSafeInteger(Number(index)))
          emit({ op: "field", key: Number(index) });
        else if (/^["']/.test(index)) emit({ op: "field", key: key(index) });
        else invalid("Укажите строку или индекс в скобках.");
        need("]");
      } else if (match(".")) {
        const field = take();
        if (!namePattern.test(field)) invalid();
        checkKey(field);
        if (match("(")) {
          if (!methods.includes(field)) invalid("Такой метод недоступен.");
          need(")");
          emit({ op: "unary", operator: field });
        } else if (python) invalid("Для полей используйте квадратные скобки.");
        else emit({ op: "field", key: field });
      } else break;
    }
    while (true) {
      const rank = precedence.get(peek()) ?? 0;
      if (rank < min) break;
      const operator = take();
      expression(depth + 1, rank + 1);
      emit({ op: "binary", operator });
      if (rank <= 2 && (precedence.get(peek()) ?? 3) <= 2) invalid("Используйте одно сравнение.");
    }
  }

  while (python ? tokens[pos + 1]?.text === "=" : match("const") || match("let")) {
    if (names.size >= 34) limit("Разрешено до 32 переменных.");
    const name = take();
    checkKey(name);
    if (
      !namePattern.test(name) ||
      names.has(name) ||
      reserved.has(name) ||
      functions.includes(name)
    )
      invalid("Выберите другое имя переменной.");
    need("=");
    expression(0);
    names.add(name);
    emit({ op: "store", name });
    if ((python || !match(";")) && tokens[pos]?.line === tokens[pos - 1]?.line)
      invalid("Начните следующую команду с новой строки.");
  }
  if (match("return") && tokens[pos]?.line !== tokens[pos - 1]?.line)
    invalid("Укажите результат после return.");
  if (!peek()) invalid("Добавьте выражение для результата.");
  expression(0);
  if (!python) match(";");
  if (peek()) invalid("Лишний текст после выражения.");
  checkTime();
  return ops;
}

export function deadline() {
  const end = performance.now() + 50;
  return () => {
    if (performance.now() >= end) limit("Превышено время выполнения шага.");
  };
}

/** Проверяет конфигурацию и весь синтаксис без значений входных полей. */
export function validateScript(node: AutomationNode): void {
  parseScript(node, deadline());
}
