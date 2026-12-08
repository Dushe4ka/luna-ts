// Папка «Личного» одна для любого сервера. Десктоп передаёт серверу `LUNA_PERSONAL_DIR`
// («Документы» ОС), но сервер, запущенный TUI или `luna run`, этой переменной не видит и взял
// бы другую папку. Поэтому после первого подключения папка записывается в конфиг
// (`PATCH /settings`), если она там ещё не задана. Правило R1: без `electron`.
import type { ServerConnection } from "../shared/bridge.ts";

/** Сколько ждать ответа сервера, мс. */
const TIMEOUT_MS = 3000;

/**
 * Правка настроек, закрепляющая папку «Личного» в конфиге, или `null`, если не нужна:
 * папка уже из конфига (`config`) или сервер старее и источник не сообщает.
 */
export function personalDirPatch(
  settings: unknown,
  desired: string,
): { personal_dir: string } | null {
  if (typeof settings !== "object" || settings === null) return null;
  const source = (settings as { personal_dir_source?: unknown }).personal_dir_source;
  if (source !== "env" && source !== "default") return null;
  return { personal_dir: desired };
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Закрепить папку «Личного» в конфиге сервера. `true` — дело сделано (записано или не
 * требовалось), `false` — сервер не ответил как надо: попробовать при следующем подключении.
 */
export async function pinPersonalDir(
  conn: ServerConnection,
  desired: string,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<boolean> {
  const headers = { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" };
  try {
    const got = await fetchFn(`${conn.url}/settings`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!got.ok) return false;
    const patch = personalDirPatch(await got.json(), desired);
    if (patch === null) return true;
    const put = await fetchFn(`${conn.url}/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return put.ok;
  } catch {
    return false;
  }
}
