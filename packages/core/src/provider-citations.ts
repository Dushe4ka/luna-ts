import type { AnswerSources } from "@luna/protocol";

// Указатели провайдера не содержат URL и не соответствуют номерам результатов Luna.
const marker = /\uE200cite(?:\uE202turn\d{1,10}[a-z]{1,24}\d{1,10}){1,40}\uE201/gu;
const prefix = "\uE200cite\uE202";

/** Старые записи очищаем при чтении, сохраняя позиции привязок [S1] в UTF-16. */
export function cleanProviderCitations(text: string, sources?: AnswerSources): string {
  if (!text.includes("\uE200")) return text;
  const citations = sources?.citations;
  if (!citations?.length) return text.replace(marker, "");
  let removed = 0;
  return text.replace(marker, (token: string, offset: number) => {
    for (const citation of citations) {
      if (citation.start >= offset - removed + token.length) {
        citation.start -= token.length;
        citation.end -= token.length;
      }
    }
    removed += token.length;
    return "";
  });
}

/** Удерживаем только возможное начало цитаты, даже если модель выдаёт её по символу. */
export class ProviderTextFilter {
  private pending = "";

  push(delta: string): string {
    if (!this.pending && !delta.includes("\uE200")) return delta;
    const text = this.pending + delta;
    this.pending = "";
    const start = text.lastIndexOf("\uE200");
    if (start >= 0 && text.length - start <= 2048) {
      const tail = text.slice(start);
      if (
        prefix.startsWith(tail) ||
        (tail.startsWith(prefix) && /^[a-z0-9\uE202]*$/u.test(tail.slice(prefix.length)))
      ) {
        this.pending = tail;
        return cleanProviderCitations(text.slice(0, start));
      }
    }
    return cleanProviderCitations(text);
  }

  finish(): string {
    const tail = this.pending;
    this.pending = "";
    return tail.startsWith(`${prefix}turn`) ? "" : tail;
  }
}
