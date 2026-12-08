// Проекты и задачи «Мастерской»: поток статусов ProjectsStore, выбор проекта и задачи.
import type { LunaClient, ProjectRow, SessionStatusRow } from "@luna/client";
import { ProjectsStore, type ProjectsView, readable, type Scheduler } from "@luna/react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

/** Ключ «Личного» в полосе проектов: его папку сервер называет только после первой беседы. */
export const PERSONAL_KEY = "personal";

/** Статусы, при которых задача ещё работает с файлами проекта. */
const BUSY: ReadonlySet<string> = new Set(["running", "queued", "waiting"]);

export type TaskStatus = SessionStatusRow["status"];

/** Метка статуса для строки задачи; у `idle` её нет. */
export const STATUS_TEXT: Readonly<Record<TaskStatus, string>> = Object.freeze({
  running: "идёт",
  queued: "в очереди к модели",
  waiting: "нужно решение",
  done: "готово",
  error: "ошибка",
  idle: "",
});

/** Пункт полосы проектов. */
export interface RailItem {
  key: string;
  name: string;
  kind: "personal" | "project";
  /** Папка; у «Личного» до первой беседы — `null`. */
  workdir: string | null;
  exists: boolean;
  waiting: number;
  running: boolean;
}

/** Открытая задача: папка нужна ленте и правой панели. */
export interface OpenTask {
  id: string;
  workdir: string;
}

export type TaskFilter = "all" | "active" | "waiting";

export interface ProjectsApi extends ProjectsView {
  rail: readonly RailItem[];
  /** Ключ выбранного пункта полосы (`PERSONAL_KEY` или папка). */
  selected: string | null;
  selectedItem: RailItem | null;
  /** Задачи выбранного проекта, новые первыми. */
  tasks: readonly SessionStatusRow[];
  selectedTask: string | null;
  openedTask: OpenTask | null;
  /** В выбранном проекте идёт задача: вторая правит те же файлы. */
  busy: boolean;
  /** Ошибка последнего действия (добавить проект, новая задача) — по-русски. */
  actionError: string | null;
  select(key: string): void;
  openTask(id: string): void;
  newTask(): Promise<void>;
  addProject(workdir: string): Promise<void>;
  /** Задача только для чтения истории: её папки больше нет. */
  isReadOnly(workdir: string): boolean;
}

/** Две буквы имени: первые буквы двух слов или две первые буквы слова. */
export function initials(name: string): string {
  const words = name.split(/[\s\-_.]+/u).filter(Boolean);
  const [first = "", second] = words;
  const letters = second
    ? [...first].slice(0, 1).concat([...second].slice(0, 1))
    : [...first].slice(0, 2);
  return letters.join("").toLocaleUpperCase("ru-RU");
}

const DAY_MS = 86_400_000;

/** Время строки задачи: сегодня — «09:05», вчера — «вчера», раньше — «2 дек.». */
export function formatWhen(updatedSec: number, nowMs: number = Date.now()): string {
  const when = new Date(updatedSec * 1000);
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const start = today.getTime();
  if (when.getTime() >= start) {
    return when.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }
  if (when.getTime() >= start - DAY_MS) return "вчера";
  return when.toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
}

function countOf(rows: readonly SessionStatusRow[]): { waiting: number; running: boolean } {
  return {
    waiting: rows.filter((r) => r.status === "waiting").length,
    running: rows.some((r) => r.status === "running"),
  };
}

function railItem(row: ProjectRow): RailItem {
  return {
    key: row.kind === "personal" ? PERSONAL_KEY : row.workdir,
    name: row.name,
    kind: row.kind,
    workdir: row.workdir,
    exists: row.exists,
    waiting: row.counts.waiting,
    running: row.counts.running > 0,
  };
}

export interface UseProjectsOptions {
  /** Планировщик уведомлений хранилища; тесты подставляют синхронный. */
  scheduler?: Scheduler | undefined;
}

/**
 * Проекты, их задачи и выбор в «Мастерской». Хранилище живёт, пока жив клиент: новое
 * подключение — новое хранилище и новый поток.
 */
export function useProjects(client: LunaClient, options: UseProjectsOptions = {}): ProjectsApi {
  const { scheduler } = options;
  const store = useMemo(
    () => new ProjectsStore(scheduler === undefined ? { client } : { client, scheduler }),
    [client, scheduler],
  );
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const [chosen, setChosen] = useState<string | null>(null);
  const [opened, setOpened] = useState<OpenTask | null>(null);
  const [personalDir, setPersonalDir] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rail = useMemo<RailItem[]>(() => {
    const personalRow = view.projects.find((p) => p.kind === "personal");
    let personal: RailItem;
    if (personalRow !== undefined) {
      personal = railItem(personalRow);
    } else {
      // «Личного» ещё нет в /projects: папку знаем только после своей первой беседы
      const rows = personalDir === null ? [] : (view.sessions[personalDir] ?? []);
      personal = {
        key: PERSONAL_KEY,
        name: "Личное",
        kind: "personal",
        workdir: personalDir,
        exists: true,
        ...countOf(rows),
      };
    }
    return [personal, ...view.projects.filter((p) => p.kind === "project").map(railItem)];
  }, [view.projects, view.sessions, personalDir]);

  // выбранный пункт пропал (проект убрали) — берём первый проект
  const selectedItem =
    rail.find((item) => item.key === chosen) ??
    rail.find((item) => item.kind === "project") ??
    null;
  const selected = selectedItem?.key ?? null;
  const tasks = useMemo(
    () => (selectedItem?.workdir ? (view.sessions[selectedItem.workdir] ?? []) : []),
    [selectedItem?.workdir, view.sessions],
  );
  const busy = tasks.some((t) => BUSY.has(t.status));

  const isReadOnly = useCallback(
    (workdir: string) => rail.some((item) => item.workdir === workdir && !item.exists),
    [rail],
  );

  const select = useCallback((key: string) => {
    setChosen(key);
    setOpened(null);
    setActionError(null);
  }, []);

  const openTask = useCallback(
    (id: string) => {
      const row = tasks.find((t) => t.id === id);
      if (row === undefined) return;
      setOpened({ id, workdir: row.workdir });
      // итог просмотрен: done/error → idle; в пропавшей папке сервер не ответит
      if ((row.status === "done" || row.status === "error") && !isReadOnly(row.workdir)) {
        client.markSeen(id).catch(() => {
          // не критично: строка останется с меткой до следующего открытия
        });
      }
    },
    [tasks, client, isReadOnly],
  );

  const newTask = useCallback(async () => {
    if (selectedItem === null || !selectedItem.exists) return;
    setActionError(null);
    try {
      if (selectedItem.kind === "personal") {
        // папку материалов создаёт сервер при первой записи — приложение её не трогает
        const made = await client.createPersonalSession();
        setPersonalDir(made.workdir);
        setOpened({ id: made.id, workdir: made.workdir });
      } else if (selectedItem.workdir !== null) {
        const id = await client.createSession(selectedItem.workdir);
        setOpened({ id, workdir: selectedItem.workdir });
      }
    } catch (err) {
      setActionError(readable(err instanceof Error ? err : String(err)));
    }
  }, [client, selectedItem]);

  const addProject = useCallback(
    async (workdir: string) => {
      setActionError(null);
      try {
        const row = await client.addProject(workdir);
        setChosen(row.workdir);
        setOpened(null);
      } catch (err) {
        setActionError(readable(err instanceof Error ? err : String(err)));
      }
    },
    [client],
  );

  return {
    ...view,
    rail,
    selected,
    selectedItem,
    tasks,
    selectedTask: opened?.id ?? null,
    openedTask: opened,
    busy,
    actionError,
    select,
    openTask,
    newTask,
    addProject,
    isReadOnly,
  };
}
