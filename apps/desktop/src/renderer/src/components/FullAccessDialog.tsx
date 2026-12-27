/** @jsxImportSource react */
// «Отмена» ничего не шлёт, фокус по умолчанию на ней.
import { useId, useState } from "react";
import type { AccessScope } from "../state/commands.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

export const FULL_ACCESS_TEXT =
  "Luna сможет без подтверждения выполнять команды и менять файлы на компьютере, в том числе вне проекта. " +
  "Откат работает только для файлов внутри проекта.";

/** Запреты действуют и при полном доступе. */
export const DENIES_STILL_APPLY = "Запреты из настроек продолжают действовать.";

const SCOPES: readonly { value: AccessScope; label: string; hint?: string }[] = [
  { value: "task", label: "Этот чат" },
  { value: "project", label: "Этот проект" },
  { value: "always", label: "Всегда", hint: "на все проекты, пока не выключите" },
];

interface FullAccessDialogProps {
  /** Область, выбранная заранее (набранное `/access full --project`); по умолчанию — задача. */
  initialScope?: AccessScope;
  /** Меню чата и настройки задают область заранее. */
  hideScope?: boolean;
  onConfirm: (scope: AccessScope) => void;
  onCancel: () => void;
}

export function FullAccessDialog({
  initialScope = "task",
  hideScope = false,
  onConfirm,
  onCancel,
}: FullAccessDialogProps) {
  const [scope, setScope] = useState<AccessScope>(initialScope);
  const legendId = useId();
  return (
    <ConfirmDialog
      title="Включить полный доступ?"
      message={
        <>
          {hideScope && (
            <p>
              {scope === "task"
                ? "Режим изменится только для этого чата."
                : "Полный доступ станет режимом по умолчанию для всех проектов."}
            </p>
          )}
          <p>{FULL_ACCESS_TEXT}</p>
          <p>{DENIES_STILL_APPLY}</p>
        </>
      }
      confirmLabel="Включить"
      tone="danger"
      onConfirm={() => onConfirm(scope)}
      onCancel={onCancel}
    >
      {!hideScope && (
        <div className="scope" role="radiogroup" aria-labelledby={legendId}>
          <span id={legendId} className="scope__legend">
            Для чего включить
          </span>
          {SCOPES.map((item) => (
            <div key={item.value} className="scope__item">
              <label className="scope__option">
                <input
                  type="radio"
                  name={`scope-${legendId}`}
                  value={item.value}
                  checked={scope === item.value}
                  aria-describedby={
                    item.hint === undefined ? undefined : `${legendId}-${item.value}`
                  }
                  onChange={() => setScope(item.value)}
                />
                {item.label}
              </label>
              {item.hint !== undefined && (
                <span id={`${legendId}-${item.value}`} className="scope__hint">
                  {item.hint}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </ConfirmDialog>
  );
}
