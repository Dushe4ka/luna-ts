/** @jsxImportSource react */
import {
  type AutomationGraph,
  AutomationNode,
  type AutomationInputBinding as Binding,
  type AutomationValue as Value,
} from "@luna/protocol";
import { useEffectEvent, useId, useLayoutEffect, useMemo, useState } from "react";
import { availableFields, fieldReference } from "./bindingFields.ts";
import { ConditionPreview, Threshold } from "./ConditionPreview.tsx";
import {
  compileDraft,
  type Draft,
  hasChanges,
  needsValue,
  numberValue,
  numericComparison,
  operators,
  type Rule,
  readRule,
  startDraft,
  testName,
  toggleMode,
} from "./conditionRules.ts";
import { previewValue, publicName, useTrialOutputs } from "./trialData.ts";
import "./conditions.css";

type Props = {
  compact?: boolean;
  node: AutomationNode;
  change: (node: AutomationNode) => void;
  sources?: AutomationNode[] | undefined;
  graph?: AutomationGraph | undefined;
  select?: ((id: string) => void) | undefined;
  onPreview?: ((port: string | null) => void) | undefined;
  onPending?: ((value: boolean) => void) | undefined;
};
const empty: AutomationGraph = { nodes: [], edges: [] };
type Choice = {
  id: string;
  path: string[];
  label: string;
  type: string;
  value?: Value | undefined;
  simulated?: boolean | undefined;
};

function RuleEditor({
  threshold,
  binding,
  sources,
  choices,
  draft,
  initial,
  setDraft,
  apply,
  cancel,
}: {
  threshold: boolean;
  binding: Binding | undefined;
  sources: AutomationNode[] | undefined;
  choices: Map<string, Choice>;
  draft: Draft;
  initial: Rule | undefined;
  setDraft: (value: Draft) => void;
  apply: (value: Binding, typed?: Rule) => void;
  cancel: (() => void) | undefined;
}) {
  const { manual, rule, raw, dirty } = draft;
  const [custom, setCustom] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const ref = fieldReference(rule.id, rule.path);
  const selected = choices.get(ref);
  const options = useMemo(
    () =>
      Array.from(choices, ([key, choice]) => (
        <option key={key} value={key}>
          {choice.label}
        </option>
      )),
    [choices],
  );
  const other = custom || (!selected && !!rule.id) || !choices.size;
  function revise(next: Draft) {
    setDraft(next);
    setError("");
  }
  function edit(patch: Partial<Rule>, immediate = false) {
    const next = { ...rule, ...patch };
    const edited = { ...draft, dirty: "visual" as const, rule: next };
    // Новые и незаконченные правила остаются черновиками. Для готового
    // сравнения редактор должен получать порог до нажатия «Сохранить».
    if (
      immediate &&
      initial?.id &&
      ref === fieldReference(initial.id, initial.path) &&
      initial.numeric === rule.numeric &&
      dirty !== "manual"
    ) {
      const result = compileDraft(edited, binding, sources, !!selected);
      if (typeof result !== "string") {
        setError("");
        apply(result, next);
        return;
      }
    }
    revise(edited);
  }
  function save(next = draft) {
    const result = compileDraft(next, binding, sources, !!selected);
    if (typeof result === "string") {
      if (next !== draft) setDraft({ ...next, dirty: "visual" });
      return setError(result);
    }
    apply(result);
    setCustom(false);
    setError("");
  }
  return (
    <div className="ae-condition-rule">
      <div className="ae-condition-method">
        <label>
          Способ настройки
          <select
            value={manual ? "manual" : "visual"}
            onChange={() => {
              setCustom(false);
              revise(toggleMode(draft, binding, sources));
            }}
          >
            <option value="visual">Сравнение</option>
            <option value="manual">Выражение вручную</option>
          </select>
        </label>
        {!manual && needsValue(rule.operator) && (
          <label>
            Тип
            <select
              value={rule.numeric ? "number" : "text"}
              onChange={(e) => edit({ numeric: e.currentTarget.value === "number" })}
            >
              <option value="text">Текст</option>
              <option value="number">Число</option>
            </select>
          </label>
        )}
      </div>
      {manual ? (
        <label>
          Выражение
          <textarea
            rows={3}
            spellCheck={false}
            value={raw}
            placeholder={'{{["order"]["amount"] > 100}}'}
            onInput={(e) => {
              revise({ ...draft, raw: e.currentTarget.value, dirty: "manual" });
            }}
          />
        </label>
      ) : (
        <>
          {choices.size > 0 && (
            <label>
              Что сравнить
              <select
                value={other ? "custom" : selected ? ref : ""}
                onChange={(e) => {
                  const key = e.currentTarget.value;
                  setCustom(key === "custom");
                  const choice = choices.get(key);
                  if (choice)
                    edit({
                      id: choice.id,
                      path: choice.path,
                      numeric: choice.type === "Число",
                      operator: choice.type === "Да / нет" ? "yes" : "==",
                    });
                  else edit({ id: "", path: [] });
                }}
              >
                <option value="" disabled>
                  Выберите поле
                </option>
                {options}
                <option value="custom">Указать шаг и поле</option>
              </select>
            </label>
          )}
          {other && (
            <div className="ae-condition-source">
              <label htmlFor={`${id}-source`}>
                Шаг
                {sources?.length ? (
                  <select
                    id={`${id}-source`}
                    value={rule.id}
                    onChange={(e) => edit({ id: e.currentTarget.value })}
                  >
                    <option value="">Выберите шаг</option>
                    {sources.map((s) => (
                      <option value={s.nodeId} key={s.nodeId}>
                        {String(previewValue(s.label || s.nodeId) ?? "Шаг")}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={rule.id}
                    id={`${id}-source`}
                    placeholder="ID шага"
                    onInput={(e) => edit({ id: e.currentTarget.value })}
                  />
                )}
              </label>
              <label>
                Поле
                <input
                  value={rule.path.join(".")}
                  placeholder="amount"
                  onInput={(e) => edit({ path: e.currentTarget.value.split(".") })}
                />
              </label>
            </div>
          )}
          <div className="ae-condition-comparison">
            <label>
              Правило
              <select
                value={rule.operator}
                onChange={(e) => {
                  const operator = e.currentTarget.value;
                  edit(
                    {
                      operator,
                      ...((!selected?.type || !["Число", "Текст"].includes(selected.type)) &&
                      !rule.value &&
                      [">", ">=", "<", "<="].includes(operator)
                        ? { numeric: true }
                        : {}),
                    },
                    true,
                  );
                }}
              >
                {Array.from(operators, ([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {needsValue(rule.operator) && (
              <label className="ae-condition-value">
                <span>{threshold ? "Порог" : "Значение"}</span>
                <input
                  value={rule.value}
                  aria-invalid={!!dirty && rule.numeric && numberValue(rule.value) === undefined}
                  inputMode={rule.numeric ? "decimal" : "text"}
                  onInput={(e) => edit({ value: e.currentTarget.value }, numericComparison(rule))}
                />
              </label>
            )}
          </div>
          {numericComparison(rule) && (
            <Threshold
              value={rule.value}
              sample={selected?.value}
              change={(value) => save({ ...draft, rule: { ...rule, value } })}
            />
          )}
        </>
      )}
      {binding &&
        (binding.kind === "auto" ||
          (binding.kind === "field" && binding.default !== undefined) ||
          (binding.kind === "literal" && typeof binding.value !== "boolean")) && (
          <small>Сохранённая привязка останется до применения нового условия.</small>
        )}
      {error && (
        <span id={id} role="alert">
          {error}
        </span>
      )}
      {(dirty || !numericComparison(rule) || manual) && (
        <div className="ae-condition-actions">
          <button
            type="button"
            aria-describedby={error ? id : undefined}
            disabled={!dirty}
            onClick={() => save()}
          >
            Применить условие
          </button>
          {dirty && cancel && (
            <button
              type="button"
              onClick={() => {
                setCustom(false);
                setError("");
                cancel();
              }}
            >
              Отменить изменения
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function portOf(entry: Value | undefined) {
  return typeof entry === "string"
    ? entry
    : entry && typeof entry === "object" && "port" in entry && typeof entry.port === "string"
      ? entry.port
      : "";
}
function whenOf(entry: Value | undefined) {
  return entry && typeof entry === "object" && "when" in entry ? entry.when : entry;
}
function namesOf(when: Value | undefined, depth = 0): string[] {
  if (depth > 32) return [];
  if (typeof when === "string") return [when];
  if (!when || typeof when !== "object") return [];
  if ("not" in when) return namesOf(when.not, depth + 1);
  const group = "and" in when ? when.and : "or" in when ? when.or : null;
  return Array.isArray(group) ? group.flatMap((v) => namesOf(v, depth + 1)) : [];
}

function configured(entry: Value | undefined, inputs: AutomationNode["inputs"]) {
  const when = whenOf(entry);
  if (typeof when === "boolean") return true;
  const names = namesOf(when);
  return names.length > 0 && names.every((key) => Object.hasOwn(inputs, key));
}

export function ConditionFields(props: Props) {
  const { node } = props;
  if (
    node.type !== "if" &&
    node.type !== "switch" &&
    !(node.type === "loop" && (node.config.kind === "while" || node.config.kind === "until"))
  )
    return null;
  return <Conditions key={node.nodeId} {...props} />;
}

function Conditions({
  compact,
  node,
  change,
  sources,
  graph,
  select,
  onPreview,
  onPending,
}: Props) {
  const outputs = useTrialOutputs(graph ?? empty);
  // Inspector пересобирает массив при правке порога. Пока сами источники
  // те же, не обходим вложенные результаты пробы и не строим список заново.
  const [previous, setPrevious] = useState(sources);
  if (previous?.length !== sources?.length || sources?.some((item, i) => previous?.[i] !== item))
    setPrevious(sources);
  const fields = useMemo(() => {
    const options = new Map<string, Choice>();
    for (const field of availableFields(previous ?? [], outputs)) {
      const { source, path, name, type } = field;
      const description =
        (source.type === "read" || source.type === "ocr") && source.config.extract === "amount"
          ? ((
              { amount: "Рубли", kopecks: "Копейки", overMillion: "Больше миллиона" } as Record<
                string,
                string
              >
            )[name] ?? name)
          : name;
      if (path.every(publicName))
        options.set(fieldReference(source.nodeId, path), {
          id: source.nodeId,
          path,
          label: `${previewValue(source.label || source.nodeId) ?? "Шаг"} · ${description}`,
          type,
          value: field.value,
          simulated: field.simulated,
        });
    }
    return options;
  }, [previous, outputs]);
  const choices = useMemo(() => {
    let options = fields;
    for (const value of Object.values(node.inputs)) {
      if (value.kind !== "field" || !publicName(value.field)) continue;
      const key = fieldReference(value.nodeId, [value.field]);
      if (!options.has(key)) {
        if (options === fields) options = new Map(fields);
        options.set(key, {
          id: value.nodeId,
          path: [value.field],
          label: `${value.nodeId} · ${value.field}`,
          type: "",
        });
      }
    }
    return options;
  }, [fields, node.inputs]);
  const [drafts, setDrafts] = useState(() => new Map<string, { base: string; draft: Draft }>());
  const [selected, setSelected] = useState("");
  const [newPort, setNewPort] = useState("");
  const [error, setError] = useState("");
  const multi = node.type === "switch";
  const cases = multi && Array.isArray(node.config.cases) ? node.config.cases : [];
  const ports = cases.map(portOf);
  const index = Math.max(0, ports.indexOf(selected));
  const port = ports[index] ?? "";
  const entry = cases[index];
  // В switch строка служит одновременно именем порта и входа. В loop
  // исполнитель читает только inputs.condition, даже при наличии config.condition.
  const when = multi
    ? whenOf(entry)
    : node.type === "loop"
      ? "condition"
      : (node.config.condition ?? "condition");
  const keys = [...new Set(namesOf(when))];
  // Разные ветви могут ссылаться на один и тот же логический вход.
  const otherKeys = new Set(
    multi ? cases.flatMap((item, i) => (i === index ? [] : namesOf(whenOf(item)))) : [],
  );
  const connected = graph?.edges.some((e) => e.from.nodeId === node.nodeId && e.from.port === port);
  function update(next: AutomationNode) {
    if (!AutomationNode.safeParse(next).success) {
      setError("Проверьте имя выхода и значение условия.");
      return false;
    }
    setError("");
    change(next);
    return true;
  }
  function reorder(delta: number) {
    const next = cases.slice();
    next.splice(index, 1);
    if (entry !== undefined) next.splice(index + delta, 0, entry);
    setSelected(port);
    update({ ...node, config: { ...node.config, cases: next } });
  }
  function remove() {
    const inputs = { ...node.inputs };
    const rest = cases.filter((_, i) => i !== index);
    if ((typeof entry === "string" || when === port) && !otherKeys.has(port)) delete inputs[port];
    setSelected("");
    setDrafts(new Map());
    update({ ...node, inputs, config: { ...node.config, cases: rest } });
  }
  function add() {
    const name = newPort.trim();
    if (
      !testName(name) ||
      ["default", "error", ...ports].includes(name) ||
      cases.some((item) => namesOf(whenOf(item)).includes(name)) ||
      Object.hasOwn(node.inputs, name)
    ) {
      setError("Укажите свободное имя без пробелов. Выходы default и error зарезервированы.");
      return;
    }
    setSelected(name);
    setDrafts(new Map());
    setNewPort("");
    update({ ...node, config: { ...node.config, cases: [...cases, name] } });
  }
  function withInput(key: string, value: Binding) {
    const config = { ...node.config };
    if (typeof when === "boolean") {
      if (multi && entry && typeof entry === "object")
        config.cases = cases.map((item, i) => (i === index ? { ...entry, when: key } : item));
      else delete config.condition;
    }
    return { ...node, config, inputs: { ...node.inputs, [key]: value } };
  }

  // Черновики входов участвуют в общей пробе, даже если условие составное.
  // Смена сохранённой привязки (в т. ч. отмена) не пересоздаёт ползунок.
  let preview: AutomationNode | undefined = node;
  const rows = (typeof when === "boolean" ? [multi ? port : "condition"] : keys)
    .filter(testName)
    .map((key) => {
      const binding = node.inputs[key];
      const base = JSON.stringify(binding ?? null);
      const stored = drafts.get(key);
      const initial = typeof when === "boolean" ? undefined : readRule(binding, sources);
      const original = startDraft(binding, initial);
      const current = stored?.base === base ? stored.draft : original;
      const draft = hasChanges(current, original) ? current : { ...current, dirty: undefined };
      if (draft.dirty && preview) {
        const next = compileDraft(
          draft,
          binding,
          sources,
          choices.has(fieldReference(draft.rule.id, draft.rule.path)),
        );
        preview =
          typeof next === "string"
            ? undefined
            : typeof when === "boolean"
              ? withInput(key, next)
              : { ...preview, inputs: { ...preview.inputs, [key]: next } };
      }
      return { key, binding, base, draft, initial };
    });
  const pendingRule = rows.some(({ draft }) => !!draft.dirty);
  const pending = pendingRule || !!(multi && newPort.trim());
  const lockHint = useId();
  const reportPending = useEffectEvent((value: boolean) => onPending?.(value));
  useLayoutEffect(() => {
    reportPending(pending);
  }, [pending]);
  useLayoutEffect(() => () => reportPending(false), []);

  const active = rows.length === 1 ? rows[0] : undefined;
  const quick =
    node.type === "if" &&
    typeof when === "string" &&
    active?.initial &&
    numericComparison(active.initial) &&
    !active.draft.manual &&
    numericComparison(active.draft.rule);
  const rule =
    active &&
    (active.draft.manual ? readRule(preview?.inputs[active.key], sources) : active.draft.rule);
  const field = rule && fieldReference(rule.id, rule.path);
  const choice = field ? choices.get(field) : undefined;

  return (
    <fieldset className="ae-conditions" data-threshold={quick || undefined}>
      <legend>
        {multi
          ? "Условия ветвей"
          : node.type === "loop"
            ? node.config.kind === "until"
              ? "Завершить, когда"
              : "Повторять, пока"
            : "Условие"}
      </legend>
      {multi && (
        <>
          {ports.length > 0 && (
            <label>
              Выход
              <select
                value={port}
                disabled={pendingRule}
                aria-describedby={pendingRule ? lockHint : undefined}
                onChange={(e) => {
                  if (pendingRule) return;
                  setSelected(e.currentTarget.value);
                  setDrafts(new Map());
                  setError("");
                }}
              >
                {ports.map((p, i) => (
                  <option key={p} value={p}>
                    {p}
                    {configured(cases[i], node.inputs) ? " · задано" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {pendingRule && (
            <small id={lockHint}>
              Примените или отмените правки, чтобы сменить выход или изменить ветви.
            </small>
          )}
          <small>
            {node.config.mode === "all"
              ? "Сработают все совпадения."
              : "Сработает первое совпадение по порядку."}{" "}
            Без совпадений сработает выход default.
          </small>
        </>
      )}
      {node.type === "loop" && node.config.kind === "until" && (
        <small>Первый повтор выполняется всегда.</small>
      )}
      {(!multi || port) && (
        <>
          {typeof when === "boolean" && (
            <small>Сейчас условие всегда {when ? "верно" : "ложно"}.</small>
          )}
          {when && typeof when === "object" && (
            <small>Составное условие сохранится. Изменяйте его входы отдельно.</small>
          )}
          {rows.map(({ key, binding, base, draft, initial }) => (
            <div className="ae-condition-item" key={JSON.stringify([port, key])}>
              {key !== (multi ? port : "condition") && <strong>Вход «{key}»</strong>}
              {otherKeys.has(key) && (
                <small>Этот вход используют и другие выходы. Изменение затронет их условия.</small>
              )}
              <RuleEditor
                threshold={!!compact && !!quick}
                binding={binding}
                sources={sources}
                choices={choices}
                draft={draft}
                initial={initial}
                setDraft={(next) => setDrafts(new Map(drafts).set(key, { base, draft: next }))}
                cancel={
                  multi
                    ? () => {
                        const rest = new Map(drafts);
                        rest.delete(key);
                        setDrafts(rest);
                        setError("");
                      }
                    : undefined
                }
                apply={(value, typed) => {
                  const saved = JSON.stringify(value);
                  const rest = new Map(drafts);
                  if (saved !== base || typeof when === "boolean") {
                    if (!update(withInput(key, value))) return;
                  }
                  // Оставляем введённую запятую и конечные нули, пока поле
                  // редактируется. Отмена подменит base и вернёт прежний порог.
                  if (typed) rest.set(key, { base: saved, draft: startDraft(value, typed) });
                  else rest.delete(key);
                  setDrafts(rest);
                }}
              />
            </div>
          ))}
          <ConditionPreview
            node={preview}
            graph={graph}
            sources={sources}
            outputs={outputs}
            rule={rule}
            sample={choice?.value}
            simulated={choice?.simulated}
            select={select}
            onPreview={onPreview}
          />
        </>
      )}
      {multi && (
        <>
          {port && (
            <div className="ae-condition-actions">
              <button type="button" disabled={pendingRule || !index} onClick={() => reorder(-1)}>
                Выше
              </button>
              <button
                type="button"
                disabled={pendingRule || index === cases.length - 1}
                onClick={() => reorder(1)}
              >
                Ниже
              </button>
              <button type="button" disabled={pendingRule || connected} onClick={remove}>
                Удалить выход
              </button>
            </div>
          )}
          {connected && <small>Перед удалением выхода отключите его связь.</small>}
          <div className="ae-condition-add">
            <label>
              Новый выход
              <input
                value={newPort}
                disabled={pendingRule}
                placeholder="Например, urgent"
                onInput={(e) => {
                  setNewPort(e.currentTarget.value);
                  setError("");
                }}
              />
            </label>
            <button type="button" disabled={pendingRule} onClick={add}>
              Добавить
            </button>
          </div>
        </>
      )}
      {error && <span role="alert">{error}</span>}
    </fieldset>
  );
}
