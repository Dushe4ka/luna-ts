/** @jsxImportSource react */
// Карточка подтверждения в ленте: что Luna хочет сделать, diff правки и три решения.
// «Отклонить» получает фокус первой: Enter по привычке ничего не разрешает.
import type { ApprovalRequest } from "@luna/protocol";
import { memo, type ReactNode, useEffect, useId, useRef } from "react";
import type { DecisionKind } from "../state/session.ts";
import { DiffView, diffLines } from "./DiffView.tsx";

const str = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

const pathOf = (args: Record<string, unknown>): string => str(args.file_path ?? args.path) || "?";

/** Заголовок («Luna хочет …») и тело карточки по инструменту. */
function describe(request: ApprovalRequest): { title: string; body: ReactNode } {
  const { args } = request;
  switch (request.name) {
    case "execute":
      return {
        title: "выполнить команду",
        body: <pre className="approval__code">{`$ ${str(args.command)}`}</pre>,
      };
    case "edit_file": {
      const path = pathOf(args);
      return {
        title: `изменить файл ${path}`,
        body: (
          <DiffView path={path} lines={diffLines(str(args.old_string), str(args.new_string))} />
        ),
      };
    }
    case "write_file": {
      const path = pathOf(args);
      return {
        title: `записать файл ${path}`,
        body: <DiffView path={path} lines={diffLines("", str(args.content))} />,
      };
    }
    case "delete":
      return { title: `удалить ${pathOf(args)}`, body: null };
    default:
      return {
        title: `вызвать ${request.name}`,
        body: <pre className="approval__code">{JSON.stringify(args, null, 2)}</pre>,
      };
  }
}

/** Фокус в поле ввода (пользователь печатает) — карточка его не забирает. */
function typing(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLInputElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  );
}

export interface ApprovalCardProps {
  request: ApprovalRequest;
  /** Связь потеряна или решение уже отправлено: кнопки недоступны. */
  disabled: boolean;
  /** Задача только для чтения: решений нет. */
  readOnly: boolean;
  /** Взять фокус на «Отклонить» при появлении (только первая карточка). */
  autoFocus: boolean;
  /** Подсказка под кнопками (например, «нет связи»). */
  hint?: string | null;
  onDecide: (callId: string, kind: DecisionKind) => void;
}

export const ApprovalCard = memo(function ApprovalCard({
  request,
  disabled,
  readOnly,
  autoFocus,
  hint = null,
  onDecide,
}: ApprovalCardProps): ReactNode {
  const titleId = useId();
  const reject = useRef<HTMLButtonElement>(null);
  const { title, body } = describe(request);

  useEffect(() => {
    if (autoFocus && !typing()) reject.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const decide = (kind: DecisionKind) => onDecide(request.call_id, kind);
  return (
    <fieldset className="approval" aria-labelledby={titleId}>
      <p id={titleId} className="approval__title">
        {`Luna хочет ${title}`}
      </p>
      {request.description.trim() !== "" && <p className="approval__desc">{request.description}</p>}
      {body}
      {readOnly ? (
        <p className="approval__hint">Папка задачи не найдена — решение недоступно.</p>
      ) : (
        <>
          <div className="approval__actions">
            <button
              ref={reject}
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => decide("reject")}
            >
              Отклонить
            </button>
            {request.suggested_rule !== "" && (
              <button
                type="button"
                className="btn"
                title={`Правило: ${request.suggested_rule}`}
                disabled={disabled}
                onClick={() => decide("always")}
              >
                Всегда для папки
              </button>
            )}
            <button
              type="button"
              className="btn btn--primary"
              disabled={disabled}
              onClick={() => decide("approve")}
            >
              Разрешить
            </button>
          </div>
          {hint !== null && <p className="approval__hint">{hint}</p>}
        </>
      )}
    </fieldset>
  );
});
