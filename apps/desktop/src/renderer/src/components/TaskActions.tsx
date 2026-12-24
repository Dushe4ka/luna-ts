/** @jsxImportSource react */
import { ServerError } from "@luna/client";
import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./Icon.tsx";
import "../styles/task-actions.css";

interface Props {
  id: string;
  name: string;
  branch?: boolean;
  onDeleteBranch?: (() => Promise<void>) | undefined;
  onChange: ((id: string, title: string | null) => Promise<void>) | null;
}

export function TaskActions({ id, name, branch = false, onDeleteBranch, onChange }: Props) {
  const [mode, setMode] = useState<"rename" | "delete" | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const rename = mode === "rename";
  const title = draft.trim();
  const invalid = rename && (!title || Array.from(title).length > 120);
  const renameLabel = branch ? "Переименовать ветку" : "Переименовать";
  const deleteLabel = branch ? "Удалить ветку" : "Удалить чат";
  const canDelete = branch ? !!onDeleteBranch : !!onChange;
  const disabled =
    pending || (rename ? invalid || !onChange || (branch && title === name) : !canDelete);
  function choose(action: "rename" | "delete") {
    setDraft(name);
    setError("");
    setMode(action);
  }
  async function submit() {
    if (disabled) return;
    setPending(true);
    try {
      if (rename) await onChange?.(id, title);
      else if (branch) await onDeleteBranch?.();
      else await onChange?.(id, null);
      setMode(null);
    } catch (e) {
      if (e instanceof ServerError && e.status === 409) {
        setError("Задача занята. Дождитесь завершения работы и повторите попытку.");
      } else if (rename) {
        setError("Не удалось сохранить название. Попробуйте ещё раз.");
      } else {
        setError(`Не удалось удалить ${branch ? "ветку" : "чат"}. Попробуйте ещё раз.`);
      }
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
          aria-label={renameLabel}
          title={renameLabel}
          aria-describedby={`task-name-${id}`}
          aria-haspopup="dialog"
          onClick={() => choose("rename")}
        >
          <Icon name="edit" size={17} />
        </button>
        <button
          type="button"
          disabled={!canDelete}
          aria-label={deleteLabel}
          title={deleteLabel}
          aria-describedby={`task-name-${id}`}
          aria-haspopup="dialog"
          onClick={() => choose("delete")}
        >
          <Icon name="trash" size={17} />
        </button>
      </div>
      {mode && (
        <ConfirmDialog
          title={rename ? (branch ? renameLabel : "Переименовать задачу") : `${deleteLabel}?`}
          tone={rename ? "default" : "danger"}
          focusInput={rename}
          message={
            rename ? undefined : branch ? (
              <span className="task-delete-copy">
                Ветку «{name}» можно восстановить в разделе «Удалённые ветки» в течение 30 дней.
                Другие чаты, ветки и файлы проекта сохранятся.
              </span>
            ) : (
              <span className="task-delete-copy">
                Чат «{name}» и все его версии будут удалены без возможности восстановления. Ветки
                сохранятся отдельно. Файлы останутся на диске.
              </span>
            )
          }
          confirmLabel={
            pending ? "Подождите…" : rename ? "Сохранить" : branch ? deleteLabel : "Удалить"
          }
          confirmDisabled={disabled}
          onCancel={() => {
            if (!pending) setMode(null);
          }}
          onConfirm={() => void submit()}
        >
          {rename && (
            <label className="task-edit">
              {branch ? "Название ветки" : "Название задачи"}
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
