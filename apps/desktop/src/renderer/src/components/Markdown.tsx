/** @jsxImportSource react */
// Markdown ответа модели в React-элементы (markdown-to-jsx). Сырой HTML не разбирается и
// выводится текстом; картинки не грузятся (окно в сеть не ходит) — вместо них ссылка;
// ссылки открываются системным браузером через мост, окно никуда не переходит.
import MarkdownToJsx, { compiler, type MarkdownToJSX, RuleType } from "markdown-to-jsx/react";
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
import { DocumentMention, localDocument, type PreparedReply } from "./Documents.tsx";
import { Icon } from "./Icon.tsx";
import { SourceLink, type SourceLinks } from "./SourceLink.tsx";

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
  citations,
  onSource,
  onLink,
}: SourceLinks & {
  text: string;
  /** Ответ ещё пишется: недописанная разметка не мигает сырыми символами. */
  streaming?: boolean;
  onLink: (url: string) => void;
}): ReactNode {
  const options = useMemo(() => markdownOptions(onLink, streaming), [streaming, onLink]);
  if (!streaming && citations?.length && onSource)
    return (
      <div className="md">{prepareReply(text, onLink, { citations, onSource }, false).body}</div>
    );
  return (
    <div className="md">
      <MarkdownToJsx options={options}>{text}</MarkdownToJsx>
    </div>
  );
});

function markdownOptions(onLink: (url: string) => void, streaming: boolean): MarkdownToJSX.Options {
  return {
    disableParsingRawHTML: true,
    wrapper: Fragment,
    optimizeForStreaming: streaming,
    overrides: {
      a: { component: ExternalLink, props: { onLink } },
      img: { component: ImageLink, props: { onLink } },
      pre: { component: CodeBlock },
    },
  };
}

/** Только законченные ответы основного чата. Примеры в блоках кода не являются ссылками. */
export function prepareReply(
  text: string,
  onLink: (url: string) => void,
  { citations, onSource }: SourceLinks = {},
  documents = true,
): PreparedReply {
  // Ключи живут только в этом вызове компилятора. Произвольный URL ответа не может
  // превратиться в источник, даже если он совпадает с sourceId или меткой.
  const links = new Map<string, ReactNode>();
  let input = "";
  let offset = 0;
  if (onSource && citations?.length) {
    const prefix = crypto.randomUUID();
    let lastStart = -1;
    for (const citation of citations) {
      const { marker, start, end } = citation;
      const sameGroup = start === lastStart && end === offset;
      if (
        (start < offset && !sameGroup) ||
        end > text.length ||
        text.slice(start, end) !== `[${marker}]` ||
        text[end] === "(" ||
        text[start - 1] === "!"
      )
        continue;
      const key = `#${prefix}-${links.size}`;
      links.set(
        key,
        <SourceLink
          key={`source-${start}-${citation.sourceId}`}
          citation={citation}
          open={onSource}
        />,
      );
      input += `${sameGroup ? ` [${marker}]` : text.slice(offset, end)}(${key})`;
      lastStart = start;
      offset = end;
    }
  }
  input += text.slice(offset);
  const paths: string[] = [];
  const mention = (path: string, label: ReactNode) => {
    const index = paths.push(path) - 1;
    return (
      <DocumentMention key={`doc-${index}`} path={path} index={index}>
        {label}
      </DocumentMention>
    );
  };
  const body = compiler(input, {
    ...markdownOptions(onLink, false),
    renderRule(next, node, render, state) {
      if (node.type === RuleType.link && node.target) {
        const source = links.get(node.target);
        if (source) return source;
        if (!documents) return next();
        const path = localDocument(node.target);
        if (path) {
          const child = node.children[0];
          const label =
            node.children.length === 1 && child?.type === RuleType.text
              ? child.text
              : render(node.children, state);
          return mention(path, label);
        }
      }
      // Markdown со свободными пробелами в пути парсер оставляет текстом.
      if (documents && node.type === RuleType.text && node.text.includes("](")) {
        const parts: ReactNode[] = [];
        let start = 0;
        for (const match of node.text.matchAll(
          /(?<!!)\[([^[\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g,
        )) {
          const path = localDocument(match[2] ?? "");
          if (!path) continue;
          parts.push(node.text.slice(start, match.index), mention(path, match[1]));
          start = match.index + match[0].length;
        }
        if (start)
          return (
            <Fragment key={state.key}>
              {parts}
              {node.text.slice(start)}
            </Fragment>
          );
      }
      return next();
    },
  });
  const lines = text.trim().split(/\n+/);
  const onlyDocuments =
    paths.length === lines.length &&
    lines.every((line) => /^\s*(?:(?:[-*+]|\d+[.)])\s+)?\[[^\]]*\]\([^\n]*\)\s*$/.test(line));
  return { body, paths, onlyDocuments };
}
