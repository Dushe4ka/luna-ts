/** @jsxImportSource react */
import type { CanvasChange } from "@luna/protocol";
import { Fragment, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import type { Props } from "./CanvasBody.tsx";

type ReviewProps = Pick<Props, "busy" | "onReview">;

function Suggestion({
  change,
  before,
  number,
  current,
  editing,
  hint,
  select,
  setEditing,
  busy,
  onReview,
}: ReviewProps & {
  change: CanvasChange;
  before: string;
  number: number;
  current: boolean;
  editing: boolean;
  hint: string | undefined;
  select: () => void;
  setEditing: (editing: boolean) => void;
}) {
  const [replacement, setReplacement] = useState(change.text);
  const field = useRef<HTMLTextAreaElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (editing && !busy) {
      field.current?.focus({ preventScroll: true });
      field.current?.scrollIntoView?.({ block: "center" });
    }
  }, [editing, busy]);
  function cancel() {
    setReplacement(change.text);
    setEditing(false);
    edit.current?.focus();
  }
  return (
    <section
      className="cvb-change"
      aria-label={`Правка ${number}`}
      aria-current={current || undefined}
      tabIndex={-1}
      onFocus={busy ? undefined : select}
    >
      <span className="cvb-number" aria-hidden="true">
        {number}
      </span>
      {before && <del>{before}</del>}
      {editing ? (
        <textarea
          ref={field}
          rows={1}
          value={replacement}
          aria-label={`Текст правки ${number}`}
          aria-describedby={hint}
          disabled={busy}
          onInput={(event) => setReplacement(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              cancel();
            }
          }}
        />
      ) : (
        change.text && <ins>{change.text}</ins>
      )}
      <div className="cvb-actions">
        <button
          type="button"
          className="cvb-primary"
          disabled={busy}
          onClick={() => {
            if (editing) onReview([change.id], true, replacement);
            else onReview([change.id], true);
          }}
        >
          <Icon name="check" size={17} />
          Принять
        </button>
        <button
          type="button"
          disabled={busy || editing}
          onClick={() => onReview([change.id], false)}
        >
          <Icon name="close" size={17} />
          Отклонить
        </button>
        <button
          type="button"
          className="cvb-end"
          ref={edit}
          disabled={busy}
          aria-label={editing ? "Отменить изменение" : "Изменить"}
          title={editing ? "Отменить изменение" : "Изменить"}
          onClick={() => (editing ? cancel() : setEditing(true))}
        >
          <Icon name={editing ? "back" : "edit"} size={18} />
        </button>
      </div>
    </section>
  );
}

export function InlineReview({
  doc,
  busy,
  onReview,
  renderText,
}: ReviewProps &
  Pick<Props, "doc"> & {
    renderText: (value: string, start: number) => ReactNode;
  }) {
  const ids = doc.changes.map((change) => change.id);
  const [current, setCurrent] = useState(0);
  const [editing, setEditing] = useState<string>();
  const [submitted, setSubmitted] = useState(false);
  const hint = useId();
  const root = useRef<HTMLDivElement>(null);
  const locked = busy || editing !== undefined;

  // CanvasSession синхронно включает busy. До смены версии оставляем поле
  // на месте, чтобы при ошибке можно было отправить тот же текст ещё раз.
  useLayoutEffect(() => {
    if (!submitted) return;
    setSubmitted(false);
    if (!busy) setEditing(undefined);
  }, [submitted, busy]);

  function jump(step: number) {
    const index = (current + step + ids.length) % ids.length;
    const target = root.current?.querySelectorAll<HTMLElement>(".cvb-change")[index];
    if (!target) return;
    setCurrent(index);
    const field = target.querySelector("textarea");
    const destination = field ?? target;
    destination.focus({ preventScroll: true });
    destination.scrollIntoView({ block: field ? "center" : "start" });
  }

  let cursor = 0;
  return (
    <div className="cvb-review" ref={root}>
      <div className="cvb-actions cvb-bulk">
        <div className="cvb-navigation">
          <button
            type="button"
            className="cvb-current"
            title="Перейти к текущей правке"
            aria-live="polite"
            disabled={busy}
            onClick={() => jump(0)}
          >
            Рецензия · {current + 1} из {ids.length}
          </button>
          {ids.length > 1 &&
            ([-1, 1] as const).map((step) => {
              const label = step < 0 ? "Предыдущая правка" : "Следующая правка";
              return (
                <button
                  type="button"
                  key={step}
                  title={label}
                  aria-label={label}
                  disabled={locked}
                  onClick={() => jump(step)}
                >
                  <Icon name="back" size={17} />
                </button>
              );
            })}
        </div>
        <button type="button" disabled={locked} onClick={() => onReview(ids, true)}>
          Принять все
        </button>
        <button type="button" disabled={locked} onClick={() => onReview(ids, false)}>
          Отклонить все
        </button>
        {editing !== undefined && (
          <span className="cvb-hint" role="status" id={hint}>
            Примите правку №{ids.indexOf(editing) + 1} или отмените ввод (Esc), чтобы перейти к
            другим.
          </span>
        )}
      </div>
      {doc.changes.map((change, index) => {
        const start = cursor;
        cursor = change.end;
        const active = editing === change.id;
        return (
          <Fragment key={change.id}>
            {renderText(doc.content.slice(start, change.start), start)}
            <Suggestion
              change={change}
              before={doc.content.slice(change.start, change.end)}
              number={index + 1}
              current={current === index}
              editing={active}
              hint={active ? hint : undefined}
              select={() => setCurrent(index)}
              setEditing={(enable) => {
                setCurrent(index);
                setEditing(enable ? change.id : undefined);
              }}
              busy={busy || (editing !== undefined && !active)}
              onReview={(...args) => {
                if (active) setSubmitted(true);
                onReview(...args);
              }}
            />
          </Fragment>
        );
      })}
      {renderText(doc.content.slice(cursor), cursor)}
    </div>
  );
}
