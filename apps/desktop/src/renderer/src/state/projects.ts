// Проекты и задачи «Мастерской»: поток статусов ProjectsStore, выбор проекта и задачи.
import { type LunaClient, type ProjectRow, ServerError, type SessionStatusRow } from "@luna/client";
import type { ProfileChoice } from "@luna/protocol";
import { ProjectsStore, type ProjectsView, readable, type Scheduler } from "@luna/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { taskStateChanged } from "./commands.ts";
import { settingsChanged } from "./settings.ts";
import { chatId, chatRows } from "./threads.ts";

/** Ключ «Личного» в полосе проектов: его папку сервер называет только после первой беседы. */
export const PERSONAL_KEY = "personal";

/**
 * Статусы, при которых задача ещё работает (ход идёт, ждёт модель или решение): с ними
 * сверяются список задач, лента и поле ввода.
 */
export const WORKING_STATUSES: ReadonlySet<string> = new Set(["running", "queued", "waiting"]);
const BUSY = WORKING_STATUSES;

export type TaskStatus = SessionStatusRow["status"];

/** Метка статуса для строки задачи; у `idle` её нет. */
export const STATUS_TEXT: Readonly<Record<TaskStatus, string>> = Object.freeze({
  running: "в работе",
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
  jump?: { turnId: string } | { index: number };
  id: string;
  workdir: string;
  projectRoot?: string;
}

/** Живёт в окне, переживает смену ленты. До ответа сервера у черновика ещё нет id. */
export interface TextDraft {
  text: string;
  /** Сводка для явной отправки без команд и подстановок упоминаний. */
  literalSummary?: boolean;
  focus?: boolean;
  selection?: [number, number];
}

export type TaskFilter = "all" | "active" | "waiting";

export interface ProjectsApi extends ProjectsView {
  rail: readonly RailItem[];
  /** Ключ выбранного пункта полосы (`PERSONAL_KEY` или папка). */
  selected: string | null;
  selectedItem: RailItem | null;
  /** Задачи выбранного проекта, новые первыми. */
  tasks: readonly SessionStatusRow[];
  versions: readonly SessionStatusRow[];
  openVersion(task: OpenTask): void;
  trashBranch(id: string, restore: boolean): Promise<void>;
  selectedTask: string | null;
  openedTask: OpenTask | null;
  /** В выбранном проекте идёт задача: вторая правит те же файлы. */
  busy: boolean;
  /** Ошибка последнего действия (добавить проект, новая задача) — по-русски. */
  actionError: string | null;
  /** Быстрый ввод в обычной задаче до получения её id. */
  creating: boolean;
  textDraft: TextDraft | undefined;
  /** Папки добавляются (выбор или перетаскивание). */
  adding: boolean;
  select(key: string): void;
  changeTask(id: string, title: string | null): Promise<void>;
  openTask(id: string): void;
  newTask(): Promise<void>;
  newIsolatedTask(): Promise<void>;
  startProfileChat(choice: ProfileChoice, summary?: string): Promise<void>;
  /** Открыть уже созданную задачу «Личного» (после мастера первого запуска). */
  openPersonal(task: OpenTask): void;
  addProject(workdir: string): Promise<void>;
  /** Несколько папок (перетаскивание): ошибки всех неудачных — в `actionError`. */
  addProjects(workdirs: readonly string[]): Promise<void>;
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

/** Снимок до первого подключения. */
const EMPTY_VIEW: ProjectsView = Object.freeze({
  projects: Object.freeze([]),
  sessions: Object.freeze({}),
  connected: false,
  error: null,
});

const noSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_VIEW;

const errorText = (err: unknown): string => readable(err instanceof Error ? err : String(err));

/**
 * Проекты, их задачи и выбор в «Мастерской». Новый клиент — новое хранилище и новый поток;
 * пока клиента нет (связь потеряна), виден последний снимок, а выбор, открытая задача и
 * прочее состояние интерфейса сохраняются.
 */
export function useProjects(
  client: LunaClient | null,
  options: UseProjectsOptions = {},
): ProjectsApi {
  const { scheduler } = options;
  const last = useRef<ProjectsStore | null>(null);
  const store = useMemo(() => {
    // без клиента остаётся прежнее (уже остановленное) хранилище с его последним снимком
    if (client === null) return last.current;
    // `settings_changed` сервера (в том числе от TUI) — всем перечитать настройки и правила
    const onSettingsChanged = () => settingsChanged();
    const onPlannerChanged = (finished?: string) =>
      window.dispatchEvent(new CustomEvent("luna-planner-change", { detail: finished }));
    return new ProjectsStore(
      scheduler === undefined
        ? { client, onSettingsChanged, onPlannerChanged }
        : { client, scheduler, onSettingsChanged, onPlannerChanged },
    );
  }, [client, scheduler]);
  last.current = store;
  useEffect(() => {
    if (store === null || client === null) return;
    store.start();
    return () => store.stop();
  }, [store, client]);
  const view = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store?.getSnapshot ?? emptySnapshot,
    store?.getSnapshot ?? emptySnapshot,
  );

  const [chosen, setChosen] = useState<string | null>(null);
  const [opened, setOpened] = useState<OpenTask | null>(null);
  const [personalDir, setPersonalDir] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const drafts = useRef(new Map<string, TextDraft>());
  const retries = useRef(new Map<string, TextDraft>());
  // Один объект на запрос: даже при возврате в тот же проект старый ответ не меняет выбор.
  const creating = useRef<{ project: string; source?: typeof profileSource } | null>(null);
  const [creatingTask, setCreatingTask] = useState<TextDraft | null>(null);

  const leaveCreation = useCallback(() => {
    creating.current = null;
    setCreatingTask(null);
  }, []);
  const open = useCallback(
    (task: OpenTask) => {
      leaveCreation();
      if (!drafts.current.has(task.id)) drafts.current.set(task.id, { text: "" });
      setOpened(task);
    },
    [leaveCreation],
  );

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
  // HTTP может ответить раньше потока статусов. Снимаем локальную правку,
  // когда сервер прислал новое название или убрал строку.
  const [changes, setChanges] = useState(
    new Map<string, { before: string; title: string | null }>(),
  );
  useEffect(() => {
    if (!changes.size || !view.connected) return;
    const rows = new Map(
      Object.values(view.sessions)
        .flat()
        .map((row) => [row.id, row.title]),
    );
    const next = new Map(changes);
    for (const [id, change] of changes) {
      if (!rows.has(id) || (change.title !== null && rows.get(id) !== change.before))
        next.delete(id);
    }
    if (next.size !== changes.size) setChanges(next);
  }, [changes, view.sessions, view.connected]);
  const versions = useMemo(() => {
    const rows = selectedItem?.workdir ? (view.sessions[selectedItem.workdir] ?? []) : [];
    return rows.flatMap((row) => {
      const change = changes.get(row.id);
      if (!change) return [row];
      return change.title === null ? [] : [{ ...row, title: change.title }];
    });
  }, [selectedItem?.workdir, view.sessions, changes]);

  const tasks = useMemo(() => chatRows(versions, opened?.id ?? null), [versions, opened?.id]);
  const trashBranch = async (id: string, restore: boolean) => {
    if (!client) throw new Error("unavailable");
    const row = versions.find((t) => t.id === id);
    if (!row?.thread?.parentId) throw new Error("unavailable");
    await client.trashBranch(id, restore);
    if (restore) return;
    const parent = versions.find((t) => t.id === row.thread?.parentId);
    const fallback =
      parent && parent.thread?.deletedAt === undefined
        ? parent
        : tasks.find((t) => t.id === row.thread?.rootId || chatId(t) === row.thread?.rootId);
    setOpened((current) => {
      const active = versions.find((t) => t.id === current?.id);
      if (!active || chatId(active) !== chatId(row)) return current;
      return fallback
        ? {
            id: fallback.id,
            workdir: fallback.workdir,
            ...(fallback.projectRoot && { projectRoot: fallback.projectRoot }),
          }
        : null;
    });
  };
  const changeTask = async (id: string, title: string | null) => {
    const row = tasks.find((t) => t.id === id);
    if (!client || !row) throw new Error("unavailable");
    if (title === null) {
      await client.deleteSession(id);
      drafts.current.delete(id);
      setOpened((current) => (current?.id === id ? null : current));
    } else {
      await client.renameSession(id, title);
    }
    setChanges((prev) =>
      new Map(prev).set(id, { before: prev.get(id)?.before ?? row.title, title }),
    );
  };
  const busy = versions.some((t) => t.projectRoot === undefined && BUSY.has(t.status));

  const isReadOnly = useCallback(
    (workdir: string) => rail.some((item) => item.workdir === workdir && !item.exists),
    [rail],
  );

  // проект открытой задачи убрали из списка — закрываем и задачу (по живому снимку)
  const openedGone =
    opened !== null &&
    view.connected &&
    !rail.some((item) => item.workdir === (opened.projectRoot ?? opened.workdir));
  useEffect(() => {
    if (openedGone) setOpened(null);
  }, [openedGone]);

  // итог открытой задачи просмотрен: done/error → idle — и при открытии, и когда задача
  // закончилась, пока открыта; в пропавшей папке сервер не ответит
  const openedId = opened?.id ?? null;
  const openedWorkdir = opened?.projectRoot ?? opened?.workdir ?? null;
  const openedRow =
    openedWorkdir === null
      ? undefined
      : view.sessions[openedWorkdir]?.find((t) => t.id === openedId);
  const openedStatus = openedRow?.status;
  const openedAccess = openedRow?.access;
  // При смене доступа из Telegram статус чата может остаться прежним.
  const lastAccess = useRef({ id: openedId, access: openedAccess });
  useEffect(() => {
    const previous = lastAccess.current;
    lastAccess.current = { id: openedId, access: openedAccess };
    if (openedId && previous.id === openedId && openedAccess !== previous.access)
      taskStateChanged(openedId);
  }, [openedId, openedAccess]);
  const openedReadOnly = openedWorkdir !== null && isReadOnly(openedWorkdir);
  useEffect(() => {
    if (client === null || openedId === null || openedReadOnly) return;
    if (openedStatus !== "done" && openedStatus !== "error") return;
    client.markSeen(openedId).catch(() => {
      // не критично: строка останется с меткой до следующего открытия
    });
  }, [client, openedId, openedStatus, openedReadOnly]);

  const select = useCallback(
    (key: string) => {
      leaveCreation();
      setChosen(key);
      setOpened(null);
      setActionError(null);
    },
    [leaveCreation],
  );

  const openTask = useCallback(
    (id: string) => {
      const row = versions.find((t) => t.id === id && t.thread?.deletedAt === undefined);
      if (row !== undefined)
        open(
          row.projectRoot === undefined
            ? { id, workdir: row.workdir }
            : { id, workdir: row.workdir, projectRoot: row.projectRoot },
        );
    },
    [versions, open],
  );

  // Выбор профиля относится к конкретному чату. Обновления статусов его не меняют.
  const profileSource = useMemo(
    () => ({ client, selected, opened, exists: selectedItem?.exists }),
    [client, selected, opened, selectedItem?.exists],
  );
  const activeSource = useRef<typeof profileSource | null>(null);
  useLayoutEffect(() => {
    activeSource.current = profileSource;
    const request = creating.current;
    if (
      request &&
      (!profileSource.exists ||
        request.project !== profileSource.selected ||
        (request.source && request.source !== profileSource))
    ) {
      leaveCreation();
    }
    return () => {
      activeSource.current = null;
    };
  }, [profileSource, leaveCreation]);

  const createTask = useCallback(
    async (isolated: boolean, profile?: ProfileChoice, summary?: string) => {
      if (profile && activeSource.current !== profileSource) throw new Error("unavailable");
      if (!client || !selectedItem?.exists || (isolated && selectedItem.kind !== "project")) {
        if (profile) throw new Error("unavailable");
        return;
      }
      if (creating.current) {
        if (profile) throw new Error("profile_busy");
        return;
      }
      // Повтор обычной задачи не должен ни читать, ни сохранять сводку для другого получателя.
      const key = profile ? null : JSON.stringify([selectedItem.key, isolated]);
      const draft: TextDraft =
        key !== null
          ? (retries.current.get(key) ?? { text: "" })
          : summary
            ? { text: summary, literalSummary: true }
            : { text: "" };
      if (key !== null) retries.current.delete(key);
      draft.focus = true;
      const options = profile ? { profile } : undefined;
      const request = { project: selectedItem.key, ...(profile && { source: profileSource }) };
      creating.current = request;
      // Для профиля оставляем диалог сводки в прежнем чате до успешного ответа.
      if (key !== null) setCreatingTask(draft);
      setActionError(null);
      try {
        let made: OpenTask;
        if (selectedItem.kind === "personal") {
          made = await client.createPersonalSession(options);
        } else {
          const { workdir } = selectedItem;
          if (workdir === null) throw new Error("unavailable");
          made = isolated
            ? await client.createIsolatedSession(workdir, options)
            : { id: await client.createSession(workdir, options), workdir };
        }
        // Даже после ухода текст принадлежит созданной задаче, но выбор уже другой.
        // Событие потока могло прийти раньше HTTP, а пользователь уже открыть чат и начать ввод.
        if (!drafts.current.has(made.id)) drafts.current.set(made.id, draft);
        if (creating.current !== request) {
          draft.focus = false;
          return;
        }
        if (selectedItem.kind === "personal") setPersonalDir(made.workdir);
        setOpened(made);
      } catch (err) {
        if (key === null) throw err;
        if (draft.text) retries.current.set(key, draft);
        if (creating.current !== request) return;
        const code = err instanceof ServerError ? err.code : undefined;
        if (isolated && code === "not_git") {
          setActionError(
            "Для изолированной задачи нужен репозиторий Git хотя бы с одним коммитом.",
          );
        } else if (isolated && (code === "worktree_failed" || code === "git_failed")) {
          setActionError("Git не смог создать рабочую копию. Проверьте доступ к папке проекта.");
        } else setActionError(errorText(err));
      } finally {
        if (creating.current === request) leaveCreation();
      }
    },
    [client, selectedItem, leaveCreation, profileSource],
  );

  const newTask = useCallback(() => createTask(false), [createTask]);
  const newIsolatedTask = useCallback(() => createTask(true), [createTask]);

  const startProfileChat = useCallback(
    async (choice: ProfileChoice, summary?: string): Promise<void> => {
      if (summary && summary.length > 8000) throw new Error("Сводка длиннее 8 000 символов.");
      const root = opened?.projectRoot;
      if (root !== undefined && root !== selectedItem?.workdir) throw new Error("unavailable");
      await createTask(root !== undefined, choice, summary);
    },
    [createTask, opened?.projectRoot, selectedItem?.workdir],
  );

  const openPersonal = useCallback(
    (task: OpenTask) => {
      setChosen(PERSONAL_KEY);
      setPersonalDir(task.workdir);
      open(task);
      setActionError(null);
    },
    [open],
  );

  const addProjects = useCallback(
    async (workdirs: readonly string[]) => {
      if (client === null || workdirs.length === 0) return;
      setActionError(null);
      setAdding(true);
      // ошибки копятся по всем папкам: удача следующей не стирает неудачу прежней
      const errors: string[] = [];
      let added: string | null = null;
      for (const workdir of workdirs) {
        try {
          added = (await client.addProject(workdir)).workdir;
        } catch (err) {
          const name = workdirs.length > 1 ? `${workdir}: ` : "";
          errors.push(`${name}${errorText(err)}`);
        }
      }
      if (added !== null) {
        select(added);
      }
      setAdding(false);
      setActionError(errors.length === 0 ? null : errors.join("\n"));
    },
    [client, select],
  );

  const addProject = useCallback((workdir: string) => addProjects([workdir]), [addProjects]);

  return {
    ...view,
    rail,
    selected,
    selectedItem,
    tasks,
    versions,
    openVersion: open,
    trashBranch,
    selectedTask: opened?.id ?? null,
    openedTask: opened,
    busy,
    actionError,
    creating: creatingTask !== null,
    textDraft: creatingTask ?? (opened ? drafts.current.get(opened.id) : undefined),
    adding,
    select,
    openTask,
    changeTask,
    newTask,
    newIsolatedTask,
    startProfileChat,
    openPersonal,
    addProject,
    addProjects,
    isReadOnly,
  };
}
