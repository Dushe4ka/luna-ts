/** @jsxImportSource react */
import type { Citation, ViewedSource } from "@luna/protocol";
import type { Item } from "@luna/react";
import { useEffect, useState } from "react";
import { address } from "../preview/source-target.ts";
import "./sources.css";

export interface SourceLinks {
  citations?: readonly Citation[] | undefined;
  onSource?: ((citation: ViewedSource) => void) | undefined;
}

export function SourceLink({
  citation,
  open,
}: {
  citation: ViewedSource;
  open: (citation: ViewedSource) => void;
}) {
  const label = `${citation.ocr ? "Распознано · " : ""}${citation.displayName}${citation.locator ? ` · ${address(citation.locator)}` : ""}`;
  return (
    <button
      type="button"
      className="source-link"
      aria-label={label}
      title={label}
      onClick={() => open(citation)}
    >
      <bdi>
        {citation.ocr && "Распознано · "}
        {citation.displayName}
      </bdi>
      {citation.locator && <span> · {address(citation.locator)}</span>}
    </button>
  );
}

export function ViewedFiles({
  files,
  open,
  additional = false,
}: {
  files?: readonly ViewedSource[] | undefined;
  additional?: boolean;
  open?: SourceLinks["onSource"];
}) {
  if (!files?.length || !open) return null;
  const link = (file: ViewedSource) => (
    <SourceLink key={file.sourceId} citation={file} open={open} />
  );
  return (
    <div className="source-files">
      <span>{additional ? "Также просмотрено" : "Просмотрено"}</span>
      {files.slice(0, 3).map(link)}
      {files.length > 3 && (
        <details>
          <summary className="disclosure">Ещё {files.length - 3}</summary>
          <div>{files.slice(3).map(link)}</div>
        </details>
      )}
    </div>
  );
}

export function SourceSummary({
  item,
  draft,
  open,
}: {
  open?: SourceLinks["onSource"];
  item: Extract<Item, { kind: "assistant" }>;
  draft?: ((text: string) => void) | undefined;
}) {
  const { coverage, viewed } = item;
  const additional = !!item.citations?.length;
  const files = !!(open && item.viewedSources?.length);
  const links = files ? (
    <ViewedFiles files={item.viewedSources} open={open} additional={additional} />
  ) : viewed?.length ? (
    <p>
      {additional ? "Также просмотрено" : "Просмотрено"} — {viewed.join(", ")}
    </p>
  ) : null;
  const continuation = coverage?.continuation;
  const [elapsed, setElapsed] = useState<number>();
  const deadline = continuation?.expiresAt;
  useEffect(() => {
    if (!deadline || deadline <= Date.now()) return;
    const timer = setTimeout(() => setElapsed(deadline), deadline - Date.now());
    return () => clearTimeout(timer);
  }, [deadline]);

  // Без цитаты ссылки остаются сразу под ответом. При наличии цитаты
  // прочие файлы не должны выглядеть как обоснование ответа.
  if (!coverage && (!links || (!additional && files))) return links;
  const invalid = (reason: string) =>
    /cursor.expired|expired.cursor|курсор недействителен/i.test(reason);
  const reasons = coverage?.reasons.filter((reason) => !invalid(reason)) ?? [];
  const expired = coverage?.cursor
    ? !!deadline && (deadline <= Date.now() || elapsed === deadline)
    : coverage?.reasons.some(invalid);
  const more = !!coverage?.cursor && !expired;
  const count =
    coverage &&
    [
      `Проверено файлов — ${coverage.checked}`,
      ...(coverage.skipped ? [`пропущено — ${coverage.skipped}`] : []),
    ].join(" · ");
  if (coverage && !coverage.partial && (!links || (!additional && files))) {
    return (
      <>
        {links}
        <div className="source-summary">{count}</div>
      </>
    );
  }
  const noText = reasons.some(
    (reason) => reason === "Нет текстового слоя." || reason.startsWith("Для поиска по сканам"),
  );
  const title = !coverage
    ? "Просмотренные файлы"
    : !coverage.partial
      ? count
      : coverage.skipped
        ? `Поиск по файлам · пропущено — ${coverage.skipped}`
        : noText
          ? "Поиск по файлам · есть страницы без текста"
          : reasons.length
            ? "Поиск по файлам · есть ограничения"
            : more
              ? "Поиск по файлам · есть ещё результаты"
              : "Поиск по файлам · показана часть результатов";
  return (
    <>
      {!additional && files && links}
      <details className="source-summary">
        <summary className="disclosure">{title}</summary>
        {coverage?.partial && <p>{count}</p>}
        {(additional || !files) && links}
        {reasons.map((reason) => (
          <p key={reason}>
            {reason === "Нет текстового слоя."
              ? "Для поиска по сканам нужно распознавание текста."
              : reason}
          </p>
        ))}
        {more && (
          <p>
            {continuation?.reading
              ? `В файле «${continuation.reading}» остались непрочитанные данные.`
              : "Есть ещё результаты поиска."}
          </p>
        )}
        {expired && (
          <p>Остались дополнительные результаты. Чтобы посмотреть их, повторите поиск.</p>
        )}
        {draft && coverage && (expired || more) && (
          <button
            className="btn btn--small"
            type="button"
            onClick={() =>
              draft(
                expired || (deadline && deadline <= Date.now())
                  ? "Повтори поиск по тем же файлам с начала."
                  : `Продолжи ${continuation?.reading ? "чтение файла" : "поиск по тем же файлам"}. Используй search_documents только с cursor ${JSON.stringify(coverage.cursor)}.`,
              )
            }
          >
            {expired
              ? "Повторить поиск"
              : continuation?.reading
                ? "Продолжить чтение"
                : "Продолжить поиск"}
          </button>
        )}
      </details>
    </>
  );
}
