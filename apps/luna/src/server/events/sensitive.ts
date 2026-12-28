import { sensitiveText } from "../../channels/attachment.ts";

/** Единая проверка для условий, фрагментов, сводок и карточек Telegram. */
export function sensitiveEventText(text: string) {
  if (sensitiveText(text)) return true;
  // Общая проверка понимает api_key в присваиваниях и в заголовках таблиц.
  const normalized = text
    .replace(/[‐‑]/g, "-")
    .replace(/(?:api[\s_-]+(?:key|ключ)|ключ[\s_-]+api)/giu, "api_key");
  return normalized !== text && sensitiveText(normalized);
}
