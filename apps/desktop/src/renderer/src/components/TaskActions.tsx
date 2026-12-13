/** @jsxImportSource react */
import { ServerError } from "@luna/client";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import "../styles/task-actions.css";

interface Props {
  id: string;
  name: string;
  onChange: ((id: string, title: string | null) => Promise<void>) | null;
}

export function TaskActions({ id, name, onChange }: Props) {
  const [mode, setMode] = useState<"menu" | "rename" | "delete" | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const rename = mode === "rename";
  const title = draft.trim();
  const invalid = rename && (!title || Array.from(title).length > 120);
  useEffect(() => {
    if (mode !== "menu") return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMode(null);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    root.current?.querySelector<HTMLElement>(".task-options button")?.focus();
    root.current
      ?.querySelector<HTMLElement>(".task-options")
      ?.scrollIntoView?.({ block: "nearest" });
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [mode]);
  function choose(action: "rename" | "delete") {
    trigger.current?.focus();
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
    <div className="task-actions" ref={root}>
      <button
        type="button"
        className="task-more"
        ref={trigger}
        disabled={!onChange}
        aria-label="Действия с задачей"
        aria-describedby={`task-name-${id}`}
        aria-expanded={mode === "menu"}
        onClick={() => setMode(mode === "menu" ? null : "menu")}
        onKeyDown={(e) => {
          if (mode === "menu" && e.key === "Escape") {
            e.stopPropagation();
            setMode(null);
          }
        }}
      >
        ⋯
      </button>
      {mode === "menu" && (
        <fieldset
          className="task-options"
          aria-label="Действия с задачей"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setMode(null);
              trigger.current?.focus();
            }
          }}
        >
          <button type="button" onClick={() => choose("rename")}>
            Переименовать
          </button>
          <button type="button" onClick={() => choose("delete")}>
            Удалить чат
          </button>
        </fieldset>
      )}
      {(rename || mode === "delete") && (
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
    </div>
  );
}
