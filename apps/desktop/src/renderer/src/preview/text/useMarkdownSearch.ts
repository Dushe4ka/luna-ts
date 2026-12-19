import { type RefObject, useLayoutEffect, useState } from "react";

const limit = 1000;

// Ищем в отображаемом тексте. Подсветка не меняет DOM React и текст цитаты.
function matches(root: HTMLElement, search: string) {
  const ranges: Range[] = [];
  const pattern = new RegExp(RegExp.escape(search), "giu");
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest("button")) continue;
    for (const match of (node.nodeValue ?? "").matchAll(pattern)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
      if (ranges.length === limit) return ranges;
    }
  }
  return ranges;
}

export function useMarkdownSearch(
  body: RefObject<HTMLDivElement | null>,
  text: string | undefined,
  search: string,
) {
  const [hits, setHits] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  useLayoutEffect(() => {
    const root = body.current;
    if (!root || !text || !search) return;
    const ranges = matches(root, search);
    setHits(ranges);
    setIndex(0);
    return () => setHits([]);
  }, [body, text, search]);
  useLayoutEffect(() => {
    const current = hits[index];
    const root = body.current;
    if (!current || !root || typeof Highlight === "undefined") return;
    const highlight = new Highlight(current);
    CSS.highlights.set("luna-markdown-match", highlight);
    const box = current.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    if (box.bottom > bounds.bottom || box.top < bounds.top) {
      root.scrollTop += box.top - bounds.top - bounds.height / 3;
    }
    const scroll = current.startContainer.parentElement?.closest("pre, table");
    if (scroll) {
      const rect = scroll.getBoundingClientRect();
      if (box.left < rect.left || box.right > rect.right)
        scroll.scrollLeft += box.left - rect.left - 12;
    }
    return () => {
      if (CSS.highlights.get("luna-markdown-match") === highlight)
        CSS.highlights.delete("luna-markdown-match");
    };
  }, [body, hits, index]);
  return {
    label: !search
      ? "Markdown"
      : hits.length
        ? `${index + 1} из ${hits.length}${hits.length === limit ? "+" : ""}`
        : "Нет совпадений",
    multiple: hits.length > 1,
    move: (step: number) => {
      if (hits.length) setIndex((i) => (i + hits.length + step) % hits.length);
    },
  };
}
