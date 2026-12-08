/** @jsxImportSource react */
// Подтверждение «Полного доступа»: текст спецификации дословно и область — эта задача (по
// умолчанию), этот проект или всегда. «Отмена» ничего не шлёт; фокус по умолчанию на ней.
import { useId, useState } from "react";
import type { AccessScope } from "../state/commands.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

/** Вопрос перед включением (спека «Уровень „Полный доступ“ в интерфейсе», дословно). */
export const FULL_ACCESS_TEXT =
  "Luna сможет менять любые файлы на компьютере и выполнять любые команды без вопросов. " +
  "Откат работает только для файлов внутри проекта.";

const SCOPES: readonly { value: AccessScope; label: string }[] = [
  { value: "task", label: "эта задача" },
  { value: "project", label: "этот проект" },
  { value: "always", label: "всегда" },
];

interface FullAccessDialogProps {
  /** Область, выбранная заранее (набранное `/access full --project`); по умолчанию — задача. */
  initialScope?: AccessScope;
  /** Область уже задана (уровень по умолчанию в настройках — «всегда»): выбора нет. */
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
      message={FULL_ACCESS_TEXT}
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
            <label key={item.value} className="scope__option">
              <input
                type="radio"
                name={`scope-${legendId}`}
                value={item.value}
                checked={scope === item.value}
                onChange={() => setScope(item.value)}
              />
              {item.label}
            </label>
          ))}
        </div>
      )}
    </ConfirmDialog>
  );
}
