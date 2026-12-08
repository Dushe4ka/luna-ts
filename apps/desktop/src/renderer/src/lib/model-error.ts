// Ошибки хода от модели. «Сервер модели недоступен»:
// `network problem talking to <провайдер>: …` (`readableError` в @luna/core, kind `network`);
// `<провайдер>` — имя из настроек, у своего сервера — его название.

const NETWORK = /^network problem talking to ([^\s:]+):/;

/** Имя провайдера из сетевой ошибки хода; другая ошибка — `null`. */
export function unreachableProvider(text: string): string | null {
  return NETWORK.exec(text.trim())?.[1] ?? null;
}

/** Ошибка хода — это недоступный свой сервер модели (из `customProviders`). */
export function isCustomServerDown(text: string, customProviders: ReadonlySet<string>): boolean {
  const name = unreachableProvider(text);
  return name !== null && customProviders.has(name);
}

const AUTH = /^(\S+) rejected the API key \(/;
const CONTEXT = /^the conversation no longer fits the model's context window/;
const RATE = /^(\S+) is rate limiting requests/;
/** Прочие ошибки провайдера: `<провайдер>: HTTP <код>: <текст сервера>`. */
const HTTP = /^[\w.-]+: HTTP \d{3}: ([\s\S]+)$/;

/**
 * Ошибка модели для человека: без имени провайдера и HTTP-кода, известные случаи — по-русски.
 * `null` — упрощать нечего, текст показывается как есть. Полный текст остаётся у вызывающего
 * (подсказка, «Подробнее»).
 */
export function modelErrorText(text: string): string | null {
  const t = text.trim();
  const network = unreachableProvider(t);
  if (network !== null) return `Нет связи с сервером модели «${network}».`;
  const auth = AUTH.exec(t);
  if (auth !== null) {
    return `«${auth[1]}» не принял API-ключ. Проверьте ключ в Настройки → Модель и сервер.`;
  }
  if (CONTEXT.test(t)) {
    return "Разговор больше не помещается в окно контекста модели. Начните новую задачу или сократите запрос.";
  }
  const rate = RATE.exec(t);
  if (rate !== null) return `«${rate[1]}» ограничивает частоту запросов. Подождите и повторите.`;
  const http = HTTP.exec(t)?.[1]?.trim() ?? "";
  if (http === "") return null;
  return http.charAt(0).toUpperCase() + http.slice(1);
}
