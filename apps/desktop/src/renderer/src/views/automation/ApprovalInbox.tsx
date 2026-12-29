/** @jsxImportSource react */
import {
  approvalInput,
  type StepApproval,
  type StepApprovalDecision,
  stepApprovalTicket,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { useEffect, useId, useRef, useState } from "react";
import { Glyph } from "./Glyph.tsx";
import "./Approval.css";

const date = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" });
type Props = { store: AutomationsStore; automationId: string };
type Edits = Record<string, string | boolean | number>;

function display(value: StepApproval["fields"][number]["value"]) {
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  return String(value ?? "");
}

function Answer({
  request,
  busy,
  submit,
}: {
  request: StepApproval;
  busy: boolean;
  submit: (decision: StepApprovalDecision) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const errors = useId();
  const edits: Edits = {};
  const ticket = stepApprovalTicket(request);
  const rows = request.fields.map((f, i) => {
    const raw = draft[f.name] ?? display(f.value);
    const value = approvalInput(f.type, raw);
    const invalid = value === undefined;
    const report = invalid && !!touched[f.name];
    const errorId = `${errors}-${i}`;
    if (f.editable && value !== undefined && value !== f.value) edits[f.name] = value;
    const edit = (e: { currentTarget: { value: string } }) =>
      setDraft({ ...draft, [f.name]: e.currentTarget.value });
    const props = {
      id: `${errorId}-control`,
      value: raw,
      disabled: busy,
      "aria-invalid": report,
      "aria-describedby": report ? errorId : undefined,
      onBlur: () => setTouched({ ...touched, [f.name]: true }),
    };
    return {
      invalid,
      element: (
        <div className="ae-approval-field" key={f.name}>
          {f.editable ? (
            <label htmlFor={props.id}>
              {f.name}
              {f.type === "boolean" ? (
                <select {...props} onChange={edit}>
                  <option value="">Выберите ответ</option>
                  <option>Да</option>
                  <option>Нет</option>
                </select>
              ) : f.type === "number" ? (
                <input {...props} onInput={edit} inputMode="decimal" maxLength={64} />
              ) : (
                <textarea
                  {...props}
                  onInput={edit}
                  rows={raw.length > 52 || raw.includes("\n") ? 3 : 1}
                  maxLength={2048}
                />
              )}
            </label>
          ) : (
            <div>
              <small>{f.name} · Только чтение</small>
              <bdi>{raw}</bdi>
            </div>
          )}
          {report && (
            <small id={errorId} role="alert">
              {f.type === "number"
                ? "Введите число, например 735,50."
                : "Заполните поле для одобрения."}
            </small>
          )}
          {Object.hasOwn(edits, f.name) && f.value !== null && (
            <small>
              Было <bdi>{display(f.value)}</bdi>
            </small>
          )}
        </div>
      ),
    };
  });
  const incomplete = rows.some((r) => r.invalid);
  return (
    <section aria-label={request.prompt} className="ae-approval-answer">
      <div>
        <strong>{request.prompt}</strong>
        <small>
          Версия {request.version} · Ответ до{" "}
          <time dateTime={new Date(request.expiresAt).toISOString()}>
            {date.format(request.expiresAt)}
          </time>
        </small>
      </div>
      <div className="ae-approval-fields">{rows.map((r) => r.element)}</div>
      <div className="ae-approval-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => submit({ ...ticket, decision: "reject" })}
        >
          Отклонить
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy || incomplete}
          onClick={() => submit({ ...ticket, decision: "approve", edits })}
        >
          {Object.keys(edits).length ? "Одобрить с правками" : "Одобрить"}
        </button>
      </div>
      {incomplete && <small>Для одобрения заполните все поля.</small>}
    </section>
  );
}

export function ApprovalInbox({ store, automationId }: Props) {
  const { sessionId, selectedId, details, snapshot, enabled } = useAutomations(store);
  if (
    !enabled ||
    selectedId !== automationId ||
    details?.definition.state !== "active" ||
    !(
      details.published?.graph.nodes.some((n) => n.type === "approval") ||
      details.published?.dependencies.length
    )
  )
    return null;
  return (
    <Queue
      key={JSON.stringify([sessionId, automationId])}
      store={store}
      automationId={automationId}
      seq={snapshot?.seq ?? 0}
    />
  );
}

function Queue({ store, automationId, seq }: Props & { seq: number }) {
  const [items, setItems] = useState<StepApproval[]>([]);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  const readKey = `${seq}-${refresh}`;
  const failed = failure === readKey;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void store
      .inspect(automationId, (api, scope) => api.stepApprovals(automationId).list(scope), signal)
      .then(
        (data) => {
          if (signal.aborted) return;
          setFailure(undefined);
          setItems(data.filter((item) => item.expiresAt > Date.now()));
        },
        () => {
          if (signal.aborted) return;
          setFailure(readKey);
          setItems([]);
        },
      );
    return () => controller.abort();
  }, [store, automationId, readKey]);

  const first = items[0];
  useEffect(() => {
    if (!first) return;
    const timer = setTimeout(
      () => {
        setItems((items) => items.filter((item) => item.expiresAt > Date.now()));
        setRefresh((n) => n + 1);
      },
      Math.min(2147483647, Math.max(0, first.expiresAt - Date.now() + 1)),
    );
    return () => clearTimeout(timer);
  }, [first]);

  async function submit(answer: StepApprovalDecision) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      await store.command((api, signal) => api.stepApprovals(automationId).decide(answer, signal));
      setItems((items) => items.filter((i) => i.requestId !== answer.requestId));
      setMessage(answer.decision === "approve" ? "Данные одобрены." : "Запрос отклонён.");
    } catch {
      setMessage("Не удалось подтвердить решение. Проверьте состояние запроса перед повтором.");
    } finally {
      pending.current = false;
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }
  if (!items.length && !failed && !message) return null;
  return (
    <div className="ae-approval-inbox">
      {failed && (
        <div role="alert" className="ae-row">
          Не удалось загрузить согласования.
          <button type="button" onClick={() => setRefresh((n) => n + 1)}>
            Обновить
          </button>
        </div>
      )}
      {message && (
        <div className="ae-row" role="status">
          {message}
          <button type="button" aria-label="Скрыть сообщение" onClick={() => setMessage("")}>
            <Glyph name="close" />
          </button>
        </div>
      )}
      {items.length > 0 && (
        <details>
          <summary>
            <Glyph name="shield" />
            На согласовании · {items.length}
            <Glyph name="right" />
          </summary>
          <div aria-busy={busy}>
            {items.map((item) => (
              <Answer
                key={`${item.requestId}-${item.revision}`}
                request={item}
                busy={busy}
                submit={submit}
              />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
