/** @jsxImportSource react */
// Карточка подтверждения в ленте: что Luna хочет сделать, diff правки и решения — «Отклонить»,
// «Разрешить» и тихое «Всегда для папки» с правилом словами. «Отклонить» получает фокус
// первой: Enter по привычке ничего не разрешает.
import type { ApprovalRequest } from "@luna/protocol";
import { memo, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { DecisionKind } from "../state/session.ts";
import { DiffView, diffLines } from "./DiffView.tsx";
import { Icon } from "./Icon.tsx";
import { QuestionCard } from "./QuestionCard.tsx";

const str = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

const pathOf = (args: Record<string, unknown>): string => str(args.file_path ?? args.path) || "?";

/** Что знает окно о файле записи: есть ли он уже (`null` — неизвестно). */
type Exists = boolean | null;

/** Заголовок («Luna хочет …») и тело карточки по инструменту. */
function describe(request: ApprovalRequest, exists: Exists): { title: string; body: ReactNode } {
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
      const lines = diffLines("", str(args.content));
      if (exists === true) {
        // старого содержимого в запросе нет: честно — «заменит целиком», без «−0»
        return {
          title: `перезаписать файл ${path}`,
          body: (
            <>
              <p className="approval__warn">
                <Icon name="alert" size={16} />
                Файл существует и будет заменён целиком
              </p>
              <DiffView path={path} lines={lines} caption="новое содержимое" />
            </>
          ),
        };
      }
      return {
        title: `${exists === false ? "создать" : "записать"} файл ${path}`,
        body: <DiffView path={path} lines={lines} />,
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

/** Описание запроса повторяет путь или команду, которые карточка и так показывает. */
function repeatsBody(request: ApprovalRequest): boolean {
  const desc = request.description.trim();
  if (desc === "") return true;
  if (desc === pathOf(request.args)) return true;
  if (request.name !== "execute") return false;
  const command = str(request.args.command).split(/\s+/u).filter(Boolean).join(" ");
  return command.startsWith(desc.replace(/…$/u, ""));
}

/** Правило словами: что именно Luna перестанет спрашивать в этой папке. */
export function ruleInWords(rule: string): string {
  const match = /^([\w-]+)(?::(.*)|\((.*)\))$/su.exec(rule.trim());
  const tail = "в этой папке без вопроса";
  if (match === null) return `Разрешать «${rule}» ${tail}`;
  const tool = match[1] as string;
  const subject = (match[2] ?? match[3] ?? "").trim();
  switch (tool) {
    case "write_file":
      return `Разрешать запись ${subject} ${tail}`;
    case "edit_file":
      return `Разрешать правки ${subject} ${tail}`;
    case "delete":
      return `Разрешать удаление ${subject} ${tail}`;
    case "execute": {
      if (subject === "*" || subject === "") return `Разрешать любые команды ${tail}`;
      const program = subject.replace(/\s+\*$/u, "");
      return program === subject
        ? `Разрешать команду «${subject}» ${tail}`
        : `Разрешать команду «${program}» с любыми аргументами ${tail}`;
    }
    default:
      return `Разрешать ${tool} для ${subject || "всего"} ${tail}`;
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
  /** Есть ли файл (путь — как в запросе): «создать» или «перезаписать». */
  fileExists?: ((path: string) => Promise<boolean | null>) | undefined;
  onDecide: (callId: string, kind: DecisionKind) => void;
}

export const ApprovalCard = memo(function ApprovalCard(props: ApprovalCardProps): ReactNode {
  if (props.request.name === "ask_user") {
    return <QuestionCard key={props.request.call_id} {...props} />;
  }
  return <ActionCard {...props} />;
});

function ActionCard({
  request,
  disabled,
  readOnly,
  autoFocus,
  hint = null,
  fileExists,
  onDecide,
}: ApprovalCardProps): ReactNode {
  const titleId = useId();
  const rulesId = useId();
  const reject = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLFieldSetElement>(null);
  const writePath = request.name === "write_file" ? pathOf(request.args) : null;
  const [exists, setExists] = useState<Exists>(null);
  const { title, body } = describe(request, exists);
  const rules = alwaysRules(request);

  // запись: есть ли файл — спросить главный процесс (только внутри папки задачи)
  useEffect(() => {
    if (writePath === null || fileExists === undefined) return;
    let alive = true;
    fileExists(writePath).then(
      (found) => {
        if (alive) setExists(found);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [writePath, fileExists]);

  // и когда кнопки снова стали доступны (переподключение)
  useEffect(() => {
    if (autoFocus && !disabled && mayTakeFocus(card.current)) {
      reject.current?.focus({ preventScroll: true });
    }
  }, [autoFocus, disabled]);

  const decide = (kind: DecisionKind) => onDecide(request.call_id, kind);
  const always = request.suggested_rule !== "";
  return (
    <fieldset ref={card} className="approval" aria-labelledby={titleId}>
      <div className="approval__head">
        <span className="approval__icon" aria-hidden="true">
          <Icon name="shield" size={18} />
        </span>
        <p id={titleId} className="approval__title">
          {`Luna хочет ${title}`}
        </p>
      </div>
      {!repeatsBody(request) && <p className="approval__desc">{request.description}</p>}
      {body}
      {readOnly ? (
        <p className="approval__hint">Папка задачи не найдена — решение недоступно.</p>
      ) : (
        <>
          <div className="approval__actions">
            {always && (
              <button
                type="button"
                className="approval__always"
                aria-describedby={rulesId}
                disabled={disabled}
                onClick={() => decide("always")}
              >
                Всегда для папки
              </button>
            )}
            <button
              ref={reject}
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => decide("reject")}
            >
              Отклонить
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={disabled}
              onClick={() => decide("approve")}
            >
              Разрешить
            </button>
          </div>
          {always && (
            <div className="approval__rules">
              <p id={rulesId} className="approval__hint">
                {`«Всегда для папки»: ${ruleInWords(request.suggested_rule)}.`}
              </p>
              <details className="approval__raw">
                <summary className="disclosure">Правило</summary>
                <p className="approval__raw-text">{`Будет сохранено: ${rules.join(", ")}`}</p>
              </details>
            </div>
          )}
          {hint !== null && <p className="approval__hint">{hint}</p>}
        </>
      )}
    </fieldset>
  );
}
