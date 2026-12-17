/** @jsxImportSource react */
import { ServerError } from "@luna/client";
import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./Icon.tsx";
import "../styles/task-actions.css";

interface Props {
  id: string;
  name: string;
  onChange: ((id: string, title: string | null) => Promise<void>) | null;
}

export function TaskActions({ id, name, onChange }: Props) {
  const [mode, setMode] = useState<"rename" | "delete" | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const rename = mode === "rename";
  const title = draft.trim();
  const invalid = rename && (!title || Array.from(title).length > 120);
  function choose(action: "rename" | "delete") {
    setDraft(name);
    setError("");
    setMode(action);
  }
  async function submit() {
    if (!onChange || pending || invalid) return;
    setPending(true);
    try {
      await onChange(id, rename ? title : null);
      setMode(null);
    } catch (e) {
      setError(
        e instanceof ServerError && e.status === 409
          ? "Задача занята. Дождитесь завершения работы и повторите попытку."
          : rename
            ? "Не удалось сохранить название. Попробуйте ещё раз."
            : "Не удалось удалить чат. Попробуйте ещё раз.",
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <div className="task-actions">
        <button
          type="button"
          disabled={!onChange}
          aria-label="Переименовать"
          title="Переименовать"
          aria-describedby={`task-name-${id}`}
          aria-haspopup="dialog"
          onClick={() => choose("rename")}
        >
          <Icon name="edit" size={17} />
        </button>
        <button
          type="button"
          disabled={!onChange}
          aria-label="Удалить чат"
          title="Удалить чат"
          aria-describedby={`task-name-${id}`}
          aria-haspopup="dialog"
          onClick={() => choose("delete")}
        >
          <Icon name="trash" size={17} />
        </button>
      </div>
      {mode && (
        <ConfirmDialog
          title={rename ? "Переименовать задачу" : "Удалить чат?"}
          tone={rename ? "default" : "danger"}
          focusInput={rename}
          message={
            rename ? undefined : (
              <span className="task-delete-copy">
                История чата «{name}» будет удалена без возможности восстановления. Файлы останутся
                на диске.
              </span>
            )
          }
          confirmLabel={pending ? "Подождите…" : rename ? "Сохранить" : "Удалить"}
          confirmDisabled={pending || invalid || !onChange}
          onCancel={() => {
            if (!pending) setMode(null);
          }}
          onConfirm={() => void submit()}
        >
          {rename && (
            <label className="task-edit">
              Название задачи
              <input
                value={draft}
                readOnly={pending}
                onInput={(e) => {
                  setDraft(e.currentTarget.value);
                  setError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              {invalid && (
                <span role="alert">{title ? "Максимум 120 символов" : "Введите название"}</span>
              )}
            </label>
          )}
          {error && (
            <p className="task-action-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}
