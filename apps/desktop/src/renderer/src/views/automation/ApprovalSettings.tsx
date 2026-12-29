/** @jsxImportSource react */
import {
  type AutomationNode,
  AutomationRecipientRef,
  type AutomationRecipients,
  StepApprovalConfig,
  StepApprovalFieldName,
} from "@luna/protocol";
import type { AutomationsStore } from "@luna/react";
import { useEffect, useState } from "react";
import { Glyph } from "./Glyph.tsx";
import "./Approval.css";

type Field = StepApprovalConfig["fields"][number];
const defaults = StepApprovalConfig.parse({});
const types = { string: "Текст", number: "Число", boolean: "Да или нет" };
const options = Object.entries(types).map(([key, title]) => (
  <option key={key} value={key}>
    {title}
  </option>
));

function ApprovalRecipient({
  store,
  value,
  select,
}: {
  store: AutomationsStore;
  value: unknown;
  select: (recipient: AutomationRecipientRef) => void;
}) {
  const [items, setItems] = useState<AutomationRecipients["items"] | null>();
  const active = AutomationRecipientRef.safeParse(value).data?.ref;
  const { selectedId } = store.getSnapshot();
  useEffect(() => {
    const ctl = new AbortController();
    setItems(undefined);
    void store
      .inspect(selectedId, (api, signal) => api.recipients(signal), ctl.signal)
      .then(
        (result) => {
          if (!ctl.signal.aborted) setItems(result.items);
        },
        () => {
          if (!ctl.signal.aborted) setItems(null);
        },
      );
    return () => ctl.abort();
  }, [store, selectedId]);
  if (items === undefined) return <small role="status">Загрузка чатов…</small>;
  if (!items?.length)
    return (
      <small role="alert">
        {items ? "В этой области нет доступных чатов." : "Не удалось загрузить чаты этой области."}{" "}
        Согласование доступно в Desktop.
      </small>
    );
  const selected = items.find((i) => i.recipient.ref === active);
  const counts = new Map<string, number>();
  for (const { title } of items) counts.set(title, (counts.get(title) ?? 0) + 1);
  return (
    <>
      <label>
        Чат для согласования в Telegram
        <select
          value={selected?.recipient.ref ?? ""}
          required
          aria-invalid={!selected}
          onChange={(event) => {
            const target = items.find((i) => i.recipient.ref === event.currentTarget.value);
            if (target) select(target.recipient);
          }}
        >
          <option value="" disabled>
            Выберите чат
          </option>
          {items.map(({ recipient, title }) => (
            <option key={recipient.ref} value={recipient.ref}>
              {counts.get(title) === 1 ? title : `${title} · ${recipient.ref.slice(-8)}`}
            </option>
          ))}
        </select>
      </label>
      {!selected && (
        <small role="alert">
          {active ? "Сохранённый чат недоступен." : "Выберите чат этой области."} Пока ответить
          можно только в Desktop.
        </small>
      )}
    </>
  );
}

export function ApprovalSettings({
  node,
  change,
  store,
}: {
  node: AutomationNode;
  change: (node: AutomationNode) => void;
  store?: AutomationsStore | undefined;
}) {
  const [name, setName] = useState("");
  const [type, setType] = useState<keyof typeof types>("string");
  const [touched, setTouched] = useState(false);
  const { config, inputs } = node;
  const prompt = String(config.prompt ?? defaults.prompt);
  const seconds = Number(config.seconds ?? defaults.seconds);
  const list = StepApprovalConfig.shape.fields.safeParse(config.fields);
  const fields = list.data ?? [];
  const names = [...new Set([...Object.keys(inputs), ...fields.map((f) => f.name)])];
  const error = !StepApprovalFieldName.safeParse(name).success
    ? "Укажите имя поля без пробелов и специальных символов."
    : names.includes(name)
      ? "Такое поле уже есть."
      : "";
  function update(patch: AutomationNode["config"]) {
    change({ ...node, config: { ...config, ...patch } });
  }
  function replace(key: string, field?: Field) {
    const next = fields.filter((f) => f.name !== key);
    const index = fields.findIndex((f) => f.name === key);
    if (field) next.splice(index < 0 ? next.length : index, 0, field);
    update({ fields: next });
  }
  return (
    <fieldset className="ae-approval-settings">
      <legend>Запрос владельцу</legend>
      <label>
        Вопрос
        <input
          value={prompt}
          maxLength={400}
          onInput={(e) => update({ prompt: e.currentTarget.value })}
          aria-invalid={!prompt.trim()}
        />
      </label>
      {!prompt.trim() && <small role="alert">Укажите, что нужно согласовать.</small>}
      <label>
        Срок ожидания в секундах
        <input
          type="number"
          min={1}
          max={31536000}
          step={1}
          value={seconds || ""}
          onInput={(e) => update({ seconds: Number(e.currentTarget.value) })}
        />
      </label>
      {!StepApprovalConfig.shape.seconds.safeParse(seconds).success ? (
        <small role="alert">Укажите целое число от 1 до 31 536 000.</small>
      ) : (
        <small>Без ответа сценарий перейдёт в ветку «Срок истёк».</small>
      )}
      <label className="ae-check">
        <input
          type="checkbox"
          checked={config.telegram === true}
          onChange={(e) => {
            if (e.currentTarget.checked) update({ telegram: true });
            else {
              const { recipient: _recipient, ...rest } = config;
              change({ ...node, config: { ...rest, telegram: false } });
            }
          }}
        />
        Разрешить ответ в Telegram
      </label>
      {config.telegram === true && store?.getSnapshot().sessionId.startsWith("auto_") && (
        <ApprovalRecipient
          key={store.getSnapshot().sessionId}
          store={store}
          value={config.recipient}
          select={(recipient) => update({ recipient })}
        />
      )}
      {config.telegram === true && (
        <small>
          Вопрос и поля будут видны владельцу в привязанном чате с правом редактирования. Без сети
          ответьте в Desktop.
        </small>
      )}
      <strong>Данные для согласования</strong>
      <small>
        Владелец увидит входные поля шага. Добавьте пустое поле, если ответ нужно ввести вручную.
      </small>
      {!list.success && <small role="alert">Проверьте описания полей в параметрах шага.</small>}
      {names.map((key) => {
        const bound = Object.hasOwn(inputs, key);
        const field = fields.find((f) => f.name === key);
        const binding = inputs[key];
        const inferred = binding?.kind === "literal" ? typeof binding.value : undefined;
        const fallback = inferred === "number" || inferred === "boolean" ? inferred : "auto";
        return (
          <div key={key} className="ae-approval-spec">
            <label>
              {key}
              <select
                value={field?.type ?? "auto"}
                onChange={(e) => {
                  const value = e.currentTarget.value as Field["type"];
                  const editable = !bound || (field?.editable ?? true);
                  replace(
                    key,
                    value === "auto" && editable ? undefined : { name: key, type: value, editable },
                  );
                }}
              >
                {bound && <option value="auto">По значению</option>}
                {!bound && field?.type === "auto" && (
                  <option value="auto" disabled>
                    Укажите тип
                  </option>
                )}
                {options}
              </select>
            </label>
            {bound ? (
              <label className="ae-check">
                <input
                  type="checkbox"
                  checked={field?.editable ?? true}
                  onChange={(e) =>
                    replace(key, {
                      name: key,
                      type: field?.type ?? fallback,
                      editable: e.currentTarget.checked,
                    })
                  }
                />
                Можно изменить
              </label>
            ) : (
              <button type="button" aria-label={`Удалить поле ${key}`} onClick={() => replace(key)}>
                <Glyph name="close" />
              </button>
            )}
          </div>
        );
      })}
      {names.length < 16 && list.success && (
        <div className="ae-approval-add">
          <label>
            Имя нового поля
            <input
              value={name}
              placeholder="Например, комментарий"
              maxLength={64}
              onBlur={() => setTouched(!!name)}
              aria-invalid={touched && !!error}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </label>
          {touched && error && <small role="alert">{error}</small>}
          <div className="ae-row">
            <select
              aria-label="Тип нового поля"
              value={type}
              onChange={(e) => setType(e.currentTarget.value as keyof typeof types)}
            >
              {options}
            </select>
            <button
              type="button"
              onClick={() => {
                if (error) {
                  setTouched(true);
                  return;
                }
                replace(name, { name, type, editable: true });
                setTouched(false);
                setName("");
              }}
            >
              Добавить поле
            </button>
          </div>
        </div>
      )}
      <label>
        Ответ в пробе
        <select
          value={String(config.preview ?? defaults.preview)}
          onChange={(e) => update({ preview: e.currentTarget.value })}
        >
          <option value="approved">Одобрено</option>
          <option value="rejected">Отклонено</option>
          <option value="timeout">Срок истёк</option>
        </select>
      </label>
    </fieldset>
  );
}
