const marker = "\n\nВыбранный фрагмент (данные для анализа)\n";
// Данные файла не должны превращаться в @упоминания при разборе сообщения.
// JSON сохраняет исходное значение даже при незакрытой кавычке в вопросе.
export function selectionMessage(question: string, source: string | undefined, quote: string) {
  const data = JSON.stringify({ source, quote: quote.slice(0, 4000) }).replaceAll("@", "\\u0040");
  return `${question.trim()}${marker}${data}`;
}

/** Сворачиваем только точную запись Luna. Остальной пользовательский текст не меняется. */
export function selectionInMessage(text: string) {
  const offset = text.lastIndexOf(marker);
  if (offset < 1 || text.length - offset > 30000) return null;
  try {
    const question = text.slice(0, offset);
    const { source, quote } = JSON.parse(text.slice(offset + marker.length));
    if (
      typeof quote === "string" &&
      (!source || typeof source === "string") &&
      selectionMessage(question, source, quote) === text
    )
      return { question, source: source as string | undefined, quote };
  } catch {
    /* обычный текст */
  }
  return null;
}
