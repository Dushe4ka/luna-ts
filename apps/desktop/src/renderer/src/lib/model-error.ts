// Ошибка хода «сервер модели недоступен». Ядро пишет сетевую ошибку провайдера так:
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
