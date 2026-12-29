import { AutomationStoreError } from "@luna/core";
import type { AutomationItem, AutomationNode, AutomationValue as Value } from "@luna/protocol";
import { checkKey, deadline, limit, parseScript, ScriptError } from "./script-parser.ts";

export { validateScript } from "./script-parser.ts";

function invalid(message = "Проверьте типы входных данных."): never {
  throw new ScriptError(message);
}

function numeric(value: Value) {
  if (typeof value !== "number") invalid("Ожидается число.");
  if (!Number.isFinite(value)) invalid("Число выходит за допустимые пределы.");
  return value;
}

function plain(record: Record<string, Value>) {
  if (record.kind === "file" || record.kind === "recipient")
    invalid("Ссылки на файлы и получателей недоступны.");
  return record;
}

function own(value: object, key: string | number): Value {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field?.enumerable || !("value" in field)) invalid("Проверьте имя поля или индекс.");
  return field.value;
}

// Charge every occurrence before copying, even repeated references. This limits
// expanded output without first serializing a potentially exponential graph.
function copyData(root: Value, checkTime: () => void) {
  let remaining = 65536;
  let nodes = 4096;
  function charge(text: string) {
    remaining -= text.length;
    if (remaining < 0) limit("Слишком много текста в данных шага.");
  }
  function copy(value: Value, depth: number): Value {
    checkTime();
    if (--nodes < 0 || depth > 32) limit("Слишком много данных или уровней вложенности.");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return numeric(value);
    if (typeof value === "string") {
      charge(value);
      return value;
    }
    if (typeof value !== "object") invalid();
    if (Array.isArray(value)) {
      if (value.length > nodes) limit("Слишком много элементов в списке.");
      const list: Value[] = [];
      for (let i = 0; i < value.length; i++) list.push(copy(own(value, i), depth + 1));
      return list;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) invalid();
    const record: Record<string, Value> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      charge(key);
      checkKey(key);
      record[key] = copy(own(value, key), depth + 1);
    }
    return plain(record);
  }
  return copy(root, 0);
}

function field(value: Value, key: string | number) {
  if (key === "length" && (Array.isArray(value) || typeof value === "string")) return value.length;
  if (!value || typeof value !== "object" || Array.isArray(value) !== (typeof key === "number"))
    invalid("Проверьте поле объекта или индекс списка.");
  return own(value, key);
}

function unary(operator: string, value: Value): Value {
  switch (operator) {
    case "-":
      return -numeric(value);
    case "+":
      return numeric(value);
    case "len":
      if (Array.isArray(value)) return value.length;
      if (typeof value === "string") {
        let count = 0;
        for (const _ of value) count++;
        return count;
      }
      if (value && typeof value === "object") return Object.keys(value).length;
      return invalid();
    case "int":
    case "float":
    case "Number": {
      if (typeof value === "number") return operator === "int" ? Math.trunc(value) : value;
      if (typeof value !== "string") invalid("Ожидается число или текст с числом.");
      const text = value.trim();
      const decimal = operator === "int" ? /^[+-]?\d+$/ : /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
      if (!decimal.test(text)) invalid("Проверьте запись числа.");
      return numeric(Number(text));
    }
    case "str":
    case "String":
      if (value !== null && typeof value === "object") invalid();
      if (operator === "str" && typeof value !== "string" && typeof value !== "number")
        return value === null ? "None" : value ? "True" : "False";
      return String(value);
  }
  if (typeof value !== "string") invalid("Ожидается текст.");
  switch (operator) {
    case "trim":
    case "strip":
      return value.trim();
    case "upper":
    case "toUpperCase":
      return value.toUpperCase();
    case "lower":
    case "toLowerCase":
      return value.toLowerCase();
    default:
      return invalid();
  }
}

function binary(operator: string, a: Value, b: Value): Value {
  if (operator === "+" && typeof a === "string" && typeof b === "string") {
    if (a.length + b.length > 65536) limit("Слишком длинная строка.");
    return a + b;
  }
  if ((a && typeof a === "object") || (b && typeof b === "object")) invalid();
  if (operator === "==" || operator === "===") return a === b;
  if (operator === "!=" || operator === "!==") return a !== b;
  const left = numeric(a);
  const right = numeric(b);
  switch (operator) {
    case "+":
      return numeric(left + right);
    case "-":
      return numeric(left - right);
    case "*":
      return numeric(left * right);
    case "/":
      if (right === 0) invalid("Деление на ноль.");
      return numeric(left / right);
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    default:
      return invalid();
  }
}

function interpret(node: AutomationNode, inputs: AutomationItem["fields"]): Value {
  const checkTime = deadline();
  const program = parseScript(node, checkTime);
  const input = copyData(inputs, checkTime);
  const locals = new Map<string, Value>([
    ["input", input],
    ["inputs", input],
  ]);
  const stack: Value[] = [];
  let textLeft = 262144;
  function push(value: Value) {
    if (typeof value === "string") {
      textLeft -= value.length;
      if (value.length > 65536 || textLeft < 0) limit("Превышен лимит обработки текста.");
    }
    stack.push(value);
  }
  function pop() {
    const value = stack.pop();
    if (value === undefined) invalid();
    return value;
  }

  for (const step of program) {
    checkTime();
    switch (step.op) {
      case "literal":
        push(step.value);
        break;
      case "load":
        push(locals.get(step.name) ?? null);
        break;
      case "store":
        locals.set(step.name, pop());
        break;
      case "field":
        push(field(pop(), step.key));
        break;
      case "unary":
        push(unary(step.operator, pop()));
        break;
      case "binary": {
        const right = pop();
        push(binary(step.operator, pop(), right));
        break;
      }
      case "array":
        push(stack.splice(stack.length - step.count));
        break;
      case "object": {
        const values = stack.splice(stack.length - step.keys.length);
        const record: Record<string, Value> = {};
        for (const [i, key] of step.keys.entries()) record[key] = values[i] ?? null;
        push(plain(record));
        break;
      }
    }
  }
  const result = copyData(pop(), checkTime);
  checkTime();
  return result;
}

/** Интерпретирует только выражения блока script. Проба и запуск получают ошибку данных. */
export function runScript(node: AutomationNode, inputs: AutomationItem["fields"]): Value {
  try {
    return interpret(node, inputs);
  } catch (cause) {
    if (!(cause instanceof ScriptError)) throw cause;
    const error = new AutomationStoreError(422, cause.code, "config.code", node.nodeId);
    error.message = cause.message;
    throw error;
  }
}
