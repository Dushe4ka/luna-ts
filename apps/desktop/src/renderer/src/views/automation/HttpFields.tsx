/** @jsxImportSource react */
import { type AutomationNode, AutomationValue } from "@luna/protocol";
import { useId, useState } from "react";
import { redactAutomation } from "../../../../../../../packages/core/src/automation/redact.ts";
import "./http-fields.css";

export type HttpConnection = { id: string; revision: string; label?: string };
type Field = "url" | "query" | "headers" | "body";
const fields = {
  url: ["Адрес API", "https://example.org/orders"],
  query: ["Параметры URL (JSON)", '{"page": 1}'],
  headers: ["Заголовки (JSON)", '{"Accept": "application/json"}'],
  body: ["Тело запроса (JSON)", '{"amount": 1500}'],
} as const;
const secret = "Уберите ключи, пароли и токены из запроса.";
const privateParam =
  /key|passw|secret|token|auth|signature|session|credential|cookie|^(sig|sid|login|user|pwd|pass|code)$/i;

function parseField(field: Field, text: string): AutomationValue {
  if (field === "url") {
    const url = URL.parse(text);
    if (!url || !/^https:\/\//i.test(text) || /[\\#\s]/.test(text))
      throw Error("Укажите полный адрес с https:// без пробелов и фрагмента.");
    if (
      url.username ||
      url.password ||
      redactAutomation(text) !== text ||
      [...url.searchParams].some(
        ([key, value]) => privateParam.test(key) || redactAutomation(value) !== value,
      )
    )
      throw Error(secret);
    return text;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw Error("Проверьте скобки, запятые и двойные кавычки в JSON.");
  }
  const result = AutomationValue.safeParse(data);
  if (
    !result.success ||
    !result.data ||
    typeof result.data !== "object" ||
    (field !== "body" && Array.isArray(result.data))
  )
    throw Error(
      field === "body"
        ? "Введите объект или массив JSON."
        : "Введите объект JSON с именами и значениями.",
    );
  const value = result.data;
  if (JSON.stringify(redactAutomation(value)) !== JSON.stringify(value)) throw Error(secret);
  if (field === "query") {
    if (Object.keys(value).some((key) => privateParam.test(key))) throw Error(secret);
    if (Object.values(value).some((v) => v === null || typeof v === "object"))
      throw Error("Для каждого параметра укажите текст, число или логическое значение.");
  }
  if (
    field === "headers" &&
    Object.entries(value).some(
      ([key, v]) =>
        !/^(?:accept|accept-language|content-type|if-match|if-none-match|idempotency-key|x-[a-z0-9-]+)$/i.test(
          key,
        ) ||
        /auth|proxy|forward|override|method|original|rewrite|real-ip|host|url|uri|remote|client-ip|^x-.*\bkey\b/i.test(
          key,
        ) ||
        typeof v !== "string" ||
        !/^[\x20-\x7e]{1,512}$/.test(v),
    )
  )
    throw Error("Проверьте имена и текстовые значения заголовков. Служебные заголовки запрещены.");
  return value;
}

function RequestField({
  field,
  value,
  change,
}: {
  field: Field;
  value: AutomationValue | undefined;
  change: (value: AutomationValue | undefined) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<{
    text: string;
    value: AutomationValue | undefined;
    error?: string;
  }>();
  const current = draft?.value === value ? draft : undefined;
  const [label, placeholder] = fields[field];
  const control = {
    id,
    autoComplete: "off",
    spellCheck: false,
    placeholder,
    value:
      current?.text ?? (typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "")),
    "aria-invalid": !!current?.error,
    "aria-describedby": current?.error ? `${id}-error` : undefined,
    onInput: (event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const text = event.currentTarget.value;
      let next: AutomationValue | undefined;
      try {
        next = text.trim() ? parseField(field, text) : undefined;
        setDraft({ text, value: next });
      } catch (error) {
        // Невалидный черновик остаётся в поле. Старый запрос нельзя случайно отправить.
        next = "";
        setDraft({
          text,
          value: next,
          error: error instanceof Error ? error.message : "Проверьте значение.",
        });
      }
      if (next !== value) change(next);
    },
  };
  return (
    <label htmlFor={id}>
      {label}
      {field === "url" ? (
        <input {...control} type="url" maxLength={2048} />
      ) : (
        <textarea {...control} rows={field === "body" ? 4 : 2} />
      )}
      {current?.error && (
        <small id={`${id}-error`} role="alert">
          {current.error}
        </small>
      )}
    </label>
  );
}

export function HttpFields({
  node,
  onChange,
  connections,
}: {
  node: AutomationNode;
  onChange: (next: AutomationNode) => void;
  connections?: readonly HttpConnection[] | null | undefined;
}) {
  const { config, inputs } = node;
  const timeoutHint = useId();
  const staleHint = useId();
  const timeout = config.timeoutMs;
  const invalidTimeout =
    timeout !== undefined &&
    (typeof timeout !== "number" ||
      !Number.isSafeInteger(timeout) ||
      timeout < 1 ||
      timeout > 60000);
  const method = String(config.method ?? "GET");
  const ref = config.ref;
  const internal = ref !== undefined;
  const selected = connections?.find(
    (c) =>
      ref &&
      typeof ref === "object" &&
      "id" in ref &&
      "revision" in ref &&
      ref.id === c.id &&
      ref.revision === c.revision,
  );
  const stale = !!ref && !!connections && !selected;
  const write = method !== "GET";
  function change(key: string, value: AutomationValue | undefined) {
    const next = { ...config };
    if (value === undefined) delete next[key];
    else next[key] = value;
    if (key === "method" && value === "GET") {
      delete next.body;
      if (next.headers && typeof next.headers === "object") {
        next.headers = Object.fromEntries(
          Object.entries(next.headers).filter(([key]) => key.toLowerCase() !== "content-type"),
        );
      }
      const bindings = { ...inputs };
      delete bindings.body;
      onChange({ ...node, config: next, inputs: bindings });
    } else onChange({ ...node, config: next });
  }
  const field = (name: Field) => (
    <RequestField
      key={node.nodeId + name}
      field={name}
      value={config[name]}
      change={(value) => change(name, value)}
    />
  );
  return (
    <fieldset className="ae-http">
      <legend>HTTP-запрос</legend>
      <label>
        Метод
        <select value={method} onChange={(event) => change("method", event.currentTarget.value)}>
          {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </label>
      <label>
        Назначение
        <select
          value={internal ? "ref" : "url"}
          onChange={(event) => {
            const { url: _url, ref: _ref, ...rest } = config;
            onChange({
              ...node,
              config: event.currentTarget.value === "ref" ? { ...rest, ref: "" } : rest,
            });
          }}
        >
          <option value="url">Публичный адрес HTTPS</option>
          <option value="ref">Внутреннее подключение</option>
        </select>
      </label>
      {internal ? (
        <label>
          Подключение
          <select
            value={selected?.id ?? ""}
            disabled={!connections?.length}
            aria-invalid={stale}
            aria-describedby={stale ? staleHint : undefined}
            onChange={(event) => {
              const item = connections?.find((c) => c.id === event.currentTarget.value);
              if (item) change("ref", { id: item.id, revision: item.revision });
            }}
          >
            <option value="" disabled>
              {connections === null
                ? "Загрузка подключений…"
                : !connections
                  ? "Список недоступен"
                  : !connections.length
                    ? "Нет разрешённых подключений"
                    : "Выберите подключение"}
            </option>
            {connections?.map((item, index) => (
              <option key={item.id} value={item.id}>
                {item.label?.trim() || `Внутренний сервис ${index + 1}`}
              </option>
            ))}
          </select>
          {stale && (
            <small id={staleHint} role="alert">
              Сохранённое подключение изменилось или больше недоступно.
            </small>
          )}
        </label>
      ) : (
        field("url")
      )}
      {write && (!inputs.body || config.body !== undefined) && field("body")}
      {write &&
        (inputs.body && config.body !== undefined ? (
          <small role="alert">
            Очистите тело запроса, чтобы передать данные из входа «Содержимое».
          </small>
        ) : (
          <small>
            {inputs.body
              ? "Тело запроса берётся из входа «Содержимое»."
              : method === "DELETE"
                ? "Для DELETE тело необязательно."
                : "Введите JSON или свяжите вход «Содержимое» с полем предыдущего шага."}
          </small>
        ))}
      <details>
        <summary>Параметры и заголовки</summary>
        {field("query")}
        {field("headers")}
        <small>Не указывайте пароли, токены и ключи API.</small>
      </details>
      <label>
        Таймаут, мс
        <input
          type="number"
          min={1}
          max={60000}
          step={1}
          placeholder="20000"
          value={typeof timeout === "number" ? timeout : ""}
          aria-invalid={invalidTimeout}
          aria-describedby={invalidTimeout ? timeoutHint : undefined}
          onInput={(event) =>
            change(
              "timeoutMs",
              event.currentTarget.value ? event.currentTarget.valueAsNumber : undefined,
            )
          }
        />
        {invalidTimeout && (
          <small id={timeoutHint} role="alert">
            Укажите целое число от 1 до 60 000 мс.
          </small>
        )}
      </label>
      <small>
        Проба не обращается к сервису.{write && " Перед отправкой Луна запросит подтверждение."}
      </small>
    </fieldset>
  );
}
