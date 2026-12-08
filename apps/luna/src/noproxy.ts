/**
 * Локальные адреса — мимо прокси. `fetch` Bun отправляет через `HTTP_PROXY` даже запросы на
 * `127.0.0.1` и `localhost`: прокси увидел бы bearer-токен локального сервера Luna, а также
 * промпты и ключи локальной модели (Ollama на `http://localhost:11434`). Python (`httpx`,
 * `http.client`) так не делал.
 */

import { isLocalUrl } from "./config/url.ts";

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

/**
 * Хост локального/частного адреса (`isLocalUrl`: 10.*, 192.168.*, `*.local`...) — в `NO_PROXY`
 * и `no_proxy` (без повторов): модель на соседней машине не должна идти через прокси. Нелокальные
 * хосты не добавляются никогда. Одна функция для старта сервера, `PATCH /settings` и проверки
 * `POST /providers/check` — чтобы проверка и настоящие ходы вели себя одинаково. `env` —
 * окружение сервера: в работе это `process.env` (его читает `fetch`), в тестах — своё, чтобы
 * хосты не утекали между файлами тестов.
 */
export function bypassProxyFor(url: string, env: Env): void {
  if (!isLocalUrl(url)) return;
  const host = new URL(url).hostname;
  const entries: string[] = [];
  for (const name of ["NO_PROXY", "no_proxy"]) {
    for (const part of (env[name] ?? "").split(",")) {
      const h = part.trim();
      if (h && !entries.includes(h)) entries.push(h);
    }
  }
  if (!entries.includes(host)) entries.push(host);
  const value = entries.join(",");
  env.NO_PROXY = value;
  env.no_proxy = value;
}
