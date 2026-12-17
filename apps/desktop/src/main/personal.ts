// Закрепляем действующий путь сервера, в том числе запущенного TUI или CLI.
// Подмена его при подключении оставила бы прежние чаты в отдельном проекте.
import { join } from "node:path";
import type { ServerConnection } from "../shared/bridge.ts";

/** Системные «Документы» — только подсказка для поиска старых чатов.
 * В профиле без такой папки Electron может выбросить исключение до создания окна. */
export function personalEnv(env: NodeJS.ProcessEnv, documents: () => string): NodeJS.ProcessEnv {
  const result = { ...env };
  if (env.LUNA_PERSONAL_DIR?.trim() || env.LUNA_LEGACY_PERSONAL_DIR?.trim()) return result;
  try {
    const dir = documents();
    if (dir) result.LUNA_LEGACY_PERSONAL_DIR = join(dir, "Luna");
  } catch {
    // Сервер сам проверит прежний путь относительно домашней папки.
  }
  return result;
}

/** Сколько ждать ответа сервера, мс. */
const TIMEOUT_MS = 3000;

/**
 * Правка настроек, закрепляющая папку «Личного» в конфиге, или `null`, если не нужна:
 * папка уже из конфига (`config`) или сервер старее и источник не сообщает.
 */
export function personalDirPatch(settings: unknown): { personal_dir: string } | null {
  if (typeof settings !== "object" || settings === null) return null;
  if (!("personal_dir_source" in settings) || !("personal_dir" in settings)) return null;
  const { personal_dir_source: source, personal_dir: dir } = settings;
  if (source !== "env" && source !== "default") return null;
  return typeof dir === "string" && dir.trim() ? { personal_dir: dir } : null;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Закрепить папку «Личного» в конфиге сервера. `true` — дело сделано (записано или не
 * требовалось), `false` — сервер не ответил как надо: попробовать при следующем подключении.
 */
export async function pinPersonalDir(
  conn: ServerConnection,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<boolean> {
  const headers = { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" };
  try {
    const got = await fetchFn(`${conn.url}/settings`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!got.ok) return false;
    const patch = personalDirPatch(await got.json());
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
