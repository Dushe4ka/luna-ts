/** @jsxImportSource react */
// Markdown ответа модели в React-элементы (markdown-to-jsx). Сырой HTML не разбирается и
// выводится текстом; картинки не грузятся (окно в сеть не ходит) — вместо них ссылка;
// ссылки открываются системным браузером через мост, окно никуда не переходит.
import MarkdownToJsx, { type MarkdownToJSX } from "markdown-to-jsx/react";
import {
  Fragment,
  type HTMLAttributes,
  type MouseEvent,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Icon } from "./Icon.tsx";

/** Какие ссылки можно отдать системе: только веб и почта. */
const EXTERNAL = /^(?:https?:|mailto:)/i;

/** Можно ли открыть адрес снаружи. */
export function isExternal(url: string | undefined): url is string {
  return url !== undefined && EXTERNAL.test(url.trim());
}

interface LinkProps {
  href?: string | undefined;
  title?: string | undefined;
  children?: ReactNode;
  onLink: (url: string) => void;
}

function ExternalLink({ href, title, children, onLink }: LinkProps) {
  if (!isExternal(href)) return <span className="md-link-text">{children}</span>;
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    onLink(href);
  };
  return (
    <a className="md-link" href={href} title={title ?? href} onClick={open} rel="noreferrer">
      {children}
    </a>
  );
}

interface ImageProps {
  src?: string | undefined;
  alt?: string | undefined;
  onLink: (url: string) => void;
}

/** Картинка из ответа — ссылкой: сеть окну закрыта, а `<img>` попытался бы её загрузить. */
function ImageLink({ src, alt, onLink }: ImageProps) {
  const label = `Картинка: ${alt?.trim() || "без подписи"}`;
  return (
    <ExternalLink href={src} onLink={onLink}>
      {label}
    </ExternalLink>
  );
}

type CopyState = "idle" | "copied" | "failed";

function CodeBlock({ children, ...props }: HTMLAttributes<HTMLPreElement>) {
  const pre = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pre.current?.textContent ?? "");
      setState("copied");
    } catch {
      setState("failed");
    }
  };

  const label =
    state === "copied" ? "Скопировано" : state === "failed" ? "Не удалось" : "Копировать";
  const icon = state === "copied" ? "check" : state === "failed" ? "alert" : "copy";
  return (
    <div className="md-code">
      <pre ref={pre} {...props}>
        {children}
      </pre>
      <button
        type="button"
        className={`md-code__copy${state === "idle" ? "" : ` md-code__copy--${state}`}`}
        title={state === "failed" ? "Не удалось скопировать код" : "Скопировать код"}
        aria-live="polite"
        onClick={copy}
      >
        <Icon name={icon} size={16} />
        <span className="visually-hidden">{label}</span>
      </button>
    </div>
  );
}

export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  onLink,
}: {
  text: string;
  /** Ответ ещё пишется: недописанная разметка не мигает сырыми символами. */
  streaming?: boolean;
  onLink: (url: string) => void;
}): ReactNode {
  const options = useMemo<MarkdownToJSX.Options>(
    () => ({
      disableParsingRawHTML: true,
      wrapper: Fragment,
      optimizeForStreaming: streaming,
      overrides: {
        a: { component: ExternalLink, props: { onLink } },
        img: { component: ImageLink, props: { onLink } },
        pre: { component: CodeBlock },
      },
    }),
    [streaming, onLink],
  );
  return (
    <div className="md">
      <MarkdownToJsx options={options}>{text}</MarkdownToJsx>
    </div>
  );
});
