/** @jsxImportSource react */
import type { TableRequest } from "@luna/client";
import {
  AutomationRecordKey,
  type AutomationRecordRow,
  AutomationRecordValue,
  type AutomationTableCommand,
  type AutomationTableInfo,
  AutomationTableName,
  type AutomationTablePage,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import "./tables.css";

type ManagerProps = {
  store: AutomationsStore;
  table?: string | undefined;
  onSelect?: (table: string) => void;
};

function message(error: unknown) {
  const status = error && typeof error === "object" && "status" in error ? error.status : null;
  if (status === 409)
    return "Запись или таблица уже изменилась. Вернитесь к списку и проверьте данные.";
  if (status === 404 || status === 403) return "Нет доступа к таблицам этой области.";
  if (status === 422) return "Проверьте название, ключ и значение.";
  return "Нет ответа от Луны. Обновите список и проверьте данные.";
}

type Edit =
  | { kind: "table"; info?: AutomationTableInfo; name: string }
  | { kind: "row"; row?: AutomationRecordRow; name: string };

function EditForm({
  edit,
  table,
  enabled,
  request,
  done,
}: {
  edit: Edit;
  table: string;
  enabled: boolean;
  request: TableRequest;
  done: (table: string, notice: string) => void;
}) {
  const row = edit.kind === "row" ? edit.row : undefined;
  const info = edit.kind === "table" ? edit.info : undefined;
  const [name, setName] = useState(edit.name);
  const [json, setJson] = useState(!!row && typeof row.value !== "string");
  const [text, setText] = useState(() =>
    row ? (typeof row.value === "string" ? row.value : JSON.stringify(row.value, null, 2)) : "",
  );
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (removing) cancel.current?.focus();
    else if (row) input.current?.focus();
    else field.current?.focus();
  }, [removing, row]);

  async function send(command: AutomationTableCommand, target: string, notice: string) {
    if (!enabled) return;
    setBusy(true);
    setError("");
    try {
      await request(command);
      done(target, notice);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  function submit() {
    if (busy) return;
    if (edit.kind === "table") {
      const next = AutomationTableName.safeParse(name);
      if (!next.success) return setError("Введите название таблицы.");
      if (info)
        return send(
          { operation: "rename", table, name: next.data, expectedRevision: info.revision },
          next.data,
          "Таблица переименована.",
        );
      return send({ operation: "create", table: next.data }, next.data, "Таблица создана.");
    }
    if (!AutomationRecordKey.safeParse(name).success) return setError("Введите ключ записи.");
    let value: unknown = text;
    if (json) {
      try {
        value = JSON.parse(text);
      } catch {
        return setError("Проверьте скобки и кавычки в JSON.");
      }
    }
    const parsed = AutomationRecordValue.safeParse(value);
    if (!parsed.success)
      return setError("Проверьте значение. Размер записи не должен превышать 64 КБ.");
    return send(
      {
        operation: "upsert",
        table,
        key: name,
        value: parsed.data,
        expectedRevision: row?.revision ?? null,
      },
      table,
      "Запись сохранена.",
    );
  }
  function remove() {
    if (busy) return;
    if (row)
      return send(
        { operation: "delete", table, key: row.key, expectedRevision: row.revision },
        table,
        "Запись удалена.",
      );
    if (info)
      return send(
        { operation: "drop", table, confirmed: true, expectedRevision: info.revision },
        "",
        "Таблица удалена.",
      );
  }
  return (
    <form
      className="lt-edit"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!removing) void submit();
      }}
    >
      {removing ? (
        <p>
          {row
            ? `Удалить запись «${row.key}» из таблицы «${table}»?`
            : `Удалить таблицу «${table}» со всеми записями?`}{" "}
          Отменить удаление нельзя.
        </p>
      ) : (
        <>
          <label>
            {edit.kind === "table" ? "Название таблицы" : "Ключ"}
            <input
              ref={field}
              value={name}
              maxLength={edit.kind === "table" ? 96 : 256}
              disabled={busy}
              readOnly={!!row}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </label>
          {edit.kind === "row" && (
            <>
              <label>
                Формат значения
                <select
                  value={json ? "json" : "text"}
                  disabled={busy}
                  onChange={(e) => setJson(e.currentTarget.value === "json")}
                >
                  <option value="text">Текст</option>
                  <option value="json">JSON</option>
                </select>
              </label>
              <label>
                Значение
                <textarea
                  ref={input}
                  rows={5}
                  spellCheck={false}
                  disabled={busy}
                  value={text}
                  onChange={(e) => setText(e.currentTarget.value)}
                />
              </label>
            </>
          )}
          {info && <small>В других шагах прежнее название останется без изменений.</small>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="lt-actions">
        <button
          ref={cancel}
          type="button"
          className="lt-action"
          disabled={busy}
          onClick={() => {
            if (removing) {
              setRemoving(false);
              setError("");
            } else done(table, "");
          }}
        >
          Отмена
        </button>
        {removing ? (
          <button
            className="lt-action lt-danger"
            disabled={busy || !enabled}
            type="button"
            onClick={() => void remove()}
          >
            Удалить
          </button>
        ) : (
          <button className="lt-action lt-primary" disabled={busy || !enabled} type="submit">
            {busy ? "Сохраняю…" : edit.kind === "table" && !info ? "Создать" : "Сохранить"}
          </button>
        )}
      </div>
      {!removing && (row || info) && (
        <button
          className="lt-action lt-danger"
          type="button"
          disabled={busy}
          onClick={() => {
            setRemoving(true);
            setError("");
          }}
        >
          <Icon name="trash" size={16} />
          {row ? "Удалить запись" : "Удалить таблицу"}
        </button>
      )}
    </form>
  );
}

const unavailable = <small role="status">Таблицы этой области недоступны.</small>;

/** Переключение проекта сбрасывает строки и незавершённые правки до первого нового запроса. */
export function TableManager({ store, table, onSelect }: ManagerProps) {
  const { selectedId, sessionId, selectionRevision, enabled, connectionLost } =
    useAutomations(store);
  const request = useCallback<TableRequest>(
    (command, external) =>
      store.inspect(
        selectedId,
        (api, signal) => {
          if (api.sessionId !== sessionId) throw Error("scope_changed");
          return api.table(command, signal);
        },
        external,
      ),
    [store, selectedId, sessionId],
  );
  const scope = JSON.stringify([sessionId, selectionRevision, table]);
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (!connectionLost) opened.current = enabled ? scope : null;
  }, [enabled, connectionLost, scope]);
  if (!enabled && (!connectionLost || opened.current !== scope)) return unavailable;
  return (
    <TableBrowser
      key={scope}
      enabled={enabled}
      initial={table ?? ""}
      request={request}
      onSelect={onSelect}
    />
  );
}

function focusTitle(title: HTMLHeadingElement | null) {
  title?.focus();
}

function TableBrowser({
  initial,
  enabled,
  request,
  onSelect,
}: {
  initial: string;
  enabled: boolean;
  request: TableRequest;
  onSelect: ManagerProps["onSelect"];
}) {
  const [table, setTable] = useState(initial);
  const [query, setQuery] = useState<{ search: string; cursors: string[] }>({
    search: "",
    cursors: [],
  });
  const { search, cursors } = query;
  const [page, setPage] = useState<AutomationTablePage | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const after = cursors.at(-1);
  const info = page?.tables[0];
  useEffect(() => {
    if (!enabled) {
      setPage(null);
      return;
    }
    if (edit) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setLoading(true);
    const { search, cursors } = query;
    const after = cursors.at(-1);
    const timer = setTimeout(
      async () => {
        try {
          const cmd: AutomationTableCommand = table
            ? { operation: "list", table, after, search, limit: 12 }
            : { operation: "tables", after, limit: 12 };
          const next = await request(cmd, signal);
          if (!signal.aborted) setPage(next);
        } catch (e) {
          if (!signal.aborted) {
            setPage(null);
            setError(message(e));
          }
        } finally {
          if (!signal.aborted) setLoading(false);
        }
      },
      search ? 180 : 0,
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [table, query, request, edit, enabled]);
  function open(target: string, status = "") {
    setEdit(null);
    setPage(null);
    setTable(target);
    if (target !== table || !edit || (edit.kind === "row" && !edit.row && status)) {
      setQuery({ search: "", cursors: [] });
    }
    setNotice(status);
  }
  if (edit)
    return (
      <div className="luna-tables">
        <strong>
          {edit.kind === "row" ? table : edit.info ? "Настройки таблицы" : "Новая таблица"}
        </strong>
        <EditForm edit={edit} enabled={enabled} request={request} table={table} done={open} />
      </div>
    );
  return (
    <section aria-label="Локальные таблицы" className="luna-tables">
      {table && (
        <button className="lt-action lt-back" type="button" onClick={() => open("")}>
          <Icon name="back" size={16} />
          Все таблицы
        </button>
      )}
      <div className="lt-actions">
        <h3 key={table} ref={focusTitle} tabIndex={-1}>
          {table || "Таблицы Luna"}
        </h3>
        {enabled && table && info && (
          <button
            className="lt-action"
            type="button"
            aria-label="Настройки таблицы"
            onClick={() => setEdit({ kind: "table", name: table, info })}
          >
            <Icon name="settings" size={17} />
          </button>
        )}
      </div>
      {enabled && notice && <small role="status">{notice}</small>}
      {enabled && table && table !== initial && info && onSelect && (
        <button className="lt-action lt-primary" type="button" onClick={() => onSelect(table)}>
          <Icon name="check" size={16} />
          Выбрать для шага
        </button>
      )}
      {table && (
        <label>
          Поиск по ключу
          <input
            type="search"
            maxLength={256}
            value={search}
            onChange={(e) => {
              setQuery({ search: e.currentTarget.value, cursors: [] });
              setNotice("");
            }}
          />
        </label>
      )}
      {!enabled ? (
        unavailable
      ) : error ? (
        <>
          <p role="alert">{error}</p>
          <button className="lt-action" type="button" onClick={() => setQuery({ ...query })}>
            Повторить
          </button>
        </>
      ) : loading || !page ? (
        <small role="status">Загрузка…</small>
      ) : (
        <>
          {table && info ? (
            <>
              <div className="lt-actions">
                <small>Записей · {info.count}</small>
                <button
                  className="lt-action"
                  type="button"
                  aria-label="Добавить запись"
                  onClick={() => setEdit({ kind: "row", name: "" })}
                >
                  <Icon name="plus" size={16} />
                  Добавить
                </button>
              </div>
              {page.rows.length ? (
                <ul className="lt-list">
                  {page.rows.map((row) => (
                    <li key={row.key}>
                      <button
                        className="lt-action lt-item"
                        type="button"
                        aria-label={`Изменить запись ${row.key}`}
                        onClick={() => setEdit({ kind: "row", name: row.key, row })}
                      >
                        <span>
                          <b title={row.key}>{row.key}</b>
                          <small>
                            {typeof row.value === "string" && row.value
                              ? row.value.slice(0, 160)
                              : JSON.stringify(row.value).slice(0, 160)}
                          </small>
                        </span>
                        <Icon name="edit" size={16} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <small role="status">
                  {search
                    ? "Совпадений нет. Попробуйте другую часть ключа."
                    : after
                      ? "Страница опустела. Вернитесь назад."
                      : "В таблице пока нет записей."}
                </small>
              )}
            </>
          ) : (
            <>
              {!info && (
                <small>
                  {table ? "Такой таблицы пока нет." : "Создайте первую таблицу в этой области."}
                </small>
              )}
              <button
                className="lt-action"
                type="button"
                onClick={() => setEdit({ kind: "table", name: table })}
              >
                <Icon name="plus" size={16} />
                Создать таблицу
              </button>
              <ul className="lt-list">
                {page.tables.map((item) => (
                  <li key={item.name}>
                    <button
                      className="lt-action lt-item"
                      type="button"
                      onClick={() => open(item.name)}
                    >
                      <b>{item.name}</b>
                      <small>{item.count}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {(after || page.next) && (
            <div className="lt-actions">
              <button
                className="lt-action"
                type="button"
                disabled={!after}
                onClick={() => setQuery({ search, cursors: cursors.slice(0, -1) })}
              >
                Назад
              </button>
              <small>Стр. {cursors.length + 1}</small>
              <button
                className="lt-action"
                type="button"
                disabled={!page.next}
                onClick={() => {
                  if (page.next) setQuery({ search, cursors: [...cursors, page.next] });
                }}
              >
                Далее
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
