/** @jsxImportSource react */
import type { CanvasDoc } from "@luna/protocol";
import { type MouseEvent, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { Markdown } from "../components/Markdown.tsx";
import {
  type Block,
  blocks,
  lineEndings,
  markdownOffset,
  type Span,
  sourceOffset,
} from "./bodyRanges.ts";
import { InlineReview } from "./InlineReview.tsx";
import { StaticHtml } from "./StaticHtml.tsx";
import { StaticSelection } from "./StaticSelection.tsx";
import type { CanvasSession } from "./session.ts";
import "./body.css";

export interface Props {
  doc: CanvasDoc;
  value: string;
  onChange: (value: string) => void;
  onAsk: (instruction: string, start: number, end: number) => void;
  onReview: (ids: string[], accept: boolean, text?: string) => void;
  busy: boolean;
  session?: CanvasSession;
  view: "document" | "source" | "preview";
  onLink: (url: string) => void;
}

type AskProps = Pick<Props, "busy" | "onAsk"> & { range: Span; close: () => void };

function Commands({ range, busy, onAsk, close }: AskProps) {
  const [custom, setCustom] = useState(false);
  const [prompt, setPrompt] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (custom) input.current?.focus();
  }, [custom]);
  function send(instruction: string) {
    if (busy || !instruction.trim()) return;
    onAsk(instruction.trim(), range.start, range.end);
    close();
  }
  return (
    <div className={`cvb-commands${custom ? " cvb-expanded" : ""}`}>
      {custom && (
        <form
          className="cvb-prompt"
          onSubmit={(event) => {
            event.preventDefault();
            send(prompt);
          }}
        >
          <input
            ref={input}
            value={prompt}
            aria-label="Инструкция для Luna"
            placeholder="Как изменить фрагмент?"
            onInput={(e) => setPrompt(e.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                close();
              }
            }}
          />
          <button
            className="cvb-primary"
            type="submit"
            aria-label="Отправить Luna"
            disabled={busy || !prompt.trim()}
          >
            <Icon name="send" size={18} />
          </button>
        </form>
      )}
      <div className="cvb-actions">
        {!custom && (
          <button
            type="button"
            className="cvb-luna"
            disabled={busy}
            onClick={() => setCustom(true)}
          >
            <svg
              aria-hidden="true"
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            >
              <path d="m10 5 2.3 6.7L19 14l-6.7 2.3L10 23l-2.3-6.7L1 14l6.7-2.3L10 5Zm9-4v8m-4-4h8" />
            </svg>
            С Luna
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => send("Сократи фрагмент")}>
          Сократить
        </button>
        <button type="button" disabled={busy} onClick={() => send("Упрости фрагмент")}>
          Упростить
        </button>
        <button
          type="button"
          disabled={busy}
          aria-label="Сделать списком"
          title="Сделать списком"
          onClick={() => send("Оформи фрагмент списком")}
        >
          <Icon name="tasks" size={18} />
        </button>
        <button type="button" className="cvb-end" aria-label="Закрыть команды" onClick={close}>
          <Icon name="close" size={18} />
        </button>
      </div>
    </div>
  );
}

type DraftProps = Pick<Props, "value" | "onChange" | "busy" | "onAsk">;

function Editor({
  value,
  onChange,
  onAsk,
  busy,
  start = 0,
  caret,
  finish,
}: DraftProps & {
  start?: number;
  caret?: number;
  finish?: () => void;
}) {
  const [selection, setSelection] = useState<Span & { value: string }>();
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = field.current;
    if (!area || caret === undefined) return;
    area.focus({ preventScroll: true });
    area.setSelectionRange(caret, caret);
  }, [caret]);
  function select(area: HTMLTextAreaElement) {
    const { selectionStart: from, selectionEnd: to } = area;
    setSelection(
      from === to
        ? undefined
        : {
            value,
            start: start + sourceOffset(value, from),
            end: start + sourceOffset(value, to),
          },
    );
  }
  const range =
    (selection?.value === value ? selection : undefined) ??
    (finish && value.trim() ? { start, end: start + value.length } : undefined);
  return (
    <fieldset
      className={finish ? "cvb-edit" : "cvb-source"}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) finish?.();
      }}
    >
      <textarea
        ref={field}
        aria-label={finish ? "Редактировать абзац" : "Исходный текст"}
        value={value.replaceAll("\r\n", "\n")}
        readOnly={busy}
        rows={1}
        spellCheck={!!finish}
        placeholder="Начните писать…"
        onInput={(event) => {
          setSelection(undefined);
          onChange(lineEndings(event.currentTarget.value, value));
        }}
        onSelect={(e) => select(e.currentTarget)}
        onMouseUp={(e) => select(e.currentTarget)}
        onKeyUp={(e) => select(e.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && (finish || selection)) {
            event.stopPropagation();
            setSelection(undefined);
            event.currentTarget.blur();
          }
        }}
      />
      {range && (
        <Commands
          range={range}
          busy={busy}
          onAsk={onAsk}
          close={() => {
            setSelection(undefined);
            finish?.();
          }}
        />
      )}
    </fieldset>
  );
}

interface Edit extends Block {
  caret: number;
  suffix: string;
  prefix: string;
}

function DocumentEditor({
  value,
  onChange,
  onLink,
  onAsk,
  busy,
}: DraftProps & Pick<Props, "onLink">) {
  const [edit, setEdit] = useState<Edit>();
  const [selection, setSelected] = useState<Span & { value: string }>();
  const selected = selection?.value === value ? selection : undefined;
  const root = useRef<HTMLDivElement>(null);
  // Вставка пустой строки не должна размонтировать поле посреди набора.
  const active =
    edit &&
    value.startsWith(edit.prefix) &&
    value.endsWith(edit.suffix) &&
    value.length >= edit.prefix.length + edit.suffix.length
      ? edit
      : undefined;
  const parts = active
    ? [
        ...blocks(active.prefix),
        { ...active, end: value.length - active.suffix.length },
        ...blocks(active.suffix, value.length - active.suffix.length),
      ]
    : blocks(value);
  if (!parts.length) parts.push({ start: 0, end: value.length, heading: 0 });

  function begin(block: Block, position = block.end) {
    setSelected(undefined);
    setEdit({
      ...block,
      prefix: value.slice(0, block.start),
      suffix: value.slice(block.end),
      caret: value.slice(block.start, position).replaceAll("\r\n", "\n").length,
    });
  }
  function position(node: Node, offset: number) {
    const parent = node instanceof Element ? node : node.parentElement;
    const container = parent?.closest<HTMLElement>("[data-cvb-start]");
    if (!container || !root.current?.contains(container)) return;
    const start = Number(container.dataset.cvbStart);
    const end = Number(container.dataset.cvbEnd);
    const local = markdownOffset(container, value.slice(start, end), node, offset);
    return local === undefined ? undefined : start + local;
  }
  function choose(event: MouseEvent, block: Block) {
    if ((event.target as Element).closest("a,button,input")) return;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    const start = range && position(range.startContainer, range.startOffset);
    if (range && !range.collapsed) {
      const end = position(range.endContainer, range.endOffset);
      setSelected(
        start !== undefined && end !== undefined && start < end ? { start, end, value } : undefined,
      );
    } else {
      begin(
        block,
        start !== undefined && start >= block.start && start <= block.end ? start : block.end,
      );
    }
  }

  return (
    <div className="cvb-document" ref={root}>
      {parts.map((block) => {
        const { start, end } = block;
        const editing = start === active?.start;
        const text = value.slice(start, end);
        const highlight = selected && selected.start < end && selected.end > start;
        return (
          <div
            key={start}
            className="cvb-block"
            data-level={block.heading || undefined}
            id={editing && block.heading ? `canvas-line-${start}` : undefined}
          >
            {editing ? (
              <Editor
                value={text}
                start={start}
                caret={active?.caret ?? 0}
                busy={busy}
                onAsk={onAsk}
                onChange={(next) =>
                  onChange(value.slice(0, start) + lineEndings(next, value) + value.slice(end))
                }
                finish={() => setEdit(undefined)}
              />
            ) : (
              <>
                {/* biome-ignore lint/a11y/noStaticElementInteractions: выделение мышью, для клавиатуры рядом кнопка редактирования. */}
                <div
                  className={`cvb-read${highlight ? " cvb-selected" : ""}`}
                  data-cvb-start={start}
                  data-cvb-end={end}
                  onMouseUp={(e) => {
                    if (e.button === 0) choose(e, block);
                  }}
                >
                  {text.trim() ? (
                    <Preview value={text} start={start} onLink={onLink} />
                  ) : (
                    <span>Начните писать…</span>
                  )}
                </div>
                <button
                  type="button"
                  className="cvb-pencil"
                  aria-label={`Редактировать абзац с позиции ${start}`}
                  title="Редактировать абзац"
                  onClick={() => begin(block)}
                >
                  <Icon name="edit" size={15} />
                </button>
                {highlight && selected.end <= end && (
                  <Commands
                    range={selected}
                    busy={busy}
                    onAsk={onAsk}
                    close={() => setSelected(undefined)}
                  />
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Общий безопасный рендер Markdown в просмотре и неизменённых участках рецензии. */
function Preview({
  value,
  onLink,
  start = 0,
}: Pick<Props, "value" | "onLink"> & { start?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const headings = blocks(value, start).filter((part) => part.heading);
    if (!headings.length) return;
    ref.current?.querySelectorAll(".md > :is(h1,h2,h3,h4,h5,h6)").forEach((node, index) => {
      const block = headings[index];
      if (block) node.id = `canvas-line-${block.start}`;
    });
  }, [value, start]);
  return (
    <div className="cvb-preview" ref={ref}>
      <Markdown text={value} onLink={onLink} />
    </div>
  );
}

export function CanvasBody({
  doc,
  value,
  onChange,
  onAsk,
  onReview,
  busy,
  session,
  view,
  onLink,
}: Props) {
  const draft = { value, onChange, onAsk, busy };
  const review = doc.changes.length > 0 && doc.content === value;
  return (
    <div className="cvb" data-format={doc.format}>
      {view !== "preview" && review ? (
        <InlineReview
          key={doc.version}
          doc={doc}
          onReview={onReview}
          busy={busy}
          renderText={(text, start) =>
            text.trim() ? (
              view === "document" && doc.format === "markdown" ? (
                <Preview value={text} start={start} onLink={onLink} />
              ) : (
                <pre className="cvb-plain">{text}</pre>
              )
            ) : null
          }
        />
      ) : view === "source" ? (
        <Editor {...draft} />
      ) : view === "preview" ? (
        <StaticSelection
          key={doc.id}
          session={session}
          busy={busy}
          html={doc.format === "html"}
          value={value}
        >
          {doc.format === "markdown" ? (
            <Preview value={value} onLink={onLink} />
          ) : doc.format === "html" ? (
            <StaticHtml text={value} inspectable={!!session} />
          ) : (
            <pre className="cvb-plain">{value}</pre>
          )}
        </StaticSelection>
      ) : doc.format === "markdown" ? (
        <DocumentEditor {...draft} onLink={onLink} />
      ) : (
        <Editor {...draft} />
      )}
    </div>
  );
}
