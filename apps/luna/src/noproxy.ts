/**
 * Локальные адреса — мимо прокси. `fetch` Bun отправляет через `HTTP_PROXY` даже запросы на
 * `127.0.0.1` и `localhost`: прокси увидел бы bearer-токен локального сервера Luna, а также
 * промпты и ключи локальной модели (Ollama на `http://localhost:11434`). Python (`httpx`,
 * `http.client`) так не делал.
 */

type Env = Record<string, string | undefined>;

/** Хосты, которые всегда идут напрямую (`[::1]` — так Bun сравнивает IPv6-адрес из URL). */
export const LOCAL_HOSTS: readonly string[] = ["127.0.0.1", "localhost", "::1", "[::1]"];

/**
 * Дописать `LOCAL_HOSTS` в `NO_PROXY` и `no_proxy`: прежние значения обеих переменных
 * сохраняются (объединяются без повторов), обе получают одно и то же. Вызывается при старте
 * процесса CLI и сервера — `fetch` Bun читает переменную на каждом запросе.
 */
export function bypassProxyForLocal(env: Env): void {
  const entries: string[] = [];
  for (const name of ["NO_PROXY", "no_proxy"]) {
    for (const part of (env[name] ?? "").split(",")) {
      const host = part.trim();
      if (host && !entries.includes(host)) entries.push(host);
    }
  }
  for (const host of LOCAL_HOSTS) if (!entries.includes(host)) entries.push(host);
  const value = entries.join(",");
  env.NO_PROXY = value;
  env.no_proxy = value;
}
