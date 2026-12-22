/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { requestExtensionDraft } from "../../state/extension-draft.ts";
import "./ask-luna.css";

export function AskLuna({
  taskId,
  host,
  onCancel,
  onClose,
}: {
  taskId: string;
  host?: HTMLElement | null;
  onCancel: () => void;
  onClose: () => void;
}) {
  const [goal, setGoal] = useState("");
  const [preview, setPreview] = useState(false);
  const [draft, setDraft] = useState({ goal: "", text: "" });
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const label = preview ? "Запрос для Luna" : "Что вы хотите делать?";
  const value = preview ? draft.text : goal;

  useEffect(() => {
    const input = field.current;
    if (!input) return;
    input.focus();
    if (preview) input.setSelectionRange(0, 0);
  }, [preview]);

  function confirm() {
    if (!value.trim()) return;
    if (!preview) {
      const question = goal.trim();
      if (question !== draft.goal) {
        setDraft({
          goal: question,
          text: `Помоги подключить скил или MCP-сервер. ${question}\nОбъясни, что понадобится и какие права нужны. Перед установкой покажи настройки и спроси подтверждение.`,
        });
      }
      setPreview(true);
      return;
    }
    if (requestExtensionDraft(taskId, draft.text)) onClose();
    else setFailed(true);
  }

  async function copy() {
    const target = field.current;
    try {
      await navigator.clipboard.writeText(value);
      if (target === field.current && target?.value === value) setCopied("Скопировано");
    } catch {
      if (!target || target !== field.current || target.value !== value) return;
      target.focus();
      target.select();
      setCopied("Нажмите ⌘C или Ctrl+C");
    }
  }

  return (
    <ConfirmDialog
      host={host}
      title={preview ? "Черновик для чата" : "Попросить Luna"}
      message={
        preview
          ? "Проверьте текст. Он добавится в конец черновика чата. Отправить сообщение сможете сами."
          : "Опишите цель. Команды и названия серверов знать не обязательно."
      }
      cancelLabel="Закрыть"
      onCancel={onCancel}
      confirmLabel={preview ? "Добавить в чат" : "Подготовить запрос"}
      confirmDisabled={!value.trim()}
      onConfirm={confirm}
    >
      <div className="ask-luna">
        <label>
          {label}
          <textarea
            key={label}
            ref={field}
            rows={preview ? 7 : 4}
            value={value}
            placeholder={preview ? undefined : "Хочу, чтобы Luna находила задачи в GitHub"}
            onChange={(event) => {
              const text = event.currentTarget.value;
              if (preview) setDraft({ ...draft, text });
              else setGoal(text);
              setCopied("");
              setFailed(false);
            }}
          />
        </label>
        {preview ? (
          <div className="ask-luna__tools">
            <button
              className="btn"
              type="button"
              onClick={() => {
                setPreview(false);
                setFailed(false);
                setCopied("");
              }}
            >
              Назад
            </button>
            <button type="button" className="btn" disabled={!value.trim()} onClick={copy}>
              Скопировать
            </button>
            <span role="status">{copied}</span>
          </div>
        ) : (
          <small>Не добавляйте пароли и токены. На следующем шаге можно изменить запрос.</small>
        )}
        {failed && (
          <div role="alert">
            Поле чата сейчас недоступно. Скопируйте запрос или попробуйте ещё раз.
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
