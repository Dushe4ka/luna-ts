import type {
  AutomationExpressionRef,
  AutomationInputBinding,
  AutomationItem,
  AutomationNode,
  AutomationPort,
  AutomationValue as Value,
} from "@luna/protocol";
import {
  AutomationExpressionError,
  accepts,
  bool,
  checked,
  checkKey,
  comparisonTimes,
  type Diagnostic,
  fail,
  finite,
  own,
  readField,
  stringValue,
  timestamp,
} from "./values.ts";

export { AutomationExpressionError, type Diagnostic } from "./values.ts";

type Ports = Readonly<Record<string, AutomationPort>>;
type Source = Pick<AutomationNode, "nodeId" | "label"> & { outputs?: Ports };

/** Только предыдущие шаги, доступные на данном пути. Можно передать описания портов. */
export interface Scope {
  nodes: readonly Source[];
  inputs?: Ports;
}

const PRECEDENCE = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "==": 4,
  "!=": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7,
};
const ARITY = { trim: 1, upper: 1, lower: 1, length: 1, contains: 2, timestamp: 1 };
const MAX_DEPTH = 32;
const MAX_OPERATIONS = 1024;
type Operator = keyof typeof PRECEDENCE;
type Builtin = keyof typeof ARITY;

type Field = { kind: "field"; nodeId: string; path: string[]; port?: AutomationPort };

export type Expr =
  | { kind: "literal"; value: string | number | boolean | null }
  | Field
  | { kind: "unary"; op: "!" | "-" | "+"; arg: Expr }
  | { kind: "binary"; op: Operator; left: Expr; right: Expr }
  | { kind: "call"; name: Builtin; args: Expr[] }
  | { kind: "template"; parts: Expr[] };

function output(source: Source, field: string | undefined): AutomationPort | undefined {
  if (!source.outputs) return undefined;
  if (field === undefined) fail("type");
  const port = own(source.outputs, field);
  if (!port) fail("missing");
  if (port.type === "flow") fail("type");
  return port;
}

function candidates(scope: Scope, name: string, byId: boolean) {
  checkKey(name);
  return scope.nodes.filter((n) => n.nodeId === name || (!byId && n.label === name));
}

function lookup(scope: Scope, name: string, byId: boolean): Source {
  const matches = candidates(scope, name, byId);
  if (matches.length > 1) fail("ambiguous");
  const source = matches[0];
  if (!source) fail("missing");
  checkKey(source.nodeId);
  return source;
}

function parse(text: string, scope: Scope, refs: readonly AutomationExpressionRef[] = []): Expr {
  const pinned = new Map(refs.map(({ name, nodeId }) => [name, nodeId]));
  if (pinned.size !== refs.length) fail("ambiguous");
  return parseText(text, (name, byId) => {
    // Потерянный ID нельзя молча заменить новым обладателем прежней подписи.
    const target = byId ? undefined : pinned.get(name);
    return lookup(scope, target ?? name, byId || target !== undefined);
  });
}

function parseText(
  text: string,
  resolve: (name: string, byId: boolean) => Source,
  visit?: (
    start: number,
    end: number,
    id: string,
    byId: boolean,
    source: Source,
    path: readonly string[],
  ) => void,
): Expr {
  stringValue(text);
  // Лексер останавливается на }} вне строк. Внешний текст не проходит через лексер.
  const tokens =
    /\s*(\}\}|\?\?|\|\||&&|==|!=|<=|>=|[()[\].,!<>+*/%-]|"(?:[^"\\\r\n]|\\.)*"|(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[\p{L}_][\p{L}\p{M}\d_]*)/uy;
  let token = "";
  let lastEnd = 0;
  let budget = MAX_OPERATIONS;
  function next(): string {
    const previous = token;
    lastEnd = tokens.lastIndex;
    const match = tokens.exec(text);
    token = match?.[1] ?? fail("syntax");
    return previous;
  }
  function take(expected: string): boolean {
    if (token !== expected) return false;
    next();
    return true;
  }
  function quoted(): string {
    const raw = next();
    if (!raw.startsWith('"')) fail("syntax");
    try {
      return JSON.parse(raw);
    } catch {
      fail("syntax");
    }
  }
  function name(): string {
    if (!/^[\p{L}_]/u.test(token)) fail("syntax");
    return next();
  }
  function field(id: string, byId: boolean, start: number): Expr {
    const path: string[] = [];
    while (token === "." || token === "[") {
      if (path.length >= MAX_DEPTH || --budget < 0) fail("limit");
      let key: string;
      if (take(".")) key = name();
      else {
        next();
        key = /^(?:0|[1-9]\d*)$/.test(token) ? next() : quoted();
        if (!take("]")) fail("syntax");
      }
      checkKey(key);
      path.push(key);
    }
    checkKey(id);
    const source = resolve(id, byId);
    visit?.(start, lastEnd, id, byId, source, path);
    const port = output(source, path[0]);
    const ref: Field = { kind: "field", nodeId: source.nodeId, path };
    if (port) ref.port = { ...port };
    return ref;
  }
  function atom(depth: number): Expr {
    if (take("(")) {
      const value = read(depth + 1);
      if (!take(")")) fail("syntax");
      return value;
    }
    if (token === "!" || token === "-" || token === "+") {
      const op = token;
      next();
      return { kind: "unary", op, arg: read(depth + 1, 8) };
    }
    if (token.startsWith('"')) return { kind: "literal", value: quoted() };
    if (/^\d/.test(token)) return { kind: "literal", value: finite(Number(next())) };
    if (take("true")) return { kind: "literal", value: true };
    if (take("false")) return { kind: "literal", value: false };
    if (take("null")) return { kind: "literal", value: null };
    const start = tokens.lastIndex - token.length;
    if (take("[")) {
      const id = quoted();
      if (!take("]")) fail("syntax");
      return field(id, true, start);
    }
    const id = name();
    if (!take("(")) return field(id, false, start);
    if (!Object.hasOwn(ARITY, id)) fail("syntax");
    const fn = id as Builtin;
    const args = [read(depth + 1)];
    if (ARITY[fn] === 2) {
      if (!take(",")) fail("syntax");
      args.push(read(depth + 1));
    }
    if (!take(")")) fail("syntax");
    return { kind: "call", name: fn, args };
  }

  function read(depth: number, min = 1): Expr {
    if (depth > MAX_DEPTH || --budget < 0) fail("limit");
    let left = atom(depth);
    while (Object.hasOwn(PRECEDENCE, token)) {
      const op = token as Operator;
      const rank = PRECEDENCE[op];
      if (rank < min) break;
      next();
      const right = read(depth + 1, op === "??" ? rank : rank + 1);
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  const parts: Expr[] = [];
  let position = 0;
  let literal = "";
  for (;;) {
    const start = text.indexOf("{{", position);
    if (start < 0) break;
    if (start > position && text[start - 1] === "\\") {
      literal += `${text.slice(position, start - 1)}{{`;
      position = start + 2;
      continue;
    }
    literal += text.slice(position, start);
    if (literal) parts.push({ kind: "literal", value: literal });
    literal = "";
    tokens.lastIndex = start + 2;
    next();
    parts.push(read(1));
    if (token !== "}}") fail("syntax");
    position = tokens.lastIndex;
  }
  literal += text.slice(position);
  if (literal || !parts.length) parts.push({ kind: "literal", value: literal });
  const result: Expr = parts.length === 1 && parts[0] ? parts[0] : { kind: "template", parts };
  checkTree(result);
  return result;
}

// Учитываем и длинные цепочки левоассоциативных операций, которые парсер строит
// без рекурсии. Остаток бюджета расходуется на поиск по спискам при выполнении.
function checkTree(expr: Expr): number {
  let budget = MAX_OPERATIONS;
  function visit(node: Expr, depth: number): void {
    if (depth > MAX_DEPTH || --budget < 0) fail("limit");
    switch (node.kind) {
      case "binary":
        visit(node.left, depth + 1);
        visit(node.right, depth + 1);
        break;
      case "unary":
        visit(node.arg, depth + 1);
        break;
      case "template":
        for (const part of node.parts) visit(part, depth + 1);
        break;
      case "call":
        for (const arg of node.args) visit(arg, depth + 1);
        break;
      case "field":
        budget -= node.path.length;
        if (node.path.length > MAX_DEPTH || budget < 0) fail("limit");
        break;
      case "literal":
        break;
    }
  }
  visit(expr, 1);
  return budget;
}

/** Выражения в {{…}}, остальные символы остаются текстом. ["id"] выбирает узел явно. */
export function bind(
  text: string,
  scope: Scope,
  refs?: readonly AutomationExpressionRef[],
): Expr | Diagnostic {
  try {
    return parse(text, scope, refs);
  } catch (e) {
    if (e instanceof AutomationExpressionError) return { code: e.code };
    throw e;
  }
}

type ExpressionBinding = Extract<AutomationInputBinding, { kind: "expression" }>;

/** Сохраняем только имена, прочитанные парсером, включая выражения в шаблонах. */
export function stabilizeExpression(binding: ExpressionBinding, scope: Scope): ExpressionBinding {
  const pinned = new Map(binding.refs?.map(({ name, nodeId }) => [name, nodeId]));
  const used = new Map<string, string>();
  try {
    parseText(binding.text, (name, byId) => {
      if (byId) return { nodeId: name };
      const matches = candidates(scope, name, false);
      const id = pinned.get(name) ?? (matches.length === 1 ? matches[0]?.nodeId : undefined);
      // Отсутствующее или неоднозначное имя не мешает сохранить остальные привязки.
      if (id !== undefined) used.set(name, id);
      return { nodeId: id ?? name };
    });
  } catch (error) {
    // Неполный черновик можно сохранить. Диагностику вернёт компилятор.
    if (error instanceof AutomationExpressionError) return binding;
    throw error;
  }
  const updated: ExpressionBinding = { kind: "expression", text: binding.text };
  if (used.size) updated.refs = Array.from(used, ([name, nodeId]) => ({ name, nodeId }));
  return updated;
}

/** Меняем только разобранные ссылки в выражении. Строки и текст шаблона остаются как есть. */
export function remapExpression(
  binding: ExpressionBinding,
  map: (
    id: string,
    port: string | undefined,
  ) => { nodeId: string; port?: string | undefined } | undefined,
): ExpressionBinding {
  const pinned = new Map(binding.refs?.map(({ name, nodeId }) => [name, nodeId]));
  const used = new Set<string>();
  let cursor = 0;
  let text = "";
  parseText(
    binding.text,
    (name, byId) => ({ nodeId: byId ? name : (pinned.get(name) ?? name) }),
    (start, end, id, byId, source, path) => {
      const redirect = map(source.nodeId, path[0]);
      if (!redirect) {
        if (!byId) used.add(id);
        return;
      }
      const parts = [redirect.nodeId];
      if (redirect.port !== undefined) parts.push(redirect.port);
      parts.push(...path.slice(1));
      text +=
        binding.text.slice(cursor, start) + parts.map((s) => `[${JSON.stringify(s)}]`).join("");
      cursor = end;
    },
  );
  if (!cursor) return binding;
  const refs = binding.refs?.filter((r) => used.has(r.name));
  return {
    kind: "expression",
    text: text + binding.text.slice(cursor),
    ...(refs?.length ? { refs } : {}),
  };
}

function binary(op: Operator, a: Value, b: Value): Value {
  switch (op) {
    case "+":
      return finite(finite(a) + finite(b));
    case "-":
      return finite(finite(a) - finite(b));
    case "*":
      return finite(finite(a) * finite(b));
    case "/":
      return finite(finite(a) / finite(b));
    case "%":
      return finite(finite(a) % finite(b));
    case "==":
    case "!=":
      if ((a !== null && typeof a === "object") || (b !== null && typeof b === "object"))
        fail("type");
      return op === "==" ? a === b : a !== b;
    case "<":
    case ">":
    case "<=":
    case ">=": {
      const strings = typeof a === "string" && typeof b === "string";
      const left = strings ? a : finite(a);
      const right = strings ? b : finite(b);
      if (op === "<") return left < right;
      if (op === ">") return left > right;
      if (op === "<=") return left <= right;
      return left >= right;
    }
    default:
      return fail("syntax");
  }
}

function call(fn: Builtin, args: Value[], spend: (count: number) => void): Value {
  if (!Object.hasOwn(ARITY, fn) || args.length !== ARITY[fn]) fail("syntax");
  const [a, b] = args;
  if (a === undefined) fail("syntax");
  switch (fn) {
    case "length":
      return Array.isArray(a) ? a.length : stringValue(a).length;
    case "upper":
      return stringValue(stringValue(a).toUpperCase());
    case "lower":
      return stringValue(stringValue(a).toLowerCase());
    case "trim":
      return stringValue(a).trim();
    case "contains": {
      if (b === undefined) fail("syntax");
      if (!Array.isArray(a)) return stringValue(a).includes(stringValue(b));
      spend(a.length);
      for (let i = 0; i < a.length; i++) {
        if (own(a, String(i)) === b) return true;
      }
      return false;
    }
    case "timestamp":
      return finite(timestamp(a));
  }
}

function required(value: Value | undefined): Value {
  return value === undefined ? fail("missing") : value;
}

function compute(expr: Expr, item: AutomationItem, scope?: Scope): Value {
  let budget = checkTree(expr);
  function spend(count: number) {
    budget -= count;
    if (budget < 0) fail("limit");
  }
  function field(node: Field): Value | undefined {
    const source = scope && lookup(scope, node.nodeId, true);
    const port = source && output(source, node.path[0]);
    return readField(item, node.nodeId, node.path, port ?? node.port);
  }
  function run(node: Expr): Value {
    switch (node.kind) {
      case "literal":
        return node.value;
      case "field":
        return required(field(node));
      case "unary": {
        const arg = run(node.arg);
        if (node.op === "!") return !bool(arg);
        return node.op === "-" ? -finite(arg) : finite(arg);
      }
      case "binary": {
        const { op, left, right } = node;
        if (op === "??") {
          const value = left.kind === "field" ? field(left) : run(left);
          return value ?? run(right);
        }
        if (op === "&&") return bool(run(left)) && bool(run(right));
        if (op === "||") return bool(run(left)) || bool(run(right));
        const a = run(left),
          b = run(right);
        if (
          typeof a === "string" &&
          typeof b === "string" &&
          ["==", "!=", "<", "<=", ">", ">="].includes(op)
        ) {
          const leftType = left.kind === "field" ? left.port?.type : undefined;
          const rightType = right.kind === "field" ? right.port?.type : undefined;
          const times = comparisonTimes(a, b, leftType, rightType);
          if (times) return binary(op, times[0], times[1]);
        }
        return binary(op, a, b);
      }
      case "call":
        return call(node.name, node.args.map(run), spend);
      case "template": {
        let text = "";
        for (const part of node.parts) {
          const value = run(part);
          if (typeof value === "object") fail("type");
          text = stringValue(text + String(value));
        }
        return text;
      }
    }
  }
  return run(expr);
}

/** Недоступное поле даёт ошибку missing. Оператор ?? имеет ленивую правую часть. */
export function evaluate(expr: Expr, item: AutomationItem): Value {
  return checked(compute(expr, item));
}

function automatic(name: string, item: AutomationItem, scope?: Scope): Value {
  if (!scope) return required(own(item.fields, name));
  const port = scope.inputs && own(scope.inputs, name);
  const candidates = scope.nodes.filter((source) => {
    if (source.outputs) {
      const output = own(source.outputs, name);
      return (
        output &&
        output.type !== "flow" &&
        (!port ||
          ((port.type === "any" || port.type === output.type) &&
            !!port.multiple === !!output.multiple &&
            !(output.nullable && !port.nullable)))
      );
    }
    const value = readField(item, source.nodeId, [name]);
    return value !== undefined && (!port || accepts(port, value));
  });
  if (candidates.length > 1) fail("ambiguous");
  const source = candidates[0];
  if (!source) fail("missing");
  return required(readField(item, source.nodeId, [name], output(source, name)));
}

/**
 * Разрешает входы шага. Для графа передайте доступные узлы и bindings.get(nodeId)
 * из компилятора. Вне графа auto берёт одноимённое поле текущего элемента.
 */
export function resolveInputs(
  inputs: AutomationNode["inputs"],
  item: AutomationItem,
  scope?: Scope,
  bindings?: ReadonlyMap<string, Expr>,
): AutomationItem["fields"] {
  const result: AutomationItem["fields"] = {};
  for (const [name, port] of Object.entries(scope?.inputs ?? {})) {
    if (port.required && port.type !== "flow" && !Object.hasOwn(inputs, name)) fail("missing");
  }
  for (const [name, binding] of Object.entries(inputs)) {
    checkKey(name);
    const port = scope?.inputs && own(scope.inputs, name);
    if (scope?.inputs && (!port || port.type === "flow")) fail("type");
    let value: Value;
    switch (binding.kind) {
      case "auto":
        value = automatic(name, item, scope);
        break;
      case "literal":
        value = binding.value;
        break;
      case "field": {
        const source = scope?.nodes.find((n) => n.nodeId === binding.nodeId);
        const declared = source && output(source, binding.field);
        const field =
          scope && !source ? undefined : readField(item, binding.nodeId, [binding.field], declared);
        value = required(field === undefined ? binding.default : field);
        break;
      }
      case "expression": {
        const bound = bindings?.get(name);
        const expr =
          bound ??
          parse(
            binding.text,
            scope ?? { nodes: Object.keys(item.fields).map((nodeId) => ({ nodeId })) },
            binding.refs,
          );
        value = compute(expr, item, bound ? scope : undefined);
        break;
      }
    }
    result[name] = checked(value, port);
  }
  return result;
}
