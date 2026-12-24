export const DOCUMENT_BATCH = 64;

export interface ProjectDocument {
  /** Путь относительно разрешённой папки, для объединения повторных ссылок. */
  path: string;
  size: number;
}

export type DocumentAction = "open" | "reveal";

/** Для ссылок из истории передаём ожидаемый SHA-256 по существующему каналу D6.
 * Это не имя файла и не аргумент внешнего запуска. */
export function sourcePreviewPath(path: string, revision: string): string {
  return `source:${revision}:${path}`;
}

export function sourcePreview(input: string) {
  const match = /^source:([a-f0-9]{64}):(.+)$/u.exec(input);
  if (!match?.[1] || !match[2]) return null;
  const path = match[2].replaceAll("\\", "/");
  if (path.startsWith("/") || path.includes(":")) return null;
  return { path, revision: match[1] };
}

export const SOURCE_TEXT =
  /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|kts|swift|c|cpp|cc|cxx|h|hpp|cs|fs|php|rb|lua|r|scala|dart|vue|svelte|css|scss|less|sql|mdx|xml|jsonl?|ndjson|ya?ml|toml|ini|conf|sh|bash|zsh|ps1)$/i;

/** Фильтр до обращения к диску. Границы папки и тип файла проверяет main. */
export function documentPath(path: string, preview: boolean | "source" = false): string | null {
  const value = path.replaceAll("\\", "/");
  if (
    value.length > 4096 ||
    value.startsWith("//") ||
    /[\p{Cc}\p{Cf}<>?"|*]/u.test(value) ||
    (!(preview === "source" && SOURCE_TEXT.test(value)) &&
      !(preview && /\.(?:html?|log|png|jpe?g)$/i.test(value)) &&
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
