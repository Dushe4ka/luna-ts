/** @jsxImportSource react */
import type { AutomationGraph, AutomationNode, AutomationValue as Value } from "@luna/protocol";
import { type CSSProperties, useEffect, useEffectEvent, useState } from "react";
import { automationCatalog } from "../../../../../../../packages/core/src/automation/catalog.ts";
import {
  bind,
  type Expr,
  resolveInputs,
} from "../../../../../../../packages/core/src/automation/expressions.ts";
import {
  type AutomationCondition,
  advanceLoop,
  checkCondition,
  selectPorts,
} from "../../../../../../../packages/core/src/automation/flow.ts";
import { own } from "../../../../../../../packages/core/src/automation/values.ts";
import { fieldReference, formatValue } from "./bindingFields.ts";
import { cardKey } from "./Catalog.tsx";
import { numberValue, numericComparison, type Rule, testName } from "./conditionRules.ts";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import { portNames } from "./Graph.tsx";
import { hiddenTrialField, type Outputs, previewValue, publicName } from "./trialData.ts";

const catalog = automationCatalog();
const numbers = new Intl.NumberFormat("ru-RU", { maximumSignificantDigits: 17 });

function scale(value: number, sample: number, text: string) {
  const size = Math.max(Math.abs(value), Math.abs(sample));
  const order = size ? Math.ceil(Math.log10(size)) : 2;
  const limit = 10 ** order;
  const max = size >= limit ? limit * 2 : limit;
  const fractional = text.split(/[.,]/)[1]?.length ?? 0;
  const coarse = 10 ** (order - 2);
  // Точность закреплена за всей шкалой, включая переход через целое.
  const step = /e/i.test(text)
    ? "any"
    : fractional || !Number.isInteger(value / coarse)
      ? Math.min(coarse, 10 ** -fractional)
      : coarse;
  return { min: value < 0 || sample < 0 ? -max : 0, max, step };
}

export function Threshold({
  value,
  sample,
  change,
}: {
  value: string;
  sample: Value | undefined;
  change: (value: string) => void;
}) {
  const n = numberValue(value) ?? 0;
  const example = typeof sample === "number" ? sample : 0;
  // Во время перетаскивания шкала остаётся неподвижной. Ввод с клавиатуры
  // в соседнее поле задаёт новый диапазон и сохраняет точность числа.
  const [drag, setDrag] = useState<{ value: number; range: ReturnType<typeof scale> }>();
  const range = drag?.value === n ? drag.range : scale(n, example, value);
  const { min, max, step } = range;
  if (!Number.isFinite(max - min) || !step) return null;
  const percent = 100 * ((n - min) / (max - min));
  return (
    <input
      type="range"
      className="ae-condition-rail"
      aria-label="Порог сравнения"
      min={min}
      max={max}
      step={step}
      value={n}
      style={{ "--ae-fill": `${percent}%` } as CSSProperties}
      onInput={(e) => {
        setDrag({ value: Number(e.currentTarget.value), range });
        change(e.currentTarget.value);
      }}
    />
  );
}

function dependsOnHidden(expr: Expr, hidden: (id: string, path: string[]) => boolean): boolean {
  switch (expr.kind) {
    case "field":
      return hidden(expr.nodeId, expr.path);
    case "binary":
      return dependsOnHidden(expr.left, hidden) || dependsOnHidden(expr.right, hidden);
    case "unary":
      return dependsOnHidden(expr.arg, hidden);
    case "call":
      return expr.args.some((arg) => dependsOnHidden(arg, hidden));
    case "template":
      return expr.parts.some((part) => dependsOnHidden(part, hidden));
    case "literal":
      return false;
  }
}

// Копируем только путь до примера. Соседние поля нужны другим ветвям,
// а исходная проба хранит сведения о скрытых зависимостях.
function withExample(
  current: Value | undefined,
  path: readonly string[],
  value: number,
  depth = 0,
): Value | undefined {
  const key = path[depth];
  if (key === undefined) return value;
  if (current !== undefined && (current === null || typeof current !== "object")) return;
  const parent = current ?? {};
  const child = withExample(own<Value>(parent, key), path, value, depth + 1);
  if (child === undefined) return;
  if (!Array.isArray(parent)) return { ...parent, [key]: child };
  if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > parent.length) return;
  const copy = parent.slice();
  copy[Number(key)] = child;
  return copy;
}

function route(
  node: AutomationNode,
  sources: AutomationNode[] | undefined,
  outputs: Outputs | undefined,
  local: { rule: Rule; value: number } | undefined,
) {
  try {
    const fields: Record<string, Value> = Object.create(null);
    for (const source of sources ?? []) {
      const step = outputs?.get(source);
      if (step) fields[source.nodeId] = step.value;
    }
    if (local) {
      const { rule, value } = local;
      const next = withExample(fields[rule.id], rule.path, value);
      if (next === undefined) return [];
      fields[rule.id] = next;
    }
    const scope = { nodes: sources ?? Object.keys(fields).map((nodeId) => ({ nodeId })) };
    function hidden(id: string, path: string[]) {
      const source = sources?.find((s) => s.nodeId === id);
      const output = source && outputs?.get(source);
      return (!output && local?.rule.id !== id) || hiddenTrialField(output, path);
    }
    const parsed = new Map<string, Expr>();
    for (const [key, binding] of Object.entries(node.inputs)) {
      if (binding.kind === "expression") {
        const expr = bind(binding.text, scope, binding.refs);
        if ("code" in expr || dependsOnHidden(expr, hidden)) return [];
        parsed.set(key, expr);
      }
      if (binding.kind === "field" && hidden(binding.nodeId, [binding.field])) return [];
      if (binding.kind === "auto" && scope.nodes.some((s) => hidden(s.nodeId, [key]))) return [];
    }
    const inputs = resolveInputs(node.inputs, { id: "preview", fields }, scope, parsed);
    const resolve = (key: string) => inputs[key] ?? null;
    if (node.type === "if") {
      const condition = (node.config.condition ?? inputs.condition) as AutomationCondition;
      return [checkCondition(condition, resolve) ? "yes" : "no"];
    }
    if (node.type === "switch" && Array.isArray(node.config.cases)) {
      const cases = node.config.cases.map((entry) =>
        typeof entry === "string"
          ? { port: entry, when: entry }
          : (entry as { port: string; when: AutomationCondition }),
      );
      return selectPorts(cases, node.config.mode === "all" ? "all" : "first", resolve);
    }
    const { kind } = node.config;
    if (
      node.type === "loop" &&
      (kind === "while" || kind === "until") &&
      typeof inputs.condition === "boolean"
    ) {
      // Для until первое вычисление, влияющее на выход, идёт после тела.
      return [
        advanceLoop(
          { kind },
          {
            index: kind === "until" ? 1 : 0,
            steps: 0,
            condition: inputs.condition,
            control: "next",
            cancelled: false,
          },
        ).port,
      ];
    }
  } catch {
    // Незаконченный ввод, скрытые поля и несовместимые типы не означают «Нет».
  }
  return [];
}

type Props = {
  node: AutomationNode | undefined;
  graph: AutomationGraph | undefined;
  sources: AutomationNode[] | undefined;
  outputs: Outputs | undefined;
  rule: Rule | undefined;
  sample: Value | undefined;
  simulated: boolean | undefined;
  select: ((id: string) => void) | undefined;
  onPreview: ((port: string | null) => void) | undefined;
};

function NextStep({ target, select }: { target: AutomationNode; select: Props["select"] }) {
  const card = catalog.get(cardKey(target));
  const name =
    previewValue(target.label?.trim() || card?.title || target.type) ??
    card?.title ??
    "Следующий шаг";
  const content = (
    <>
      <BlockIcon type={target.type} category={card?.category} size={17} />
      {String(name)}
    </>
  );
  return select ? (
    <button type="button" onClick={() => select(target.nodeId)}>
      {content}
    </button>
  ) : (
    <span className="ae-condition-target">{content}</span>
  );
}

export function ConditionPreview({
  node,
  graph,
  sources,
  outputs,
  rule,
  sample,
  simulated,
  select,
  onPreview,
}: Props) {
  const [example, setExample] = useState({ field: "", text: "" });
  const field =
    rule && numericComparison(rule) && testName(rule.id) && rule.path.every(publicName)
      ? fieldReference(rule.id, rule.path)
      : undefined;
  const source = rule && sources?.find((s) => s.nodeId === rule.id);
  const canEnter =
    field &&
    sample === undefined &&
    rule &&
    !hiddenTrialField(source && outputs?.get(source), rule.path);
  const text = canEnter && field === example.field ? example.text : "";
  const number = numberValue(text);
  const local = rule && number !== undefined ? { rule, value: number } : undefined;
  const ports = node && (!canEnter || local) ? route(node, sources, outputs, local) : [];
  const port = ports.length === 1 ? (ports[0] ?? null) : null;
  const notify = useEffectEvent((value: string | null) => onPreview?.(value));
  useEffect(() => {
    notify(port);
  }, [port]);
  useEffect(() => () => notify(null), []);

  const value = number ?? sample;
  const caption =
    value === undefined
      ? undefined
      : typeof value === "number"
        ? numbers.format(value)
        : formatValue(value);
  return (
    <div className="ae-condition-preview">
      {canEnter && (
        <label>
          Число для примера
          <input
            inputMode="decimal"
            placeholder="Введите число"
            value={text}
            aria-invalid={!!text && number === undefined}
            onInput={(e) => setExample({ field, text: e.currentTarget.value })}
          />
        </label>
      )}
      <div role="status" aria-label="Маршрут на примере" aria-atomic="true">
        {!ports.length && (
          <small>
            {!node
              ? "Завершите условие для проверки."
              : canEnter
                ? text && number === undefined
                  ? "Введите конечное число."
                  : !text
                    ? "Пример не сохранится в схеме."
                    : "Проверьте поля и типы данных."
                : "Для проверки нужны подходящие данные пробы."}
          </small>
        )}
        {!!ports.length && (
          <small
            className={
              !simulated && caption !== undefined && node?.config.kind !== "until"
                ? "ae-condition-caption"
                : undefined
            }
          >
            {node?.config.kind === "until"
              ? "После первого повтора"
              : simulated
                ? "На данных имитации"
                : "Проверка на примере"}
          </small>
        )}
        {ports.map((name) => {
          const edges =
            graph?.edges.filter(({ from }) => from.nodeId === node?.nodeId && from.port === name) ??
            [];
          return (
            <div className="ae-condition-route" key={name}>
              {caption !== undefined && (
                <>
                  <strong>{caption}</strong>
                  <Glyph name="right" size={14} />
                </>
              )}
              <span className="ae-condition-port" data-no={name === "no"}>
                {String(previewValue(portNames.get(name) ?? name) ?? "Выход")}
              </span>
              {edges.map(({ to }) => {
                const target = graph?.nodes.find((n) => n.nodeId === to.nodeId);
                return (
                  <span className="ae-condition-next" key={JSON.stringify([to.nodeId, to.port])}>
                    <Glyph name="right" size={14} />
                    {target ? <NextStep target={target} select={select} /> : "Шаг не найден"}
                  </span>
                );
              })}
              {graph && !edges.length && <small>Ветка закончится здесь</small>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
