/** @jsxImportSource react */
import {
  type AutomationCard,
  type AutomationGraph,
  AutomationId,
  type AutomationInputBinding,
  AutomationNode,
  transformFor,
} from "@luna/protocol";
import { type DragEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import {
  availableFields,
  type Entry,
  type Field,
  formatValue,
  insertField,
  previewBinding,
  valueType,
} from "./bindingFields.ts";
import { title } from "./Graph.tsx";
import { previewValue, publicName, useTrialOutputs } from "./trialData.ts";
import "./bindings.css";

const dragType = "application/x-luna-automation-field";
const labels = new Map(
  Object.entries({
    condition: "Условие",
    text: "Текст",
    path: "Путь к файлу",
    to: "Куда переместить",
    row: "Строка",
    value: "Значение",
    items: "Элементы списка",
    count: "Число повторов",
    amount: "Сумма",
    file: "Файл",
    key: "Ключ",
    index: "Номер элемента",
    item: "Элемент",
    subject: "Тема",
    body: "Содержимое",
    url: "Адрес запроса",
  }),
);

function targets(node: AutomationNode) {
  if (transformFor(node.type) || node.type === "script") return ["value"];
  if (node.type === "switch" && Array.isArray(node.config.cases))
    return node.config.cases.filter(
      (name): name is string => typeof name === "string" && publicName(name),
    );
  switch (node.type) {
    case "if":
    case "filter":
      return ["condition"];
    case "loop":
      return [
        node.config.kind === "each"
          ? "items"
          : node.config.kind === "repeat"
            ? "count"
            : "condition",
      ];
    case "records":
      return node.config.operation === "upsert" ? ["key", "value"] : ["key"];
    case "request":
      return ["body"];
    case "approval": {
      const fields = node.config.fields;
      const names = Array.isArray(fields)
        ? fields.flatMap((field) =>
            field &&
            typeof field === "object" &&
            "name" in field &&
            typeof field.name === "string" &&
            publicName(field.name)
              ? [field.name]
              : [],
          )
        : [];
      return names.length ? names : ["text"];
    }
    case "calculate":
      return ["value"];
    case "read":
    case "ocr":
      return ["path", "file"];
    case "move":
      return ["path", "to"];
    case "write":
      return ["text", "path"];
    case "csv":
      return ["row", "path"];
    case "collect":
      return ["key"];
    case "transform":
      return ["text", "row"];
    default:
      return ["text"];
  }
}

function readEntry(
  binding: AutomationInputBinding | undefined,
  name: string,
  first: string,
): Entry {
  const kind = binding?.kind ?? (name === "condition" ? "expression" : "literal");
  const source = binding?.kind === "field" ? binding.nodeId : first;
  let value = "";
  if (binding?.kind === "expression") value = binding.text;
  if (binding?.kind === "field" && publicName(binding.field)) value = binding.field;
  if (binding?.kind === "literal") {
    const safe = previewValue(binding.value);
    if (safe !== undefined) value = typeof safe === "string" ? safe : JSON.stringify(safe);
  }
  return { kind, source, value };
}

function toBinding(
  { kind, source, value }: Entry,
  old?: AutomationInputBinding,
): AutomationInputBinding {
  switch (kind) {
    case "auto":
      return { kind };
    case "literal":
      return { kind, value };
    case "field":
      return { ...(old?.kind === kind ? old : {}), kind, nodeId: source, field: value };
    case "expression":
      return { ...(old?.kind === kind ? old : {}), kind, text: value };
  }
}

function FieldList({
  fields,
  cards,
  pick,
  drag,
  hasTrial,
}: {
  fields: Field[];
  cards: AutomationCard[];
  pick: (field: Field) => void;
  drag: (field: Field | null) => void;
  hasTrial: boolean;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const [open, setOpen] = useState("");
  const results = useMemo(() => {
    const search = query.trim().toLowerCase();
    const page: { field: Field; from: string; label: string; sample: string }[] = [];
    for (const field of fields) {
      const { source, type, name, value } = field;
      const from = title(source, cards);
      const label = labels.get(name) ?? name;
      const sample = value === undefined ? "Без примера" : formatValue(value);
      if (
        search &&
        ![label, name, type, source.nodeId, from, sample].some((s) =>
          s.toLowerCase().includes(search),
        )
      )
        continue;
      page.push({ field, from, label, sample });
      if (page.length > limit) break;
    }
    return page;
  }, [fields, cards, query, limit]);

  if (!fields.length)
    return (
      <small>
        {hasTrial
          ? "В последней пробе нет доступных полей предыдущих шагов."
          : "Откройте «Пробу» и пройдите до этого шага, чтобы выбрать поле из примера."}
      </small>
    );
  return (
    <>
      <label className="ae-field-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          aria-label="Поиск полей"
          placeholder="Поле, шаг или значение"
          value={query}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              results.length === 1 &&
              results[0]
            ) {
              event.preventDefault();
              pick(results[0].field);
            }
          }}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
            setLimit(20);
          }}
        />
      </label>
      <div className="ae-source-fields">
        {results.length === 0 && <small role="status">Ничего не найдено. Измените запрос.</small>}
        {results.slice(0, limit).map(({ field, from, label, sample }) => {
          const { source, name, path, type, value } = field;
          const id = JSON.stringify([source.nodeId, path]);
          const text = label === name ? name : `${label} · ${name}`;
          return (
            <div className="ae-source-field" key={id}>
              <button
                type="button"
                className="ae-pick"
                draggable
                aria-label={`Вставить ${text} из шага «${from}» · ${type} · ${sample.slice(0, 80)}`}
                onClick={() => pick(field)}
                onDragStart={(e) => {
                  drag(field);
                  e.dataTransfer.effectAllowed = "copy";
                  e.dataTransfer.setData(dragType, id);
                }}
                onDragEnd={() => drag(null)}
              >
                <span>
                  <Icon name="plus" size={15} />
                  {text}
                </span>
                <small>
                  {from} · {type}
                  {field.simulated && " · Имитация"}
                </small>
                <span className="ae-sample">{sample.slice(0, 160)}</span>
              </button>
              <button
                type="button"
                aria-label={`Просмотреть ${name} из шага «${from}»`}
                aria-expanded={open === id}
                onClick={() => setOpen(open === id ? "" : id)}
              >
                <Icon name="info" size={17} />
              </button>
              {open === id && (
                <div className="ae-field-info">
                  <small>
                    {from} · {source.nodeId}
                  </small>
                  <strong>
                    {name} · {type}
                  </strong>
                  <pre className="ae-example-value">
                    {value === undefined
                      ? "Запустите пробу для просмотра значения."
                      : JSON.stringify(value, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
        {results.length > limit && (
          <button type="button" onClick={() => setLimit(limit + 20)}>
            Ещё поля
          </button>
        )}
      </div>
    </>
  );
}

type TextControl = HTMLTextAreaElement | HTMLInputElement;
type Target = { name: string; control: TextControl };
type Edit = { inputs: AutomationNode["inputs"]; entry: Entry };

export function InputBinding({
  node,
  graph,
  sources,
  cards,
  change,
  textFields,
}: {
  node: AutomationNode;
  graph: AutomationGraph;
  sources: AutomationNode[];
  cards: AutomationCard[];
  change: (node: AutomationNode) => void;
  textFields: [string, string][];
}) {
  const id = useId();
  const outputs = useTrialOutputs(graph);
  const fields = useMemo(() => availableFields(sources, outputs), [sources, outputs]);
  const choices = [...new Set([...targets(node), ...Object.keys(node.inputs).filter(publicName)])];
  const [selected, setName] = useState(choices[0] ?? "text");
  const [custom, setCustom] = useState(false);
  const name = custom || choices.includes(selected) ? selected : (choices[0] ?? "text");
  const [edit, setEdit] = useState<Edit>();
  const [error, setError] = useState("");
  const [target, setTarget] = useState<Target | null>(null);
  const [dragging, setDragging] = useState<Field | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<{ control: TextControl | null; caret: number } | null>(null);
  const first = sources[0]?.nodeId ?? "";
  const old = Object.hasOwn(node.inputs, name) ? node.inputs[name] : undefined;
  const draft = edit?.inputs === node.inputs && selected === name ? edit.entry : undefined;
  const directField =
    textFields.some(([key]) => key === name) &&
    !draft &&
    old?.kind !== "field" &&
    old?.kind !== "auto";
  const fallback = directField ? node.config[name] : undefined;
  const entry =
    draft ??
    readEntry(
      old ?? (typeof fallback === "string" ? { kind: "literal", value: fallback } : undefined),
      name,
      first,
    );
  const binding = !draft && old ? old : toBinding(entry, old);
  const preview = useMemo(
    () => previewBinding(binding, sources, outputs),
    [binding, sources, outputs],
  );
  const destination = target?.name ?? name;

  useLayoutEffect(() => {
    const next = pending.current;
    if (!next) return;
    const control = next.control ?? area.current;
    pending.current = null;
    control?.focus();
    control?.setSelectionRange(next.caret, next.caret);
  });

  function select(key: string) {
    setName(key);
    setCustom(!key);
    setEdit(undefined);
    setTarget(null);
    setError("");
  }

  function update(patch: Partial<Entry>) {
    setTarget(null);
    setError("");
    setEdit({ inputs: node.inputs, entry: { ...entry, ...patch } });
  }

  function apply(key: string, next: AutomationInputBinding) {
    const result = { ...node, inputs: { ...node.inputs, [key]: next } };
    if (
      !AutomationId.safeParse(key).success ||
      !publicName(key) ||
      !AutomationNode.safeParse(result).success ||
      (next.kind === "field" &&
        (!publicName(next.field) || !sources.some((s) => s.nodeId === next.nodeId)))
    ) {
      setError("Проверьте имя входа, источник и значение. Закрытые поля недоступны.");
      return;
    }
    select(key);
    if (node.inputs[key] !== next) change(result);
  }

  function insert(field: Field, direct = target) {
    const key = direct?.name ?? name;
    const control = direct?.control ?? area.current;
    const original = direct ? node.inputs[key] : old;
    const base = direct
      ? readEntry(original ?? { kind: "literal", value: direct.control.value }, key, first)
      : entry;
    const start = control?.selectionStart ?? base.value.length;
    const end = control?.selectionEnd ?? start;
    const asText = key === "text" && ["notify", "log", "template", "write"].includes(node.type);
    if (
      typeof field.value === "object" &&
      ((base.kind === "literal" && base.value.length > end - start) ||
        (asText && base.kind !== "expression"))
    ) {
      setError("Для текста выберите отдельное значение из поля.");
      return;
    }
    const next = insertField(base, field, start, end, asText);
    if (!next) {
      setError("Выберите выражение вместе с кавычками или поставьте курсор за ними.");
      return;
    }
    pending.current = { control: direct?.control ?? null, caret: next.caret };
    if (direct) apply(key, toBinding(next, original));
    else update(next);
  }

  function dropProps(key?: string) {
    return {
      onDragOver: (e: DragEvent<TextControl>) => {
        if (!dragging) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      },
      onDrop: (e: DragEvent<TextControl>) => {
        if (!dragging || !fields.includes(dragging)) return;
        e.preventDefault();
        setDragging(null);
        insert(dragging, key ? { name: key, control: e.currentTarget } : null);
      },
    };
  }

  return (
    <fieldset className="ae-bindings" data-dragging={!!dragging}>
      <legend>Входные данные</legend>
      <label>
        Куда вставить
        <select
          value={custom ? "" : name}
          onFocus={() => setTarget(null)}
          onChange={(e) => select(e.currentTarget.value)}
        >
          {choices.map((key) => (
            <option key={key} value={key}>
              {labels.get(key) ?? key}
              {node.inputs[key] && " · задано"}
            </option>
          ))}
          <option value="">Другой вход</option>
        </select>
      </label>
      {custom && (
        <label>
          Имя входа
          <input
            value={name}
            onFocus={() => setTarget(null)}
            onInput={(e) => setName(e.currentTarget.value)}
          />
        </label>
      )}
      <label>
        Подстановка
        <select
          value={entry.kind}
          onFocus={() => setTarget(null)}
          onChange={(e) =>
            update({ kind: e.currentTarget.value as Entry["kind"], value: "", source: first })
          }
        >
          <option value="literal">Текст</option>
          <option value="field" disabled={!sources.length}>
            Поле шага
          </option>
          <option value="expression">Выражение</option>
          <option value="auto">Авто по имени и типу</option>
        </select>
      </label>
      {textFields.map(([key, label]) => {
        const linked = node.inputs[key];
        if ((key === name && draft) || linked?.kind === "field" || linked?.kind === "auto")
          return null;
        const props = {
          ...dropProps(key),
          id: `${id}-${key}`,
          className: "ae-bind-target",
          value: linked ? readEntry(linked, key, first).value : String(node.config[key] ?? ""),
          onFocus: (e: React.FocusEvent<TextControl>) =>
            setTarget({ name: key, control: e.currentTarget }),
          onInput: (e: React.FormEvent<TextControl>) => {
            const value = e.currentTarget.value;
            if (!linked) {
              const config = { ...node.config, [key]: value };
              if (key === "text") config.target = "chat";
              change({ ...node, config });
            } else if (!value && linked.kind === "expression") {
              select(key);
              setEdit({ inputs: node.inputs, entry: { kind: "expression", value, source: first } });
              pending.current = { control: null, caret: 0 };
            } else {
              const next = toBinding({ kind: linked.kind, value, source: first }, linked);
              change({ ...node, inputs: { ...node.inputs, [key]: next } });
            }
          },
        };
        return (
          <label key={key} htmlFor={props.id}>
            {label}
            {key === "text" ? <textarea {...props} rows={3} /> : <input {...props} />}
          </label>
        );
      })}
      {entry.kind === "field" && (
        <label>
          Из шага
          <select
            value={entry.source}
            onFocus={() => setTarget(null)}
            onChange={(e) => update({ source: e.currentTarget.value })}
          >
            {!sources.some((s) => s.nodeId === entry.source) && (
              <option disabled value={entry.source}>
                Источник недоступен
              </option>
            )}
            {sources.map((s) => (
              <option key={s.nodeId} value={s.nodeId}>
                {title(s, cards)} · {s.nodeId}
              </option>
            ))}
          </select>
        </label>
      )}
      {!directField && entry.kind !== "auto" && (
        <label>
          {entry.kind === "expression" ? "Выражение" : entry.kind === "field" ? "Поле" : "Значение"}
          <textarea
            ref={area}
            {...dropProps()}
            value={entry.value}
            placeholder={
              entry.kind === "expression" ? "{{step.amount > 100}}" : "Введите или перетащите поле"
            }
            onFocus={() => setTarget(null)}
            onInput={(e) => update({ value: e.currentTarget.value })}
          />
        </label>
      )}
      {sources.length > 0 && (
        <>
          <small>
            Вставить в «{title(node, cards)}» → {labels.get(destination) ?? destination}
          </small>
          <FieldList
            fields={fields}
            cards={cards}
            pick={insert}
            drag={setDragging}
            hasTrial={!!outputs}
          />
        </>
      )}
      {preview !== undefined && (
        <output className="ae-preview">
          <small>По последней пробе · {valueType(preview)}</small>
          {formatValue(preview)}
        </output>
      )}
      {error && <p role="alert">{error}</p>}
      {!directField && (
        <button type="button" className="ae-apply" onClick={() => apply(name, binding)}>
          Применить вход
        </button>
      )}
      {Object.entries(node.inputs)
        .filter(([key]) => publicName(key))
        .map(([key, b]) => {
          const from = b.kind === "field" ? sources.find((s) => s.nodeId === b.nodeId) : undefined;
          return (
            <div className="ae-linked" key={key}>
              <button type="button" onClick={() => select(key)}>
                {labels.get(key) ?? key} ·{" "}
                {from ? title(from, cards) : b.kind === "auto" ? "Авто" : ""}
                <small>{readEntry(b, key, first).value}</small>
              </button>
              <button
                type="button"
                aria-label={`Удалить вход ${key}`}
                onClick={() => {
                  const inputs = { ...node.inputs };
                  delete inputs[key];
                  select(choices[0] ?? "text");
                  change({ ...node, inputs });
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          );
        })}
    </fieldset>
  );
}
