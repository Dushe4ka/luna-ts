import { bindAutomation, evaluateAutomation, remapExpression } from "@luna/core";
import {
  AutomationId,
  type AutomationNode,
  type AutomationValue,
  EventRule,
  MAX_COLUMNS,
  transformFor,
} from "@luna/protocol";
import { localData } from "./local.ts";
import { runTransform, validateTransformArguments } from "./transforms.ts";

const dynamic = Symbol("dynamic");
const dynamicNumber = Symbol("number");
const dynamicText = Symbol("string");
const dynamicBool = Symbol("boolean");
type Expr = Parameters<typeof evaluateAutomation>[0];
type Input =
  | AutomationValue
  | typeof dynamic
  | typeof dynamicNumber
  | typeof dynamicText
  | typeof dynamicBool
  | undefined;

// Для выражений со ссылками известен только тип результата операции.
function expressionInput(expr: Expr): Input {
  switch (expr.kind) {
    case "field":
      return dynamic;
    case "literal":
      return expr.value;
    case "template":
      return dynamicText;
    case "unary":
      return expr.op === "!" ? dynamicBool : dynamicNumber;
    case "binary":
      // У поля слева тип неизвестен, даже если справа задана константа.
      if (expr.op === "??") return expressionInput(expr.left) ?? expressionInput(expr.right);
      return ["+", "-", "*", "/", "%"].includes(expr.op) ? dynamicNumber : dynamicBool;
    case "call":
      if (expr.name === "contains") return dynamicBool;
      return expr.name === "length" || expr.name === "timestamp" ? dynamicNumber : dynamicText;
  }
}

// Ссылки уже проверены компилятором. Без данных запуска можно вычислить только константы.
function input(node: AutomationNode, key: string): Input {
  if (!Object.hasOwn(node.inputs, key)) return;
  const binding = node.inputs[key];
  if (binding?.kind === "literal") return binding.value;
  if (binding?.kind !== "expression") return dynamic;
  const ids = new Set<string>();
  remapExpression(binding, (id) => {
    ids.add(id);
    return undefined;
  });
  const nodes = Array.from(ids, (nodeId) => ({ nodeId }));
  const expr = bindAutomation(binding.text, { nodes }, binding.refs);
  if ("code" in expr) throw Error("invalid_expression");
  if (ids.size) return expressionInput(expr);
  return evaluateAutomation(expr, { id: "constant", fields: {} });
}

function bool(value: Input) {
  return value === dynamic || value === dynamicBool || typeof value === "boolean";
}

// В отличие от вычисления, проверяем обе ветви даже после false в and или true в or.
function condition(value: Input, predicate: (key: string) => boolean) {
  let remaining = 1024;
  function valid(c: Input, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (bool(c) || c === dynamicText) return true;
    if (typeof c === "string") return predicate(c);
    if (!c || typeof c !== "object" || Object.keys(c).length !== 1) return false;
    if ("not" in c) return valid(c.not, depth + 1);
    const group = "and" in c ? c.and : "or" in c ? c.or : undefined;
    return (
      Array.isArray(group) && group.length > 0 && group.every((item) => valid(item, depth + 1))
    );
  }
  return valid(value, 0);
}

function validLoop(node: AutomationNode) {
  switch (node.config.kind) {
    case "repeat": {
      const count = input(node, "count") ?? node.config.count;
      return (
        count === dynamic ||
        count === dynamicNumber ||
        (typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 1000)
      );
    }
    case "each": {
      const items = input(node, "items");
      return items === dynamic || (Array.isArray(items) && items.length <= 1000);
    }
    case "while":
    case "until":
      return bool(input(node, "condition"));
    default:
      return false;
  }
}

function validCase(entry: AutomationValue, predicate: (key: string) => boolean) {
  if (typeof entry === "string") return predicate(entry);
  return (
    entry &&
    typeof entry === "object" &&
    "port" in entry &&
    AutomationId.safeParse(entry.port).success &&
    "when" in entry &&
    condition(entry.when, predicate)
  );
}

function validRow(row: Input) {
  if (row === dynamic) return true;
  if (!row || typeof row !== "object") return false;
  const cells = Object.values(row);
  return (
    cells.length > 0 &&
    cells.length <= MAX_COLUMNS &&
    cells.every((cell) => cell === null || typeof cell !== "object")
  );
}

/** Проверяем только обязательные чтения. В плане имена и подписи уже заменены на ID. */
function missingReadAmount(
  node: AutomationNode,
  sources: ReadonlyMap<string, AutomationNode>,
  expressions?: ReadonlyMap<string, Expr>,
) {
  function missing(id: string, field: string | undefined) {
    if (field !== "amount") return false;
    const source = sources.get(id);
    return (
      source?.type === "read" && (source.config.extract !== "amount" || source.config.as === "file")
    );
  }
  function requiresMissing(expr: Expr): boolean {
    switch (expr.kind) {
      case "field":
        return missing(expr.nodeId, expr.path[0]);
      case "literal":
        return false;
      case "template":
        return expr.parts.some(requiresMissing);
      case "call":
        return expr.args.some(requiresMissing);
      case "unary":
        return requiresMissing(expr.arg);
      case "binary": {
        const { op, left, right } = expr;
        // ?? допускает отсутствие самого поля, но не ошибку в выражении слева.
        if (op === "??" && left.kind === "field")
          return missing(left.nodeId, left.path[0]) && requiresMissing(right);
        if (requiresMissing(left)) return true;
        // При неизвестном значении слева правая часть может не вычисляться.
        const value = left.kind === "literal" ? left.value : undefined;
        if (op === "??" && value !== null) return false;
        if (op === "&&" && value !== true) return false;
        if (op === "||" && value !== false) return false;
        return requiresMissing(right);
      }
    }
  }
  return Object.entries(node.inputs).some(([key, binding]) => {
    if (binding.kind === "field")
      return binding.default === undefined && missing(binding.nodeId, binding.field);
    const expr = expressions?.get(key);
    return expr !== undefined && requiresMissing(expr);
  });
}

/** Статические требования исполнителей к предложению. Не читает файлы и не запускает граф. */
export function proposalInputIssue(
  node: AutomationNode,
  sources: ReadonlyMap<string, AutomationNode>,
  expressions?: ReadonlyMap<string, Expr>,
): string | undefined {
  const { type, config } = node;
  const predicates = new Map<string, boolean>();
  function predicate(key: string) {
    if (!predicates.has(key)) predicates.set(key, bool(input(node, key)));
    return predicates.get(key) === true;
  }
  try {
    if (missingReadAmount(node, sources, expressions)) return "missing_field";
    switch (type) {
      case "calculate": {
        const value = input(node, "value") ?? config.value;
        if (value == null) return "missing_value";
        if (value !== dynamic && value !== dynamicNumber && !Number.isFinite(value))
          return "invalid_value";
        break;
      }
      case "log":
      case "template":
      case "write":
      case "notify": {
        const text = input(node, "text") ?? config.text;
        if (text === dynamic || text === dynamicText) break;
        if (type === "notify")
          return typeof text === "string" && text.trim() && text.length <= 16384
            ? undefined
            : "invalid_notification";
        if (text == null) return "missing_text";
        if (typeof text !== "string" || (type !== "write" && text.length > 65536))
          return "invalid_text";
        break;
      }
      case "csv":
        if (!validRow(input(node, "row"))) return "invalid_row";
        break;
      case "ocr": {
        const page = input(node, "page") ?? config.page ?? 1;
        if (
          page !== dynamic &&
          page !== dynamicNumber &&
          (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1)
        )
          return "invalid_page";
        break;
      }
      case "transform": {
        if (config.extract !== "amount") break;
        const row = input(node, "row");
        const text = row === undefined ? input(node, "text") : undefined;
        if (row === dynamic || text === dynamic || text === dynamicText) break;
        if (typeof row === "symbol" || typeof text === "symbol") return "invalid_input";
        localData(
          {
            node,
            input: { id: "constant", fields: {} },
            inputs: row !== undefined ? { row } : { text: text ?? null },
          },
          { preview: true },
        );
        break;
      }
      case "if":
      case "filter": {
        const c = config.condition;
        if (type === "filter" && c && typeof c === "object" && "event" in c) {
          if (!EventRule.safeParse(c.event).success) return "invalid_condition";
        } else if (!condition(c ?? input(node, "condition"), predicate)) return "invalid_condition";
        // При заданном config.condition исполнитель читает inputs.condition только по имени.
        if (c != null && node.inputs.condition && !predicates.has("condition"))
          return "invalid_condition";
        break;
      }
      case "switch":
        if (
          !Array.isArray(config.cases) ||
          !config.cases.length ||
          !config.cases.every((entry) => validCase(entry, predicate)) ||
          (config.mode !== undefined && config.mode !== "first" && config.mode !== "all")
        )
          return "invalid_switch";
        break;
      case "loop":
        if (!validLoop(node)) return "invalid_loop";
        break;
      default:
        if (transformFor(type)) {
          const value = input(node, "value") ?? input(node, "text") ?? input(node, "items");
          if (typeof value === "symbol") validateTransformArguments(node);
          else runTransform(node, { value: value ?? null });
        }
    }
  } catch {
    return "invalid_input";
  }
}
