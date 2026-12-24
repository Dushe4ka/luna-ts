/** @jsxImportSource react */
import type { SourceLocator } from "@luna/protocol";
import type { PDFPageProxy, RenderTask, TextLayer } from "pdfjs-dist";
import { useLayoutEffect, useRef, useState } from "react";
import { revealHit } from "../source-target.ts";
import type { LoadedPdf } from "./loadPdf.ts";
import type { PdfMemory } from "./PdfPreview.tsx";

interface Props {
  target?: Extract<SourceLocator, { kind: "page" }> | undefined;
  memory: PdfMemory | undefined;
  pdf: LoadedPdf;
  number: number;
  zoom: number;
  onSelect: ((quote: string) => void) | undefined;
}

// Ограничиваем только растр. Размер листа и координаты выделения остаются в CSS-пикселях.
export function rasterScale(width: number, height: number, density: number) {
  return Math.min(density, 8192 / width, 8192 / height, Math.sqrt(12_000_000 / (width * height)));
}

function offset(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// Разметка TextLayer может разбить одну цитату на несколько текстовых узлов.
// Сопоставляем только уникальную последовательность на подтверждённой странице.
export function highlightQuote(layer: HTMLElement, quote: string) {
  const needle = quote.replace(/\s/g, "");
  const text = (layer.textContent ?? "").replace(/\s/g, "");
  const index = text.indexOf(needle);
  if (!needle || index < 0 || text.indexOf(needle, index + 1) >= 0) return false;
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const parts: { node: Text; start: number; end: number }[] = [];
  let offset = 0;
  for (
    let node = walker.nextNode();
    node && offset < index + needle.length;
    node = walker.nextNode()
  ) {
    const value = node.textContent ?? "";
    const length = value.replace(/\s/g, "").length;
    if (offset + length <= index) {
      offset += length;
      continue;
    }
    let start = -1;
    let end = 0;
    for (let i = 0; i < value.length && offset < index + needle.length; i++) {
      if (/\s/.test(value.charAt(i))) continue;
      if (offset++ >= index) {
        if (start === -1) start = i;
        end = i + 1;
      }
    }
    if (start !== -1) parts.push({ node: node as Text, start, end });
  }
  for (const { node, start, end } of parts) {
    const mark = document.createElement("mark");
    mark.dataset.sourceHit = "true";
    mark.textContent = node.data.slice(start, end);
    node.replaceWith(node.data.slice(0, start), mark, node.data.slice(end));
  }
  return revealHit(layer);
}

export function PdfPage({ pdf, number, zoom, memory, onSelect, target }: Props) {
  const scroller = useRef<HTMLElement>(null);
  const restored = useRef(false);
  const measure = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [miss, setMiss] = useState(false);
  const [layerReady, setLayerReady] = useState(false);
  const [width, setWidth] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "failed" | "noText">("loading");

  // До появления листа Chromium ограничивает прокрутку нулём. Не теряем
  // сохранённую позицию, если вкладку закрыли ещё во время загрузки.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!memory || !element) return;
    const save = () => {
      if (!restored.current) return;
      memory.set("pdf.top", element.scrollTop);
      memory.set("pdf.left", element.scrollLeft);
    };
    element.addEventListener("scroll", save);
    return () => {
      element.removeEventListener("scroll", save);
      save();
    };
  }, [memory]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!memory || !element || restored.current || (status !== "ready" && status !== "noText"))
      return;
    element.scrollTop = offset(memory.get("pdf.top"));
    element.scrollLeft = offset(memory.get("pdf.left"));
    restored.current = true;
  }, [memory, status]);

  useLayoutEffect(() => {
    const element = measure.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const sheet = canvas.current;
    const layer = text.current;
    if (!sheet || !layer || !width) return;
    let cancelled = false;
    let page: PDFPageProxy | undefined;
    let paint: RenderTask | undefined;
    let selection: TextLayer | undefined;
    setLayerReady(false);
    setStatus("loading");
    async function draw(target: HTMLCanvasElement, container: HTMLDivElement) {
      const current = await pdf.doc.getPage(number);
      if (cancelled) return;
      page = current;
      const natural = current.getViewport({ scale: 1 });
      const viewport = current.getViewport({ scale: (width / natural.width) * (zoom / 100) });
      const { width: w, height: h } = viewport;
      if (!(w > 0 && h > 0 && Number.isFinite(w * h))) throw new Error("Размер страницы PDF");
      const ratio = rasterScale(w, h, window.devicePixelRatio || 1);
      target.width = Math.ceil(w * ratio);
      target.height = Math.ceil(h * ratio);
      target.style.width = `${w}px`;
      target.style.height = `${h}px`;
      const canvasContext = target.getContext("2d", { alpha: false });
      if (!canvasContext) throw new Error("Нет canvas");
      paint = current.render({
        canvasContext,
        viewport,
        transform: [target.width / w, 0, 0, target.height / h, 0, 0],
      });
      await paint.promise;
      paint = undefined;
      if (cancelled) return;
      setStatus("ready");
      // Слой текста не должен скрывать готовый растр, даже если разбор текста не удался.
      try {
        container.style.setProperty("--scale-factor", String(viewport.scale));
        selection = new pdf.TextLayer({
          container,
          viewport,
          textContentSource: current.streamTextContent(),
        });
        await selection.render();
        if (!cancelled) {
          if (!container.textContent?.trim()) setStatus("noText");
          else setLayerReady(true);
        }
        selection = undefined;
      } catch {
        if (!cancelled) setStatus("noText");
      }
    }
    void draw(sheet, layer).catch(() => {
      if (!cancelled) setStatus("failed");
    });
    return () => {
      cancelled = true;
      selection?.cancel();
      paint?.cancel();
      page?.cleanup();
      layer.replaceChildren();
      sheet.width = sheet.height = 0;
    };
  }, [pdf, number, width, zoom]);

  useLayoutEffect(() => {
    const layer = text.current;
    if (!target || !layerReady || !layer) {
      setMiss(false);
      return;
    }
    const found = target.quote && highlightQuote(layer, target.quote);
    if (!found && scroller.current) scroller.current.scrollTop = 0;
    setMiss(!found);
    return () => {
      for (const mark of layer.querySelectorAll("mark[data-source-hit]"))
        mark.replaceWith(mark.textContent ?? "");
      layer.normalize();
    };
  }, [target, layerReady]);

  function selected() {
    const range = window.getSelection();
    if (
      !onSelect ||
      !range ||
      range.isCollapsed ||
      !text.current?.contains(range.anchorNode) ||
      !text.current.contains(range.focusNode)
    )
      return;
    const quote = range.toString().trim();
    if (quote) onSelect(quote);
  }

  return (
    <section
      ref={scroller}
      className="pdf-scroll"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: фокус нужен для прокрутки с клавиатуры.
      tabIndex={0}
      aria-label={`Страница ${number} из ${pdf.doc.numPages}`}
      aria-busy={status === "loading"}
      onMouseUp={selected}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && text.current) {
          event.preventDefault();
          event.stopPropagation();
          window.getSelection()?.selectAllChildren(text.current);
        }
      }}
      onKeyUp={(event) => {
        if (
          event.key === "Shift" ||
          ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")
        )
          selected();
      }}
    >
      <div ref={measure}>
        {status === "loading" && (
          <div className="pdf-message" role="status">
            Открываю страницу {number}…
          </div>
        )}
        {miss && (
          <div role="status" className="pdf-message">
            Открыта страница {number}. Не удалось точно выделить цитату.
          </div>
        )}
        {status === "failed" && (
          <div className="pdf-message" role="alert">
            Не удалось показать страницу {number}. Проверьте файл.
          </div>
        )}
        {status === "noText" && (
          <div className="pdf-message" role="status">
            Текст на этой странице недоступен для выделения.
          </div>
        )}
        <div className="pdf-sheet" hidden={status === "failed"}>
          <canvas ref={canvas} inert width={0} height={0} />
          <div ref={text} className="pdf-text" />
        </div>
      </div>
    </section>
  );
}
