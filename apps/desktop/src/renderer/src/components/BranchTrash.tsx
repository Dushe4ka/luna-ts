/** @jsxImportSource react */
import type { SessionStatusRow } from "@luna/client";
import { useEffect, useRef, useState } from "react";
import { displayTitle } from "../state/pending-titles.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  deleted: readonly SessionStatusRow[];
  removed: SessionStatusRow | undefined;
  onRestored: (task: SessionStatusRow) => void;
  onDismiss: () => void;
  onTrashBranch: ((id: string, restore: boolean) => Promise<void>) | undefined;
}

/** Уведомление живёт вне строки: после удаления та исчезнет из дерева. */
export function BranchTrash({ deleted, removed, onDismiss, onTrashBranch, onRestored }: Props) {
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const undo = useRef<HTMLButtonElement>(null);
  const undoId = removed?.id;
  const disabled = !onTrashBranch || pending !== null;

  useEffect(() => {
    if (!undoId) {
      onDismiss();
      setPaused(false);
      return;
    }
    if (paused || pending || failed === undoId) return;
    const timer = setTimeout(onDismiss, 8500);
    return () => clearTimeout(timer);
  }, [undoId, paused, pending, failed, onDismiss]);

  useEffect(() => {
    if (undoId && document.activeElement === document.body) undo.current?.focus();
  }, [undoId]);

  async function restore(task: SessionStatusRow) {
    const id = task.id;
    if (!onTrashBranch || pending) return;
    setPending(id);
    setFailed(null);
    try {
      await onTrashBranch(id, true);
      if (id === undoId) onDismiss();
      onRestored(task);
    } catch {
      setFailed(id);
    } finally {
      setPending(null);
    }
  }

  return (
    <>
      {removed && (
        <div className="branch-notice" role="status">
          Ветка удалена
          <button
            ref={undo}
            type="button"
            disabled={disabled}
            onFocus={(e) => setPaused(e.currentTarget.matches(":focus-visible"))}
            onBlur={() => setPaused(false)}
            onClick={() => void restore(removed)}
          >
            {pending === undoId ? "Возвращаем…" : "Отменить"}
          </button>
        </div>
      )}
      {failed && (undoId === failed || deleted.some((task) => task.id === failed)) && (
        <p className="tasks__error" role="alert">
          Не удалось восстановить ветку. Попробуйте ещё раз.
        </p>
      )}
      {deleted.length > 0 && (
        <details className="branch-trash">
          <summary>Удалённые ветки · {deleted.length}</summary>
          <p>Можно восстановить в течение 30 дней после удаления.</p>
          {deleted.map((task) => {
            const name = displayTitle(task);
            return (
              <button
                key={task.id}
                type="button"
                disabled={disabled}
                aria-label={`Восстановить ветку «${name}»`}
                title={`Восстановить ветку «${name}»`}
                onClick={() => void restore(task)}
              >
                <Icon name="back" size={16} />
                <span>{pending === task.id ? "Возвращаем…" : `Вернуть · ${name}`}</span>
              </button>
            );
          })}
        </details>
      )}
    </>
  );
}
