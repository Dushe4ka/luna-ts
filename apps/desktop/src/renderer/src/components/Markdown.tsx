/** @jsxImportSource react */
// Markdown ответа модели в React-элементы (markdown-to-jsx). Сырой HTML не разбирается и
// выводится текстом; картинки не грузятся (окно в сеть не ходит) — вместо них ссылка;
// ссылки открываются системным браузером через мост, окно никуда не переходит.
import MarkdownToJsx, { type MarkdownToJSX } from "markdown-to-jsx/react";
import { Fragment, type MouseEvent, memo, type ReactNode, useMemo } from "react";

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
