/** @jsxImportSource react */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { AskSelection } from "../preview/LivePreview.tsx";
import { htmlSource } from "./StaticHtml.tsx";
import type { CanvasSession } from "./session.ts";
import "./body.css";

interface Props {
  session: CanvasSession | undefined;
  busy: boolean;
  html: boolean;
  value: string;
  children: ReactNode;
}

type Choice =
  | { kind: "inspect" }
  | { kind: "text"; quote: string; left: number; top: number }
  | { kind: "ask"; quote: string };

function selectedText(root: HTMLElement): Choice | undefined {
  const selection = window.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return;
  const quote = selection
    .toString()
    .trim()
    .slice(0, 4000)
    .replace(/[\uD800-\uDBFF]$/, "");
  if (!quote) return;
  const area = root.getBoundingClientRect();
  const page = root.closest("article")?.getBoundingClientRect() ?? area;
  const rect = range.getBoundingClientRect();
  const left = Math.max(0, Math.min(area.width - 108, rect.left - area.left + rect.width / 2 - 54));
  const limit =
    root.closest(".cvb-static")?.querySelector(".cvb-pick")?.getBoundingClientRect().bottom ??
    page.top;
  const top =
    rect.top - 52 >= Math.max(limit, page.top)
      ? rect.top - 52
      : Math.min(rect.bottom + 8, page.bottom - 48);
  return { kind: "text", quote, left, top: top - area.top };
}

function elementQuote(node: Element) {
  const source = htmlSource(node);
  if (!source) return;
  const { tag, id, offset } = source;
  // Только текст безопасного дерева, без href, обработчиков, стилей и соседних узлов.
  const excerpt = node.textContent
    ?.trim()
    .replace(/\s+/g, " ")
    .slice(0, 300)
    .replace(/[\uD800-\uDBFF]$/, "");
  return [`<${tag}${id ? ` id="${id}"` : ""}> · позиция ${offset} (UTF-16)`, excerpt]
    .filter(Boolean)
    .join("\n");
}

export function StaticSelection({ session, ...props }: Props) {
  if (!session) return props.children;
  return <Surface {...props} session={session} />;
}

function Surface({ session, busy, html, value, children }: Props & { session: CanvasSession }) {
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const [choice, choose] = useState<Choice>();
  const inspect = choice?.kind === "inspect";
  const [label, setLabel] = useState("");
  const source = useRef({ session, value });
  useLayoutEffect(() => {
    if (source.current.value !== value || source.current.session !== session) {
      source.current = { session, value };
      choose(undefined);
    } else if (busy) {
      choose((previous) => (previous?.kind === "ask" ? previous : undefined));
    }
  }, [busy, value, session]);

  useEffect(() => {
    const node = root.current;
    if (!node || busy || choice?.kind === "ask" || node.closest(".canvas-print")) return;
    const active = choice?.kind;
    function dismiss() {
      choose(undefined);
    }
    function show() {
      if (node && !inspect && !document.querySelector('[aria-modal="true"],dialog[open]'))
        choose(selectedText(node));
    }
    function selectionChanged() {
      if (document.activeElement === action.current) return;
      const range = window.getSelection();
      if (
        !range ||
        range.isCollapsed ||
        !node?.contains(range.anchorNode) ||
        !node.contains(range.focusNode)
      ) {
        dismiss();
      }
    }
    function outside(event: Event) {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        trigger.current?.contains(target) ||
        action.current?.contains(target)
      )
        return;
      if (!inspect || !node?.contains(target)) dismiss();
    }
    function key(event: KeyboardEvent) {
      if (event.key !== "Escape" && event.key !== "Tab" && event.key !== "a") return;
      if (!active && event.target !== node) return;
      if (event.defaultPrevented || document.querySelector('[aria-modal="true"],dialog[open]'))
        return;
      if (active && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (inspect) trigger.current?.focus({ preventScroll: true });
        else {
          if (document.activeElement === action.current) node?.focus({ preventScroll: true });
          if (node?.contains(window.getSelection()?.anchorNode ?? null))
            window.getSelection()?.removeAllRanges();
        }
        dismiss();
      } else if (
        active === "text" &&
        event.key === "Tab" &&
        !event.shiftKey &&
        document.activeElement !== action.current
      ) {
        event.preventDefault();
        action.current?.focus({ preventScroll: true });
      } else if (
        !inspect &&
        event.target === node &&
        (event.metaKey || event.ctrlKey) &&
        event.key === "a" &&
        node
      ) {
        event.preventDefault();
        window.getSelection()?.selectAllChildren(node);
        show();
      }
    }
    function keyboardSelection(event: KeyboardEvent) {
      if (event.key.startsWith("Arrow") || event.shiftKey || event.key === "Shift") show();
    }
    node.addEventListener("mouseup", show);
    node.addEventListener("keyup", keyboardSelection);
    document.addEventListener("keydown", key, true);
    if (active) {
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("focusin", outside, true);
    }
    if (active === "text") {
      document.addEventListener("selectionchange", selectionChanged);
      window.addEventListener("scroll", dismiss, true);
      window.addEventListener("resize", dismiss);
    }
    return () => {
      node.removeEventListener("mouseup", show);
      node.removeEventListener("keyup", keyboardSelection);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("selectionchange", selectionChanged);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [busy, choice?.kind, inspect]);

  useEffect(() => {
    const node = root.current;
    const button = trigger.current;
    if (!inspect || !node || !button || busy) return;
    let current: Element | undefined;
    let items: Element[] | undefined;
    function mark(next?: Element) {
      current?.removeAttribute("data-cvb-picked");
      current = next;
      current?.setAttribute("data-cvb-picked", "");
    }
    function hover(event: MouseEvent) {
      const target = event.target;
      mark(target instanceof Element && htmlSource(target) ? target : undefined);
      setLabel("");
    }
    function leave() {
      setLabel("");
      mark();
    }
    function pick(target: EventTarget | null) {
      if (!(target instanceof Element)) return;
      const quote = elementQuote(target);
      if (quote) {
        trigger.current?.focus({ preventScroll: true });
        choose({ kind: "ask", quote });
      }
    }
    function click(event: MouseEvent) {
      pick(event.target);
    }
    function navigate(event: KeyboardEvent) {
      if (event.key === "Enter" && current) {
        event.preventDefault();
        pick(current);
        return;
      }
      const step =
        event.key === "ArrowDown" || event.key === "ArrowRight"
          ? 1
          : event.key === "ArrowUp" || event.key === "ArrowLeft"
            ? -1
            : 0;
      if (!step || !node) return;
      event.preventDefault();
      items ??= [...node.querySelectorAll("*")].filter((item) => htmlSource(item));
      const index = current ? items.indexOf(current) : step > 0 ? -1 : 0;
      const next = items[(index + step + items.length) % items.length];
      if (!next) return;
      mark(next);
      next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      setLabel(elementQuote(next)?.slice(0, 100) ?? "");
    }
    node.addEventListener("mouseover", hover);
    node.addEventListener("mouseleave", leave);
    node.addEventListener("click", click);
    button.addEventListener("keydown", navigate);
    return () => {
      mark();
      node.removeEventListener("mouseover", hover);
      node.removeEventListener("mouseleave", leave);
      node.removeEventListener("click", click);
      button.removeEventListener("keydown", navigate);
    };
  }, [inspect, busy]);

  return (
    <div className="cvb-static">
      {html && (
        <div className="cvb-pick">
          <button
            type="button"
            className="cvb-pick-button"
            ref={trigger}
            disabled={busy}
            aria-pressed={inspect}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setLabel("");
              choose(inspect ? undefined : { kind: "inspect" });
            }}
          >
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            >
              <path d="M3 8V3h5m8 0h5v5M3 16v5h5M10 10l11 4-5 2-2 5z" />
            </svg>
            {inspect ? "Отменить выбор" : "Выбрать элемент"}
          </button>
          {inspect && (
            <span className="cvb-pick-hint" role="status">
              {label || "↑ ↓ · Enter"}
            </span>
          )}
        </div>
      )}
      <div className="cvb-fragment">
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: область выделения текста с клавиатуры */}
        <section ref={root} tabIndex={0} aria-label="Содержимое документа" data-inspect={inspect}>
          {children}
        </section>
        {choice?.kind === "text" && !busy && (
          <button
            type="button"
            ref={action}
            className="cvb-quote"
            title="Обсудить выделенный текст"
            style={{ left: choice.left, top: choice.top }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              root.current?.focus({ preventScroll: true });
              window.getSelection()?.removeAllRanges();
              choose({ kind: "ask", quote: choice.quote });
            }}
          >
            <Icon name="personal" size={16} />С Luna
          </button>
        )}
      </div>
      {choice?.kind === "ask" && (
        <AskSelection
          session={session}
          busy={busy}
          quote={choice.quote}
          close={() => choose(undefined)}
        />
      )}
    </div>
  );
}
