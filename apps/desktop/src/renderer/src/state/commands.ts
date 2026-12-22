// Поле ввода: список slash-команд (кэш по папке), состояние задачи для бейджей и строки
// статуса (`GET /sessions/{id}/state`), строки команды `/access` и разбор `/` и `@`.
import type { CommandInfo, LeadProfile, LunaClient } from "@luna/client";
import { FALLBACK_COMMANDS } from "@luna/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { onSettingsChanged } from "./settings.ts";

/** Уровни доступа по возрастанию (как на сервере: `ask < edits < auto < full`). */
export const ACCESS_ORDER = ["ask", "edits", "auto", "full"] as const;
export type AccessLevel = (typeof ACCESS_ORDER)[number];

/** Где запомнить «Полный доступ»: эта задача, эта папка или по умолчанию. */
export type AccessScope = "task" | "project" | "always";

const SCOPE_FLAG: Readonly<Record<AccessScope, string>> = Object.freeze({
  task: "",
  project: " --project",
  always: " --always",
});

/** Названия областей в интерфейсе. */
export const SCOPE_LABELS: Readonly<Record<AccessScope, string>> = Object.freeze({
  task: "эта задача",
  project: "этот проект",
  always: "всегда",
});

/** Область из строки `/access …`: `--project`, `--always` или эта задача. */
export function scopeOf(line: string): AccessScope {
  const words = line.split(/\s+/u);
  if (words.includes("--always")) return "always";
  if (words.includes("--project")) return "project";
  return "task";
}

/** Строка команды смены уровня; `full` — уже подтверждённый в диалоге. */
export function accessCommand(level: AccessLevel, scope: AccessScope = "task"): string {
  if (level !== "full") return `/access ${level}`;
  return `/access full${SCOPE_FLAG[scope]} --confirmed`;
}

export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === "string" && (ACCESS_ORDER as readonly string[]).includes(value);
}

/** Переход с `from` на `to` повышает уровень. Неизвестный текущий — считаем повышением. */
export function raisesAccess(from: string | null, to: AccessLevel): boolean {
  if (!isAccessLevel(from)) return true;
  return ACCESS_ORDER.indexOf(to) > ACCESS_ORDER.indexOf(from);
}

// ---------- Список команд ----------

/** Кэш `GET /commands` на клиента и папку: список нужен на каждое «/». */
const commandLists = new WeakMap<LunaClient, Map<string, Promise<CommandInfo[]>>>();

/** Команды папки; неудача не запоминается — следующий «/» спросит снова. */
export function loadCommands(client: LunaClient, workdir: string): Promise<CommandInfo[]> {
  let byDir = commandLists.get(client);
  if (byDir === undefined) {
    byDir = new Map();
    commandLists.set(client, byDir);
  }
  const known = byDir.get(workdir);
  if (known !== undefined) return known;
  const dirs = byDir;
  const made = client.commands(workdir).catch((err: unknown) => {
    dirs.delete(workdir);
    throw err;
  });
  dirs.set(workdir, made);
  return made;
}

/** Команды папки для автодополнения; пока сервер не ответил — встроенный список. */
export function useCommands(client: LunaClient | null, workdir: string): readonly CommandInfo[] {
  const [list, setList] = useState<{ key: string; commands: readonly CommandInfo[] } | null>(null);
  useEffect(() => {
    if (client === null) return;
    let alive = true;
    loadCommands(client, workdir).then(
      (commands) => {
        if (alive) setList({ key: workdir, commands });
      },
      () => {
        // без списка сервера остаётся встроенный
      },
    );
    return () => {
      alive = false;
    };
  }, [client, workdir]);
  return list?.key === workdir ? list.commands : FALLBACK_COMMANDS;
}

/** Команды, которые выполняет сам терминальный клиент: в окне их нет. */
export const isWindowCommand = (command: CommandInfo): boolean => command.kind !== "ui";

/** Имя команды строки: всё до первого пробела. */
export function commandName(line: string): string {
  return line.split(/\s/u, 1)[0] ?? line;
}

/**
 * Можно ли отправить строку во время хода — правило TUI (`allowedWhileBusy` в
 * `apps/luna/src/tui/input.tsx`): команды клиента, read-команды и `/access <уровень>`
 * (понижение сервер принимает посреди хода, повышение отклонит сам).
 */
export function allowedWhileBusy(line: string, commands: readonly CommandInfo[]): boolean {
  const name = commandName(line);
  if (name === "/help" || name === "/clear" || name === "/exit" || name === "/quit") return true;
  if (name === "/access" && line.slice(name.length).trim() !== "") return true;
  return commands.some((c) => c.name === name && c.kind === "read");
}

/** Подсказки для строки «/…»: только первое слово, без команд терминала. */
export function matchCommands(text: string, commands: readonly CommandInfo[]): CommandInfo[] {
  if (!text.startsWith("/") || /\s/.test(text)) return [];
  return commands.filter((c) => isWindowCommand(c) && c.name.startsWith(text)).slice(0, 10);
}

/** Упоминание файла перед кареткой: `@` в начале строки или после пробела. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]*)$/u.exec(before);
  if (match === null) return null;
  const query = match[2] ?? "";
  return { start: caret - query.length - 1, query };
}

// ---------- Состояние задачи ----------

/** Сведения строки статуса и бейджей (`GET /sessions/{id}/state`). */
export interface TaskState {
  leadProfile?: LeadProfile;
  model: string;
  provider: string;
  /** Уровень доступа сессии; пусто — сервер не сказал. */
  access: string;
  offline: boolean;
  /** Строка расхода, например «12k in · 3k out · $0.04»; пусто — расхода нет. */
  usage: string;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function parseTaskState(data: Awaited<ReturnType<LunaClient["state"]>>): TaskState {
  return {
    ...(data.lead_profile === undefined ? {} : { leadProfile: data.lead_profile }),
    model: str(data.model),
    provider: str(data.provider),
    access: str(data.access),
    offline: data.offline === true,
    usage: str(data.usage_summary),
  };
}

/** Подписчики «состояние задачи изменилось» (уровень доступа, модель) — правая панель. */
const listeners = new Set<(sessionId: string) => void>();

/** Сообщить, что состояние задачи изменилось (после команды). */
export function taskStateChanged(sessionId: string): void {
  for (const listener of listeners) listener(sessionId);
}

/** Счётчик изменений состояния задачи (команда или настройки): повод перечитать `/state`. */
export function useTaskStateVersion(sessionId: string | null): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (sessionId === null) return;
    const listener = (changed: string) => {
      if (changed === sessionId) setVersion((v) => v + 1);
    };
    listeners.add(listener);
    // смена настроек (офлайн, модель, уровень по умолчанию) меняет `/state` всех задач
    const offSettings = onSettingsChanged(() => setVersion((v) => v + 1));
    return () => {
      listeners.delete(listener);
      offSettings();
    };
  }, [sessionId]);
  return version;
}

export interface TaskStateApi {
  /** `null` — ещё не получено (или задача только для чтения). */
  state: TaskState | null;
  /** Состояние текущей сессии прочитано, в том числе для чата без привязки. */
  profileReady: boolean;
  /** Перечитать и сообщить остальным (правой панели). */
  reload(): void;
}

/**
 * Состояние задачи. Перечитывается при смене задачи, клиента, `refresh` (статус, конец хода)
 * и после `reload`. Без связи остаются последние сведения.
 */
export function useTaskState(
  client: LunaClient | null,
  sessionId: string,
  workdir: string,
  readOnly: boolean,
  refresh: unknown,
): TaskStateApi {
  const key = useMemo(
    () => ({ client, sessionId, workdir, readOnly }),
    [client, sessionId, workdir, readOnly],
  );
  const [loaded, setLoaded] = useState<{ key: typeof key; state: TaskState } | null>(null);
  const version = useTaskStateVersion(sessionId);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `refresh` и `version` — поводы перечитать
  useEffect(() => {
    if (key.client === null || key.readOnly) return;
    let alive = true;
    key.client.state(key.sessionId, key.workdir).then(
      (data) => {
        if (alive) setLoaded({ key, state: parseTaskState(data) });
      },
      () => {
        // сведения не обновились — остаются прежние
      },
    );
    return () => {
      alive = false;
    };
  }, [key, refresh, version]);

  const reload = useCallback(() => taskStateChanged(sessionId), [sessionId]);
  const state = loaded?.key === key ? loaded.state : null;
  return { state, profileReady: state !== null, reload };
}
