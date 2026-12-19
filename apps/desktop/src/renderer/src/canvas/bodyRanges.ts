/** Индексы исходной строки. Разделители между блоками никогда не перезаписываем. */
export interface Span {
  start: number;
  end: number;
}

export interface Block extends Span {
  heading: number;
}

const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const codeFence = /^ {0,3}(`{3,}|~{3,})/;

/** Группируем абзацы, сохраняя таблицы и многострочные блоки кода целиком. */
export function blocks(text: string, base = 0): Block[] {
  const result: Block[] = [];
  let current: Block | undefined;
  let closing: RegExp | undefined;
  for (const match of text.matchAll(/[^\r\n]+|\r\n?|\n/g)) {
    const line = match[0];
    const start = base + match.index;
    if (line.startsWith("\n") || line.startsWith("\r")) {
      if (current?.end === start) continue;
      if (!closing) current = undefined;
      continue;
    }
    if (closing && current) {
      current.end = start + line.length;
      if (closing.test(line)) {
        closing = undefined;
        current = undefined;
      }
      continue;
    }
    if (!line.trim()) {
      current = undefined;
      continue;
    }
    const level = heading.exec(line)?.[1]?.length ?? 0;
    const ticks = codeFence.exec(line)?.[1];
    if (current && /^ {0,3}(?:=+|-+)\s*$/.test(line)) {
      current.heading = line.trimStart().startsWith("=") ? 1 : 2;
      current.end = start + line.length;
      current = undefined;
      continue;
    }
    if (!current || level || ticks) {
      current = { start, end: start, heading: level };
      result.push(current);
    }
    current.end = start + line.length;
    if (ticks) closing = new RegExp(`^ {0,3}${ticks[0]}{${ticks.length},}\\s*$`);
    if (level) current = undefined;
  }
  return result;
}

/** В textarea CRLF занимает одну позицию, в протоколе — две. */
export function sourceOffset(text: string, offset: number): number {
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index >= offset) break;
    offset++;
  }
  return offset;
}

export function lineEndings(text: string, original: string): string {
  return original.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text;
}

/**
 * Позиции DOM → Markdown. Идём по текстовым узлам по порядку, чтобы одинаковые
 * слова, включая выделенные жирным, не ссылались на первое вхождение.
 * Не подбираем позицию наугад для синтетического текста (например, подписи картинки).
 */
export function markdownOffset(root: HTMLElement, source: string, node: Node, offset: number) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  // selectNodeContents() и граница между двумя тегами могут дать сам элемент.
  if (node.nodeType === Node.ELEMENT_NODE) {
    const next = node.childNodes[offset];
    let edge = next ?? node.lastChild;
    while (edge && edge.nodeType !== Node.TEXT_NODE) {
      edge = next ? edge.firstChild : edge.lastChild;
    }
    if (!edge) return;
    node = edge;
    offset = next ? 0 : (node.textContent?.length ?? 0);
  }
  let cursor = 0;
  let child = walker.nextNode();
  while (child) {
    const text = child.textContent ?? "";
    if (!child.parentElement?.closest("button")) {
      const raw = lineEndings(text, source);
      const start = source.indexOf(raw, cursor);
      if (start < 0) return;
      if (child === node) return start + sourceOffset(raw, offset);
      cursor = start + raw.length;
      if (child.parentElement?.closest("a") && source.startsWith("](", cursor)) {
        const end = source.indexOf(")", cursor + 2);
        if (end >= 0) cursor = end + 1;
      }
    }
    child = walker.nextNode();
  }
}
