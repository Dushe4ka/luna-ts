/** Хелперы хранилища сессий приложения (порт `PY/luna/core/store.py`). */

import type { AbsPath } from "../platform/paths.ts";
import { isSpace, pyLen, pySlice, strip } from "../policy/pystr.ts";
import type { EventLog, SessionInfo } from "./eventlog.ts";

const TITLE_MAX = 72;
/** Лимит `EventLog.list`, означающий «все сессии» (фильтр идёт после). */
const ALL = 1_000_000_000;

/** Схлопнуть пробелы и обрезать заголовок для списка сессий. */
export function makeTitle(text: string): string {
  // `re.sub(r"\s+", " ")` и `.strip()` Python: пробелы по таблице Python, длина и срез по кодовым точкам
  let collapsed = "";
  let inSpace = false;
  for (const ch of text) {
    if (isSpace(ch)) {
      inSpace = true;
      continue;
    }
    if (inSpace) collapsed += " ";
    inSpace = false;
    collapsed += ch;
  }
  if (inSpace) collapsed += " ";
  const clean = strip(collapsed);
  return pyLen(clean) <= TITLE_MAX ? clean : `${pySlice(clean, 0, TITLE_MAX)}…`;
}

/** Верхнеуровневая сессия или ветка (ветка — отдельный разговор); не дочерний запуск. */
export function isConversation(info: Pick<SessionInfo, "parentId" | "meta">): boolean {
  return info.meta.kind !== "automation" && (info.parentId === null || info.meta.kind === "fork");
}

/**
 * Разговоры каталога `workdir` (все каталоги при `undefined`), новые первыми. Дочерние запуски
 * и сессии без сообщений пользователя пропускаются; фильтр идёт до `limit`.
 */
export function conversations(log: EventLog, workdir?: AbsPath, limit = 100): SessionInfo[] {
  const out: SessionInfo[] = [];
  for (const info of log.list(workdir, ALL)) {
    if (isConversation(info) && log.records(info.id).some((r) => r.type === "user")) {
      out.push(info);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Id запусков субагентов/фоновых задач под `id`: потомки раньше родителей, ветки не входят. */
export function descendants(log: EventLog, id: string): string[] {
  const out: string[] = [];
  for (const child of log.children(id)) {
    if (child.meta.kind === "fork") continue;
    out.push(...descendants(log, child.id), child.id);
  }
  return out;
}
