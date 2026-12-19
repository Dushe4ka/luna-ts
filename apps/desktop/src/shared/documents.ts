export const DOCUMENT_BATCH = 64;

export interface ProjectDocument {
  /** Путь относительно разрешённой папки, для объединения повторных ссылок. */
  path: string;
  size: number;
}

export type DocumentAction = "open" | "reveal";

/** Фильтр до обращения к диску. Границы папки и тип файла проверяет main. */
export function documentPath(path: string, preview = false): string | null {
  const value = path.replaceAll("\\", "/");
  if (
    value.length > 4096 ||
    value.startsWith("//") ||
    /[\p{Cc}\p{Cf}<>?"|*]/u.test(value) ||
    (!(preview && /\.(?:html?|log|png|jpe?g)$/i.test(value)) &&
      !/\.(?:pdf|docx|xlsx|pptx|odt|ods|odp|rtf|txt|md|markdown|csv|tsv)$/i.test(value))
  )
    return null;
  const absolute = /^(?:[a-z]:)?\//i.test(value);
  const parts = value.replace(/^[a-z]:\//i, "").split("/");
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (
      (!absolute && part.startsWith(".")) ||
      part.endsWith(".") ||
      part.endsWith(" ") ||
      part.includes(":") ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(part)
    )
      return null;
  }
  return value.replace(/^(?:\.\/)+/, "");
}
