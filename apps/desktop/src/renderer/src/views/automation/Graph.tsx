/** @jsxImportSource react */
import {
  type AutomationCard,
  type AutomationGraph,
  type AutomationNode,
  AutomationValue,
} from "@luna/protocol";
import { memo, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cardKey } from "./Catalog.tsx";
import { numberValue, numericComparison, readRule } from "./conditionRules.ts";
import { type diagram, type Layout, type Outlet, type Point, type Step, stepsOf } from "./flow.ts";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import { NodeButton } from "./NodeButton.tsx";
import { previewValue, publicName, useTrialOutputs } from "./trialData.ts";
import { useTrialRoute } from "./trialRoute.ts";
import { useCanvas } from "./useCanvas.ts";
import "./canvas.css";

export type { Layout, Point } from "./flow.ts";

export const portNames = new Map(
  Object.entries({
    yes: "Да",
    no: "Нет",
    out: "Далее",
    approved: "Согласовано",
    rejected: "Отклонено",
    timeout: "Срок истёк",
    error: "Ошибка",
    body: "Тело цикла",
    done: "После цикла",
    default: "Иначе",
  }),
);
export function title(n: AutomationNode, cards: AutomationCard[]) {
  return n.label || cards.find((c) => cardKey(c) === cardKey(n))?.title || n.type;
}

const numbers = new Intl.NumberFormat("ru-RU", { maximumSignificantDigits: 17 });
const symbols = new Map([
  ["==", "="],
  ["!=", "≠"],
  [">=", "≥"],
  ["<=", "≤"],
]);

// На схему не переносим исходное выражение, текстовые литералы и данные пробы.
function amountCaption(node: AutomationNode, sources: AutomationNode[]) {
  const key = node.config.condition ?? "condition";
  if (typeof key !== "string" || !publicName(key)) return;
  const rule = readRule(node.inputs[key], sources);
  if (!rule || !numericComparison(rule) || rule.path.length !== 1 || rule.path[0] !== "amount")
    return;
  const threshold = numberValue(rule.value);
  if (threshold === undefined) return;
  const source = sources.find((n) => n.nodeId === rule.id);
  const rubles =
    source && ["read", "ocr"].includes(source.type) && source.config.extract === "amount";
  return `Сумма ${symbols.get(rule.operator) ?? rule.operator} ${numbers.format(threshold)}${rubles ? " ₽" : ""}`;
}

function caption({ node, card }: Step, sources: AutomationNode[]) {
  const { config, type, label } = node;
  if (card?.unavailable) return card.unavailable;
  if (type === "if") return amountCaption(node, sources) ?? "Выбор ветки";
  if ((type === "read" || type === "ocr") && config.extract === "amount") return "Сумма в рублях";
  if (type === "approval") return node.inputs.amount ? "Проверка суммы" : "Решение вручную";
  if (type === "file" && config.pattern === "*.pdf") return "Файлы PDF";
  if (type === "records" && config.operation === "upsert") return "Запись в таблицу";
  if (type === "notify") return config.target === "telegram" ? "В Telegram" : "Чат Luna";
  if (
    type === "schedule" &&
    config.rule &&
    typeof config.rule === "object" &&
    "time" in config.rule &&
    typeof config.rule.time === "string" &&
    /^\d{2}:\d{2}(:\d{2})?$/.test(config.rule.time)
  )
    return config.rule.time;
  if (["delay", "interval", "wait"].includes(type) && typeof config.seconds === "number")
    return `${config.seconds} с`;
  if (type === "loop" && typeof config.count === "number") return `Повторов · ${config.count}`;
  if (type === "parallel" && Array.isArray(config.branches))
    return `Ветвей · ${config.branches.length}`;
  if (["file", "table", "csv", "read", "write", "move"].includes(type)) {
    const path = previewValue(config.folder ?? config.path ?? null);
    if (typeof path === "string") return path === "." ? "Папка проекта" : path;
  }
  return (label ? card?.title : card?.category) ?? type;
}

type Props = {
  docked?: boolean | undefined;
  align?: (() => void) | undefined;
  checkUntil?: ((id: string) => void) | undefined;
  replace?: ((id: string) => void) | undefined;
  isTrigger?: ((id: string) => boolean) | undefined;
  saveBlock?: ((id: string) => void) | undefined;
  vacant?: ((id: string) => boolean) | undefined;
  previewPort?: string | null | undefined;
  graph: AutomationGraph;
  cards: AutomationCard[];
  positions: Layout;
  builder: boolean;
  raw?: boolean;
  selected: string;
  select: (id: string, focus?: "node" | "rename") => void;
  remove: (id: string) => void;
  insert: (index: number) => void;
  move: (id: string, p: Layout[string]) => void;
  append: (id: string, port: string) => void;
  activeEdge?: number | undefined;
  activeFrom?: { nodeId: string; port: string } | undefined;
};

function Description({ step, sources }: { step: Step; sources: AutomationNode[] }) {
  const name = step.node.label || step.card?.title || step.node.type;
  const hint = useMemo(() => caption(step, sources), [step, sources]);
  return (
    <>
      <span className="ae-tile">
        <BlockIcon type={step.node.type} category={step.card?.category} size={34} />
      </span>
      <span className="ae-label" title={`${name} · ${hint}`}>
        <strong>{name}</strong>
        <small>{hint}</small>
      </span>
    </>
  );
}

const Add = memo(function Add({
  step,
  outlet,
  actions,
  route,
  lit,
  x,
  y,
}: {
  step: Step;
  outlet: Outlet;
  actions: Props;
  route?: string | undefined;
  lit?: boolean;
  x?: number;
  y?: number;
}) {
  const { edge, target, port } = outlet;
  const { nodeId: id } = step.node;
  if (actions.vacant?.(id)) return null;
  const name = step.node.label || step.card?.title || step.node.type;
  const label = portNames.get(port) ?? port;
  const branch = port !== "out";
  const active =
    edge !== undefined
      ? actions.activeEdge === edge
      : actions.activeFrom?.nodeId === id && actions.activeFrom.port === port;
  const text = target
    ? `Вставить между ${id} и ${target}${branch ? ` · ${label}` : ""}`
    : `Добавить шаг после «${name}»${branch ? ` · ${label}` : ""}`;
  return (
    <button
      type="button"
      className={lit ? "ae-link ae-lit" : "ae-link"}
      data-outlet-id={id}
      data-route={route}
      data-free={edge === undefined}
      aria-label={text}
      title={target ? `Вставить шаг · ${label}` : text}
      aria-expanded={active}
      style={{ left: x, top: y }}
      onClick={() => (edge === undefined ? actions.append(id, port) : actions.insert(edge))}
    >
      <span>
        {branch && <b>{label}</b>}
        <Glyph name="plus" size={16} />
        {actions.builder && !target && "Добавить шаг"}
      </span>
    </button>
  );
});

function Steps({ steps, actions }: { steps: Step[]; actions: Props }) {
  const route = useTrialRoute(actions.graph);
  const rows: ReactNode[] = [];
  const incoming = new Map<string, ReactNode[]>();
  const shown = new Set<string>();
  const indent = (depth: number) => ({ marginInlineStart: `${Math.min(depth, 4) * 5}%` });
  for (const step of steps) {
    const { node } = step;
    const id = node.nodeId;
    shown.add(id);
    const name = node.label || step.card?.title || node.type;
    rows.push(incoming.get(id));
    rows.push(
      <div key={id} className="ae-step" data-route={route.node(id)} style={indent(step.indent)}>
        <div className="ae-list-node">
          <NodeButton
            actions={actions}
            name={name}
            nodeId={id}
            aria-pressed={id === actions.selected}
            onClick={(e) => {
              e.currentTarget.focus({ preventScroll: true });
              actions.select(id, e.detail ? "node" : undefined);
            }}
          >
            <Description step={step} sources={actions.graph.nodes} />
          </NodeButton>
        </div>
        {actions.raw && !actions.vacant?.(id) && (
          <details open={id === actions.selected}>
            <summary>Параметры · {id}</summary>
            <pre>
              {JSON.stringify(
                previewValue(
                  AutomationValue.safeParse({ inputs: node.inputs, config: node.config }).data ??
                    null,
                ),
                null,
                2,
              )}
            </pre>
          </details>
        )}
      </div>,
    );
    if (actions.vacant?.(id)) continue;
    for (const outlet of step.outlets) {
      const link = (
        <div
          key={JSON.stringify([id, outlet.port, outlet.edge])}
          className="ae-between"
          style={indent(step.indent)}
        >
          <Add step={step} outlet={outlet} actions={actions} route={route.edge(outlet.edge)} />
          {outlet.target && actions.raw && (
            <small>
              {id} → {outlet.target}
            </small>
          )}
        </div>
      );
      if (outlet.target && !shown.has(outlet.target)) {
        const group = incoming.get(outlet.target) ?? [];
        group.push(link);
        incoming.set(outlet.target, group);
      } else rows.push(link);
    }
  }
  return (
    <section aria-label="Шаги" className="ae-list ae-steps">
      <div>{rows}</div>
    </section>
  );
}

const Cell = memo(function Cell({
  step,
  actions,
  x,
  y,
  tested,
  route,
}: {
  step: Step;
  actions: Props;
  x: number;
  y: number;
  tested: boolean | undefined;
  route: string | undefined;
}) {
  const { node } = step;
  const id = node.nodeId;
  const name = node.label || step.card?.title || node.type;
  const help = "Перемещайте шаг стрелками или мышью. Удерживайте Alt, чтобы отключить привязку";
  return (
    <div className="ae-cell" data-tested={tested} data-route={route} style={{ left: x, top: y }}>
      <NodeButton
        actions={actions}
        name={name}
        nodeId={id}
        aria-pressed={id === actions.selected}
        aria-description={tested ? `Есть результат пробы. ${help}` : help}
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          actions.select(id, e.detail ? "node" : undefined);
        }}
      >
        <Description step={step} sources={actions.graph.nodes} />
        {tested && (
          <span className="ae-tested" title="Есть результат пробы">
            <Glyph name="check" size={15} />
          </span>
        )}
      </NodeButton>
    </div>
  );
});

// Панорамирование и масштабирование меняют только transform родителя.
const Diagram = memo(function Diagram({
  steps,
  actions,
  scene,
  guides,
}: {
  steps: Step[];
  actions: Props;
  scene: ReturnType<typeof diagram>;
  guides: Partial<Point> | undefined;
}) {
  const { graph, selected, previewPort } = actions;
  const outputs = useTrialOutputs(graph);
  const route = useTrialRoute(graph);
  const [expanded, setExpanded] = useState<string | null>(null);
  const ports = useRef<HTMLDivElement>(null);
  const focusPort = useRef<string | null>(null);
  function expand(id: string) {
    focusPort.current = id;
    setExpanded(id);
  }
  useLayoutEffect(() => {
    const id = focusPort.current;
    const host = ports.current;
    if (!id || !host) return;
    focusPort.current = null;
    const target = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-outlet-id]")).find(
      (el) => el.dataset.outletId === id,
    );
    target?.focus({ preventScroll: true });
    if (!expanded) return;
    function closeOnEscape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      focusPort.current = id;
      setExpanded(null);
    }
    function leave(e: FocusEvent) {
      if (
        !(e.relatedTarget instanceof HTMLElement) ||
        e.relatedTarget.dataset.outletId !== expanded
      )
        setExpanded(null);
    }
    host.addEventListener("keydown", closeOnEscape);
    host.addEventListener("focusout", leave);
    return () => {
      host.removeEventListener("keydown", closeOnEscape);
      host.removeEventListener("focusout", leave);
    };
  }, [expanded]);
  // Только свободные выходы конечного шага. Подключённые ветки, выбор
  // в инспекторе и точка вставки каталога всегда остаются на своих местах.
  const folded = new Set(
    steps.filter(
      ({ node, outlets }) =>
        outlets.length > 1 &&
        node.nodeId !== selected &&
        node.nodeId !== expanded &&
        node.nodeId !== actions.activeFrom?.nodeId &&
        !actions.vacant?.(node.nodeId) &&
        outlets.every((o) => o.edge === undefined),
    ),
  );
  const links: ReactNode[] = [];
  const wires = scene.wires.map(({ step, outlet, x, y, key, path, tip }) => {
    if (folded.has(step)) {
      const id = step.node.nodeId;
      const p = scene.cells.get(id);
      if (!p || step.outlets[0] !== outlet) return null;
      const name = step.node.label || step.card?.title || step.node.type;
      links.push(
        <button
          key={id}
          type="button"
          className="ae-link"
          data-free="true"
          data-outlet-id={id}
          aria-label={`Показать выходы шага «${name}»`}
          title={step.outlets.map((o) => portNames.get(o.port) ?? o.port).join(" · ")}
          style={{ left: p.x + 136, top: p.y + 40 }}
          aria-expanded={false}
          onClick={() => expand(id)}
        >
          <span>
            <Glyph name="plus" size={16} />
          </span>
        </button>,
      );
      return (
        <g key={id} data-free="true">
          <path
            className="ae-route-line"
            d={`M${p.x + 80} ${p.y + 40}h56`}
            stroke="currentColor"
            strokeWidth={1.65}
          />
        </g>
      );
    }
    const lit =
      selected === step.node.nodeId
        ? previewPort == null || previewPort === outlet.port
        : selected === outlet.target;
    const mark = route.edge(outlet.edge);
    links.push(
      <Add
        key={key}
        step={step}
        outlet={outlet}
        actions={actions}
        x={x}
        y={y}
        route={mark}
        lit={lit}
      />,
    );
    return (
      <g key={key} className={lit ? "ae-lit" : undefined} data-route={mark} data-free={!tip}>
        <path
          className="ae-route-line"
          d={path}
          pathLength={tip ? 1 : undefined}
          stroke="currentColor"
          strokeWidth={lit ? 2 : 1.65}
          fill="none"
        />
        {tip && mark === "active" && (
          <path className="ae-route-dot" d={path} pathLength={1} fill="none" />
        )}
        {tip && <path className="ae-route-tip" d={tip} fill="currentColor" />}
      </g>
    );
  });
  return (
    <>
      <svg className="ae-wires" aria-hidden="true" width="100%" height="100%">
        {guides?.x !== undefined && <path className="ae-guide" d={`M${guides.x} -100000v200000`} />}
        {guides?.y !== undefined && <path className="ae-guide" d={`M-100000 ${guides.y}h200000`} />}
        {wires}
      </svg>
      {steps.map((step) => {
        const id = step.node.nodeId;
        const p = scene.cells.get(id);
        return (
          p && (
            <Cell
              key={id}
              step={step}
              actions={actions}
              x={p.x}
              y={p.y}
              tested={outputs?.has(step.node)}
              route={route.node(id)}
            />
          )
        );
      })}
      <div ref={ports}>{links}</div>
    </>
  );
});

function Canvas({ steps, actions }: { steps: Step[]; actions: Props }) {
  const viewport = useRef<HTMLElement>(null);
  const { box, drawing, view, command, preview, handlers } = useCanvas(viewport, steps, actions);
  const { x, y, scale } = view;
  return (
    <>
      <section
        ref={viewport}
        aria-label="Схема"
        className="ae-canvas"
        aria-description="Тяните фон или прокручивайте для перемещения. Ctrl или ⌘ с колёсиком меняет масштаб под указателем. Клавиша 1 вмещает схему, 0 возвращает 100 %."
        tabIndex={-1}
        data-dragging={!!preview}
        {...handlers}
      >
        <div
          className="ae-board"
          data-animate={view.animate}
          style={{ transform: `translate(${x}px, ${y}px) scale(${scale})` }}
        >
          <Diagram steps={steps} actions={actions} scene={drawing} guides={preview?.guides} />
        </div>
      </section>
      <fieldset className="ae-zoom ae-control" aria-label="Масштаб схемы">
        <button
          type="button"
          aria-label="Уменьшить"
          title="Уменьшить · −"
          aria-keyshortcuts="-"
          disabled={scale <= 0.36}
          onClick={() => command("-")}
        >
          <Glyph name="minus" />
        </button>
        <button
          type="button"
          aria-label="Масштаб 100%"
          title="Масштаб 100% · 0"
          aria-keyshortcuts="0"
          onClick={() => command("0")}
        >
          <span aria-live="polite" aria-atomic="true">
            {Math.round(scale * 100)}%
          </span>
        </button>
        <button
          type="button"
          aria-label="Увеличить"
          title="Увеличить · +"
          aria-keyshortcuts="Plus ="
          disabled={scale >= 1.9}
          onClick={() => command("+")}
        >
          <Glyph name="plus" />
        </button>
        <button
          type="button"
          aria-label="Вместить схему"
          title="Вместить схему · 1"
          aria-keyshortcuts="1"
          onClick={() => command("1")}
        >
          <Glyph name="fit" />
        </button>
      </fieldset>
      {actions.align && (
        <button
          type="button"
          className="ae-align"
          aria-label="Выровнять"
          title="Расставить блоки и вместить схему · Shift+1"
          aria-keyshortcuts="Shift+1"
          data-compact={box.width < 560}
          data-stacked={box.width < 420}
          style={{ left: box.width < 420 ? 42 : box.width < 560 ? 244 : box.width / 2 }}
          onClick={() => command("align")}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 4h6v6H3zm12 10h6v6h-6zM9 7h1q2 0 2 2v6q0 2 2 2h1" />
          </svg>
          <span>Выровнять</span>
        </button>
      )}
    </>
  );
}

export function Graph(props: Props) {
  const { graph, cards, selected } = props;
  const steps = useMemo(() => stepsOf(graph, cards, selected), [graph, cards, selected]);
  return props.builder ? (
    <Steps steps={steps} actions={props} />
  ) : (
    <Canvas steps={steps} actions={props} />
  );
}
