import type { SourceLocator } from "@luna/protocol";

/** Адрес не входит в ключ вкладки. Каждый переход, даже повторный, получает новую цель. */
export interface SourceTarget {
  sourceId: string;
  revision: string;
  locator?: SourceLocator;
  raw: boolean;
}

export function address(loc: SourceLocator): string {
  switch (loc.kind) {
    case "page":
      return `с. ${loc.page}`;
    case "paragraph":
      return `абзац ${loc.paragraph}`;
    case "table":
      return `таблица ${loc.table} · строка ${loc.row}`;
    case "cell":
      return `${loc.sheet} · ${loc.cell}${loc.endCell ? `–${loc.endCell}` : ""}`;
    case "record":
      if (loc.endColumn) return `запись ${loc.row} · столбцы ${loc.column}–${loc.endColumn}`;
      return `запись ${loc.row} · столбец ${loc.column}`;
    case "slide":
      return `слайд ${loc.slide}`;
    case "lines":
      return loc.start === loc.end ? `строка ${loc.start}` : `строки ${loc.start}–${loc.end}`;
    case "image":
      return loc.page ? `с. ${loc.page}` : "изображение";
  }
}

export function revealHit(container: HTMLElement | null) {
  const hit = container?.querySelector<HTMLElement>("[data-source-hit]");
  hit?.scrollIntoView?.({ block: "center", inline: "center" });
  return !!hit;
}
