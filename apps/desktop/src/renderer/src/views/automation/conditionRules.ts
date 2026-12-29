import {
  AutomationId,
  type AutomationNode,
  type AutomationInputBinding as Binding,
} from "@luna/protocol";
import {
  bind,
  type Expr,
  remapExpression,
} from "../../../../../../../packages/core/src/automation/expressions.ts";
import { fieldReference } from "./bindingFields.ts";
import { publicName } from "./trialData.ts";

export const operators = new Map([
  ["==", "Равно"],
  ["!=", "Не равно"],
  [">", "Больше"],
  [">=", "Больше или равно"],
  ["<", "Меньше"],
  ["<=", "Меньше или равно"],
  ["contains", "Содержит"],
  ["!contains", "Не содержит"],
  ["yes", "Верно"],
  ["no", "Неверно"],
  ["null", "Равно null"],
  ["present", "Не равно null"],
]);
export type Rule = {
  id: string;
  path: string[];
  operator: string;
  value: string;
  numeric: boolean;
};
const blank: Rule = { id: "", path: [], operator: "==", value: "", numeric: false };

function parseExpression(
  binding: Extract<Binding, { kind: "expression" }>,
  sources: AutomationNode[] | undefined,
) {
  // Без графа используем сам парсер ядра для сбора ссылок, включая закреплённые ID.
  const ids = new Set<string>();
  if (!sources) {
    try {
      remapExpression(binding, (id) => {
        ids.add(id);
        return undefined;
      });
    } catch {
      return;
    }
  }
  const result = bind(
    binding.text,
    { nodes: sources ?? Array.from(ids, (nodeId) => ({ nodeId })) },
    binding.refs,
  );
  if (!("code" in result)) return result;
}

export function readRule(
  binding: Binding | undefined,
  sources: AutomationNode[] | undefined,
): Rule | undefined {
  if (!binding) return blank;
  if (binding.kind === "field" && binding.default === undefined)
    return { ...blank, id: binding.nodeId, path: [binding.field], operator: "yes" };
  if (binding.kind !== "expression") return;
  const expr = parseExpression(binding, sources);
  if (!expr) return;
  let field: Expr | undefined;
  let right: Expr | undefined;
  let operator: string;
  if (expr.kind === "binary" && operators.has(expr.op)) {
    field = expr.left;
    right = expr.right;
    operator = expr.op;
  } else {
    const negated = expr.kind === "unary" && expr.op === "!";
    const arg = negated ? expr.arg : expr;
    if (arg.kind === "call" && arg.name === "contains") {
      [field, right] = arg.args;
      operator = negated ? "!contains" : "contains";
    } else if (arg.kind === "field")
      return { ...blank, id: arg.nodeId, path: arg.path, operator: negated ? "no" : "yes" };
    else return;
  }
  if (field?.kind !== "field") return;
  const base = { ...blank, id: field.nodeId, path: field.path, operator };
  if (
    right?.kind === "unary" &&
    right.op === "-" &&
    right.arg.kind === "literal" &&
    typeof right.arg.value === "number"
  )
    return { ...base, numeric: true, value: String(-right.arg.value) };
  if (right?.kind !== "literal") return;
  if (typeof right.value === "number" || typeof right.value === "string")
    return { ...base, value: String(right.value), numeric: typeof right.value === "number" };
  if (operator !== "==" && operator !== "!=") return;
  if (right.value === null) return { ...base, operator: operator === "==" ? "null" : "present" };
  return { ...base, operator: right.value === (operator === "==") ? "yes" : "no" };
}

function comparison(rule: Rule) {
  const left = fieldReference(rule.id, rule.path);
  const right = rule.numeric
    ? String(Number(rule.value.replace(",", ".")))
    : JSON.stringify(rule.value);
  switch (rule.operator) {
    case "contains":
      return `contains(${left}, ${right})`;
    case "!contains":
      return `!contains(${left}, ${right})`;
    case "yes":
      return `${left} == true`;
    case "no":
      return `${left} == false`;
    case "null":
      return `${left} == null`;
    case "present":
      return `${left} != null`;
    default:
      return [left, rule.operator, right].join(" ");
  }
}
export function testName(value: string) {
  return (
    AutomationId.safeParse(value).success &&
    publicName(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

export type Draft = {
  manual: boolean;
  rule: Rule;
  raw: string;
  dirty?: "manual" | "visual" | undefined;
};

export function startDraft(binding: Binding | undefined, initial: Rule | undefined): Draft {
  const literal =
    binding?.kind === "literal" && typeof binding.value === "boolean" ? binding.value : undefined;
  return {
    rule: initial ?? blank,
    manual: !initial && (binding?.kind === "expression" || literal !== undefined),
    raw:
      binding?.kind === "expression" ? binding.text : literal === undefined ? "" : `{{${literal}}}`,
  };
}

export function hasChanges(draft: Draft, original: Draft) {
  if (!draft.dirty) return false;
  if (draft.dirty === "manual") return draft.raw.trim() !== original.raw.trim();
  const { rule } = draft;
  const saved = original.rule;
  return (
    rule.operator !== saved.operator ||
    fieldReference(rule.id, rule.path) !== fieldReference(saved.id, saved.path) ||
    (needsValue(rule.operator) && (rule.numeric !== saved.numeric || rule.value !== saved.value))
  );
}

export function toggleMode(
  draft: Draft,
  binding: Binding | undefined,
  sources: AutomationNode[] | undefined,
): Draft {
  const { rule, raw, dirty, manual } = draft;
  if (!manual && rule.id && (dirty === "visual" || (!dirty && !raw)))
    return { ...draft, manual: true, raw: `{{${comparison(rule)}}}` };
  if (manual && dirty === "manual") {
    const parsed = readRule(
      {
        ...(binding?.kind === "expression" ? binding : {}),
        kind: "expression",
        text: raw.trim(),
      },
      sources,
    );
    return { ...draft, manual: false, rule: parsed ?? blank };
  }
  return { ...draft, manual: !manual };
}

export function numberValue(value: string) {
  if (!/^[+-]?\d+(?:[.,]\d+)?(?:e[+-]?\d+)?$/i.test(value)) return;
  const n = Number(value.replace(",", "."));
  if (Number.isFinite(n)) return n;
}

export function needsValue(operator: string) {
  return !["yes", "no", "null", "present"].includes(operator);
}

export function numericComparison(rule: Rule) {
  return rule.numeric && ["==", "!=", ">", "<", ">=", "<="].includes(rule.operator);
}

// Для пробы и применения собираем одно и то же выражение.
export function compileDraft(
  { manual, rule, raw }: Draft,
  binding: Binding | undefined,
  sources: AutomationNode[] | undefined,
  selected: boolean,
): Binding | string {
  if (!manual) {
    if (
      !testName(rule.id) ||
      rule.path.some((key) => !key || !publicName(key)) ||
      (!rule.path.length && !selected)
    )
      return "Выберите шаг и поле для сравнения.";
    if (needsValue(rule.operator) && rule.numeric && numberValue(rule.value) === undefined)
      return "Введите конечное число.";
  }
  // Меняя порог или оператор, сохраняем исходную запись поля и refs. Ядро
  // подтверждает, что после подстановки получено ровно нужное сравнение.
  if (!manual && numericComparison(rule) && binding?.kind === "expression") {
    const value = String(numberValue(rule.value));
    const text = binding.text.replace(
      /(?:==|!=|[<>]=?)(\s*)-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s*\}\}$)/,
      (_, space) => rule.operator + space + value,
    );
    const next = { ...binding, text };
    const parsed = readRule(next, sources);
    if (
      parsed?.numeric &&
      parsed.value === value &&
      parsed.operator === rule.operator &&
      fieldReference(parsed.id, parsed.path) === fieldReference(rule.id, rule.path)
    )
      return next;
  }
  const text = manual ? raw.trim() : `{{${comparison(rule)}}}`;
  const next: Extract<Binding, { kind: "expression" }> = {
    ...(manual && binding?.kind === "expression" ? binding : {}),
    kind: "expression",
    text,
  };
  const result = parseExpression(next, sources);
  if (
    !result ||
    result.kind === "template" ||
    (result.kind === "literal" && typeof result.value !== "boolean") ||
    (result.kind === "binary" && ["+", "-", "*", "/", "%"].includes(result.op)) ||
    (result.kind === "call" && result.name !== "contains") ||
    (result.kind === "unary" && result.op !== "!")
  )
    return "Нужно логическое выражение в {{…}}. Проверьте шаг и поле.";
  return next;
}
