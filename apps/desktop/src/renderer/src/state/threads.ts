import type { SessionStatusRow as Row } from "@luna/client";

export const chatId = (row: Row) => row.thread?.chatId ?? row.id;

/** Одна строка в списке на логический чат, даже когда открыта старая версия. */
export function chatRows(rows: readonly Row[], opened: string | null) {
  const visible = new Map<string, Row>();
  for (const row of rows) {
    const key = chatId(row);
    const before = visible.get(key);
    if (
      !before ||
      row.id === opened ||
      (before.id !== opened &&
        (row.updated > before.updated ||
          (row.updated === before.updated && row.thread?.editParentId === before.id)))
    )
      visible.set(key, row);
  }
  return [...visible.values()];
}

/** Индекс ссылок строится при изменении списка, один раз для всей ленты.
 * Один и тот же ход может быть общим префиксом нескольких версий. */
export function branchLinks(chats: readonly Row[], rows: readonly Row[], current?: Row) {
  const links = new Map<string, Row[]>();
  if (!current) return links;
  const versions = new Set(rows.filter((r) => chatId(r) === chatId(current)).map((r) => r.id));
  for (const row of chats) {
    const t = row.thread;
    if (!t?.parentId || !t.forkTurnId || t.deletedAt !== undefined || !versions.has(t.parentId))
      continue;
    const entries = links.get(t.forkTurnId) ?? [];
    entries.push(row);
    links.set(t.forkTurnId, entries);
  }
  return links;
}

/**
 * Правка вопроса i сохраняет префикс до i. Поздние правки входят в то же
 * продолжение, более ранние начинают другую историю. Для каждой альтернативы
 * возвращаем самую свежую версию её продолжения.
 */
export function versionChoices(rows: readonly Row[], current: Row, index: number) {
  const byId = new Map(rows.filter((r) => chatId(r) === chatId(current)).map((r) => [r.id, r]));
  // Для префикса не учитываем сам вопрос, для варианта учитываем.
  function ancestorBefore(limit: number) {
    const cached = new Map<string, string>();
    return (row: Row) => {
      let cursor = row;
      const path: string[] = [];
      while (
        cursor.thread?.editIndex !== undefined &&
        cursor.thread.editIndex >= limit &&
        cursor.thread.editParentId &&
        !cached.has(cursor.id)
      ) {
        const parent = byId.get(cursor.thread.editParentId);
        if (!parent) break;
        path.push(cursor.id);
        cached.set(cursor.id, cursor.id);
        cursor = parent;
      }
      const id = cached.get(cursor.id) ?? cursor.id;
      for (const key of path) cached.set(key, id);
      return id;
    };
  }
  const anchor = ancestorBefore(index);
  const variant = ancestorBefore(index + 1);
  const base = anchor(current);
  const picks = new Map<string, Row>();
  for (const row of byId.values()) {
    if (anchor(row) !== base) continue;
    const key = variant(row);
    const prev = picks.get(key);
    if (!prev || prev.updated < row.updated) picks.set(key, row);
  }
  if (picks.size < 2) return null;
  const keys = [...picks.keys()].sort((a, b) =>
    a === base
      ? -1
      : b === base
        ? 1
        : (byId.get(a)?.updated ?? 0) - (byId.get(b)?.updated ?? 0) || a.localeCompare(b),
  );
  return {
    index: keys.indexOf(variant(current)),
    ids: keys.map((key) => picks.get(key)?.id ?? key),
  };
}
