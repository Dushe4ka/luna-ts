/** @jsxImportSource react */
import type { SourceLocator } from "@luna/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { openedPdfs } from "../ocr-page.ts";
import type { RangeSource } from "../range.ts";
import { type LoadedPdf, loadPdf } from "./loadPdf.ts";
import { PdfPage } from "./PdfPage.tsx";
import "./pdf.css";

export type PdfMemory = Map<string, string | number | boolean>;

interface Props {
  onPdfReady?: (ready: boolean) => void;
  target?: SourceLocator | undefined;
  blob: Blob;
  range?: RangeSource | undefined;
  name: string;
  memory?: PdfMemory;
  onSelect?: (quote: string) => void;
}

type Result = { source: Blob | RangeSource; memory: Props["memory"] } & (
  | { pdf: LoadedPdf }
  | { error: string }
);

export default function PdfPreview({
  blob,
  range,
  name,
  memory,
  onSelect,
  target,
  onPdfReady,
}: Props) {
  const source = range ?? blob;
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    function fail(error: string) {
      if (signal.aborted) return;
      controller.abort();
      setResult({ source, memory, error });
    }
    loadPdf(source, signal, (kind) =>
      fail(
        kind === "read"
          ? "Не удалось прочитать часть PDF. Откройте файл снова."
          : "Не удалось запустить просмотр PDF. Откройте файл снова.",
      ),
    )
      .then((pdf) => {
        if (signal.aborted) return;
        openedPdfs.set(source, pdf);
        signal.addEventListener(
          "abort",
          () => {
            if (openedPdfs.get(source) === pdf) openedPdfs.delete(source);
            onPdfReady?.(false);
          },
          { once: true },
        );
        onPdfReady?.(true);
        setResult({ source, memory, pdf });
      })
      .catch((error) =>
        fail(
          error?.name === "PasswordException"
            ? "PDF защищён паролем. Откройте копию без пароля."
            : "Не удалось открыть PDF. Проверьте, что файл не повреждён.",
        ),
      );
    return () => controller.abort();
  }, [source, memory, onPdfReady]);

  return (
    <section aria-label={name} className="pdf-preview">
      {result?.source !== source || result.memory !== memory ? (
        <div className="pdf-message" role="status">
          Открываю PDF…
        </div>
      ) : "error" in result ? (
        <div className="pdf-message" role="alert">
          {result.error}
        </div>
      ) : (
        <Reader target={target} pdf={result.pdf} memory={memory} onSelect={onSelect} />
      )}
    </section>
  );
}

function Reader({
  target,
  pdf,
  memory,
  onSelect,
}: {
  target: Props["target"];
  pdf: LoadedPdf;
  memory: Props["memory"];
  onSelect: Props["onSelect"];
}) {
  const total = pdf.doc.numPages;
  const requested = target?.kind === "page" || target?.kind === "image" ? target.page : undefined;
  const [previous, setPrevious] = useState(target);
  const [page, setPage] = useState(() => {
    if (requested && requested <= total) return requested;
    const saved = memory?.get("pdf.page");
    return typeof saved === "number" && Number.isInteger(saved)
      ? Math.max(1, Math.min(total, saved))
      : 1;
  });
  if (previous !== target) {
    setPrevious(target);
    if (requested && requested <= total) setPage(requested);
  }
  const [zoom, setZoom] = useState(() => {
    const saved = memory?.get("pdf.zoom");
    return typeof saved === "number" && saved >= 50 && saved <= 300 && saved % 25 === 0
      ? saved
      : 100;
  });
  useLayoutEffect(() => {
    if (!memory) return;
    if (memory.get("pdf.page") !== page) {
      memory.set("pdf.top", 0);
      memory.set("pdf.left", 0);
    }
    memory.set("pdf.page", page);
    memory.set("pdf.zoom", zoom);
  }, [memory, page, zoom]);
  const pageInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (pageInput.current) pageInput.current.value = String(page);
  }, [page]);
  function jump(input: HTMLInputElement) {
    const next = input.valueAsNumber;
    const valid = Number.isInteger(next) && next >= 1 && next <= total;
    input.value = String(valid ? next : page);
    if (valid) setPage(next);
  }
  return (
    <>
      <div className="pdf-tools">
        <div>
          <button
            type="button"
            aria-label="Предыдущая страница"
            title="Предыдущая страница"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            <Icon name="back" size={18} />
          </button>
          <input
            ref={pageInput}
            aria-label="Номер страницы"
            title="Перейти на страницу"
            type="number"
            min={1}
            max={total}
            style={{ width: `${String(total).length + 2}ch` }}
            onBlur={(e) => jump(e.currentTarget)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jump(e.currentTarget);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                e.currentTarget.value = String(page);
              }
            }}
          />
          <span> / {total}</span>
          <button
            type="button"
            className="pdf-next"
            aria-label="Следующая страница"
            title="Следующая страница"
            disabled={page === total}
            onClick={() => setPage(page + 1)}
          >
            <Icon name="back" size={18} />
          </button>
        </div>
        <div>
          <button
            type="button"
            aria-label="Уменьшить"
            title="Уменьшить"
            disabled={zoom <= 50}
            onClick={() => setZoom(zoom - 25)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 12h14" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="pdf-fit"
            title="По ширине"
            aria-label={`Масштаб ${zoom}%. По ширине`}
            onClick={() => setZoom(100)}
          >
            {zoom}%
          </button>
          <button
            type="button"
            aria-label="Увеличить"
            title="Увеличить"
            disabled={zoom >= 300}
            onClick={() => setZoom(zoom + 25)}
          >
            <Icon name="plus" size={18} />
          </button>
        </div>
      </div>
      {requested && requested > total && (
        <div className="pdf-message" role="status">
          Указанной страницы нет в документе.
        </div>
      )}
      <PdfPage
        target={target?.kind === "page" && target.page === page ? target : undefined}
        key={page}
        pdf={pdf}
        memory={memory}
        number={page}
        zoom={zoom}
        onSelect={onSelect}
      />
    </>
  );
}
