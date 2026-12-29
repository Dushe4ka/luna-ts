/** @jsxImportSource react */
import type { Item } from "@luna/react";
import { createContext, type Ref, useEffect, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./Icon.tsx";
import "./message-actions.css";

type UserItem = Extract<Item, { kind: "user" }>;

export interface MessageActions {
  disabled: boolean;
  edit: (item: UserItem, text: string) => Promise<void>;
  fork: (item: UserItem) => Promise<void>;
  versions: (item: UserItem) => {
    automation?: { file: boolean; create: () => Promise<void> };
    index: number;
    total: number;
    select: (index: number) => void;
  } | null;
}

export const MessageActionsContext = createContext<MessageActions | null>(null);

function CopyMessage({ text }: { text: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), 2000);
    return () => window.clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }

  const feedback = result === "copied" ? "Скопировано" : "Не удалось скопировать сообщение";
  return (
    <button
      type="button"
      aria-label="Копировать сообщение"
      title={result ? feedback : "Копировать сообщение"}
      data-copy={result}
      onClick={copy}
    >
      <Icon
        name={result === "copied" ? "check" : result === "failed" ? "alert" : "copy"}
        size={17}
      />
      <span className="visually-hidden" aria-live="polite">
        {result && feedback}
      </span>
    </button>
  );
}

export function MessageControls({
  text,
  versions,
  disabled,
  pending,
  editRef,
  onEdit,
  onFork,
}: {
  text: string;
  versions: ReturnType<MessageActions["versions"]>;
  disabled: boolean;
  pending: boolean;
  editRef: Ref<HTMLButtonElement>;
  onEdit: () => void;
  onFork?: (() => void) | undefined;
}) {
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const automation = versions?.automation;
  if (!text && !onFork) return null;
  return (
    <div className="message-controls">
      {versions && versions.total > 1 && (
        <div className="message-versions">
          <button
            type="button"
            title="Предыдущая версия"
            aria-label="Предыдущая версия"
            disabled={disabled}
            onClick={() => versions.select((versions.index + versions.total - 1) % versions.total)}
          >
            <Icon name="back" size={17} />
          </button>
          <span aria-live="polite">
            {versions.index + 1} / {versions.total}
          </span>
          <button
            type="button"
            title="Следующая версия"
            aria-label="Следующая версия"
            disabled={disabled}
            onClick={() => versions.select((versions.index + 1) % versions.total)}
          >
            <Icon name="back" size={17} />
          </button>
        </div>
      )}
      <div className="message-tools">
        {text && <CopyMessage text={text} />}
        {automation && (
          <button
            type="button"
            aria-label="Создать автоматизацию"
            title="Создать автоматизацию"
            disabled={disabled || saving}
            onClick={() => {
              setFailed(false);
              setReview(true);
            }}
          >
            <Icon name="calendar" size={17} />
          </button>
        )}
        {automation && review && (
          <ConfirmDialog
            title="Создать автоматизацию?"
            confirmLabel="Создать черновик"
            confirmDisabled={disabled || saving || failed}
            onCancel={() => {
              if (!saving) setReview(false);
            }}
            onConfirm={async () => {
              if (saving || failed || disabled) return;
              setSaving(true);
              try {
                await automation.create();
                setReview(false);
              } catch {
                setFailed(true);
              } finally {
                setSaving(false);
              }
            }}
            message={
              <>
                <strong>
                  {automation.file ? "Обработка файла" : "Повторить поручение"} · Вручную
                </strong>
                <p>
                  В черновике будут два шага — ручной запуск и заготовка поручения. Уточните{" "}
                  {automation.file ? "файл" : "входные данные"}, дату, действия и получателя на
                  схеме.
                </p>
                <p>Текст чата и разрешения не переносятся. Модель не запускается.</p>
                {failed && (
                  <p role="alert">
                    Не удалось подтвердить создание. Проверьте черновики в планировщике.
                  </p>
                )}
              </>
            }
          />
        )}
        {onFork && (
          <>
            <button
              ref={editRef}
              type="button"
              title="Изменить сообщение"
              aria-label="Изменить сообщение"
              disabled={disabled}
              onClick={onEdit}
            >
              <Icon name="edit" size={17} />
            </button>
            <button
              type="button"
              title="Создать ветку"
              aria-label="Создать ветку"
              disabled={disabled}
              aria-busy={pending}
              onClick={onFork}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="6" cy="5" r="2.5" />
                <circle cx="18" cy="5" r="2.5" />
                <circle cx="6" cy="19" r="2.5" />
                <path d="M6 8v8M18 8c0 7-12 2-12 8" />
              </svg>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
