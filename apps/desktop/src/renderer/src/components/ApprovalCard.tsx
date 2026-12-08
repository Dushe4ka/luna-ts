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

/**
 * Можно ли забрать фокус: он ни у чего (на `body`) или внутри ленты задачи — но не в поле
 * ввода, где пользователь печатает. Фокус в других частях окна (список задач, диалог)
 * карточка не трогает.
 */
function mayTakeFocus(card: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body) return true;
  if (
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLInputElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) {
    return false;
  }
  return card?.closest(".chat")?.contains(active) ?? false;
}

/** Правила, которые сохранит «Всегда для папки» (агент сохраняет их все). */
export function alwaysRules(request: ApprovalRequest): string[] {
  const listed = request.suggested_rules;
  if (listed !== undefined && listed.length > 0) return [...listed];
  return request.suggested_rule === "" ? [] : [request.suggested_rule];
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
  const rulesId = useId();
  const reject = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLFieldSetElement>(null);
  const { title, body } = describe(request);
  const rules = alwaysRules(request);

  // и когда кнопки снова стали доступны (переподключение)
  useEffect(() => {
    if (autoFocus && !disabled && mayTakeFocus(card.current)) {
      reject.current?.focus({ preventScroll: true });
    }
  }, [autoFocus, disabled]);

  const decide = (kind: DecisionKind) => onDecide(request.call_id, kind);
  return (
    <fieldset ref={card} className="approval" aria-labelledby={titleId}>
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
                aria-describedby={rulesId}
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
          {request.suggested_rule !== "" && (
            <p id={rulesId} className="approval__hint approval__rules">
              {`Будет сохранено: ${rules.join(", ")}`}
            </p>
          )}
          {hint !== null && <p className="approval__hint">{hint}</p>}
        </>
      )}
    </fieldset>
  );
});
