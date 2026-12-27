// Системные уведомления главного процесса: свой поток `GET /stream` и переходы статусов
// задач. Правило R1: рантайм-импорта `electron` нет — показ уведомления подставляет index.ts.
import { win32 } from "node:path";
import type { LunaClient, SessionStatusRow, StreamEvent } from "@luna/client";
import { taskErrorText } from "../shared/server-errors.ts";
import { WORKING_STATUSES } from "./lifecycle.ts";

/** Методы клиента, нужные уведомителю; тесты подставляют объект без HTTP. */
export type NotifierClient = Pick<LunaClient, "stream" | "listProjects">;

export type NoticeKind = "waiting" | "done" | "error";

/** Уведомление о задаче: заголовок готов к показу, `sessionId`/`workdir` — для «Открыть». */
export interface TaskNotice {
  kind: NoticeKind;
  title: string;
  body: string;
  sessionId: string;
  workdir: string;
}

/** Ждёт `ms` мс; `signal` прерывает ожидание. */
export type Delay = (ms: number, signal: AbortSignal) => Promise<void>;

export interface NotifierDeps {
  show(notice: TaskNotice): void;
  /** Окно приложения видно и в фокусе. */
  focused(): boolean;
  /** Пауза перед переподключением; тесты подставляют мгновенную. */
  delay?: Delay;
}

/** Паузы перед переподключением, мс (как у `ProjectsStore`); после последней — она же. */
export const RECONNECT_DELAYS_MS: readonly number[] = Object.freeze([1000, 2000, 5000]);

const PREFIX: Readonly<Record<NoticeKind, string>> = Object.freeze({
  waiting: "Нужно решение",
  done: "Готово",
  error: "Ошибка",
});

const isNoticeKind = (status: string): status is NoticeKind => status in PREFIX;

/** Имя папки из пути (POSIX и Windows). */
function baseName(workdir: string): string {
  const parts = workdir.split(/[\\/]+/).filter((p) => p !== "");
  return parts.at(-1) ?? workdir;
}

/**
 * Уведомление для строки статуса: «Нужно решение · <проект>: <задача>», «Готово · …»,
 * «Ошибка · …»; для прочих статусов — `null`. Имя проекта — из `names` (по папке), иначе
 * имя папки; пустое имя задачи — «Новая задача», как в списке задач окна.
 */
export function noticeFor(
  row: SessionStatusRow,
  names: ReadonlyMap<string, string>,
): TaskNotice | null {
  if (row.silent || !isNoticeKind(row.status)) return null;
  const project = names.get(row.workdir) ?? baseName(row.workdir);
  if (row.reminder && row.status === "done" && row.scheduledTitle) {
    return {
      kind: row.status,
      title: `Напоминание · ${project}`,
      body: row.scheduledTitle,
      sessionId: row.id,
      workdir: row.workdir,
    };
  }
  const task = row.scheduledTitle?.trim() || row.title.trim() || "Новая задача";
  return {
    kind: row.status,
    title: `${PREFIX[row.status]} · ${project}: ${task}`,
    body: row.status === "error" ? taskErrorText(row.error ?? "") : "",
    sessionId: row.id,
    workdir: row.workdir,
  };
}

/**
 * Деинсталлятор NSIS рядом с `Luna.exe` (electron-builder: `Uninstall ${productName}.exe`).
 * Нет его — приложение запущено из портативного `.zip`.
 */
export const NSIS_UNINSTALLER = "Uninstall Luna.exe";

/**
 * Как показывать уведомления: `toast` — системные (`Notification`), `balloon` — всплывающая
 * подсказка у значка в трее и мигание кнопки окна. В открытом Desktop у ZIP нет ярлыка
 * установщика. Трей поддерживает щелчок и переход к задаче без регистрации ярлыка.
 */
export function noticeChannel(opts: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  exePath: string;
  exists: (path: string) => boolean;
}): "toast" | "balloon" {
  if (opts.platform !== "win32" || !opts.isPackaged) return "toast";
  const uninstaller = win32.join(win32.dirname(opts.exePath), NSIS_UNINSTALLER);
  return opts.exists(uninstaller) ? "toast" : "balloon";
}

/** Текст подсказки трея, когда у уведомления нет своего (пустой Windows не показывает). */
const BALLOON_TEXT: Readonly<Record<NoticeKind, string>> = Object.freeze({
  waiting: "Luna ждёт вашего решения.",
  done: "Задача выполнена.",
  error: "Задача остановилась с ошибкой.",
});

/** Заголовок и текст подсказки трея для уведомления. */
export function balloonFor(notice: TaskNotice): { title: string; content: string } {
  return { title: notice.title, content: notice.body || BALLOON_TEXT[notice.kind] };
}

/**
 * Запомнить `item` в `live`, держа не больше `cap` последних (Set хранит порядок вставки):
 * ссылки на показанные уведомления нужны против сборщика мусора, но не бесконечно.
 */
export function remember<T>(live: Set<T>, item: T, cap: number): void {
  live.add(item);
  for (const old of live) {
    if (live.size <= cap) break;
    live.delete(old);
  }
}

const defaultDelay: Delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

type NoticeState = Pick<SessionStatusRow, "status" | "noticeRunId" | "silent">;

function noticeState({ status, noticeRunId, silent }: SessionStatusRow): NoticeState {
  return { status, noticeRunId, silent };
}

/** За время обрыва в этом же чате мог завершиться другой ход с тем же статусом. */
function changed(previous: NoticeState | undefined, row: SessionStatusRow) {
  if (previous?.status !== row.status) return true;
  if (row.noticeRunId && previous.noticeRunId) return previous.noticeRunId !== row.noticeRunId;
  return previous.silent === true && !row.silent;
}

/**
 * Следит за статусами задач и показывает уведомления на переходах в `waiting`/`done`/`error`.
 * Первый снимок сообщает только о новых результатах расписаний. Повтор того же статуса хода
 * и открытая в сфокусированном окне задача не дают баннер. После обрыва сверяем снимок
 * с последними известными запусками.
 */
export class StreamNotifier {
  private readonly deps: NotifierDeps;
  private readonly delay: Delay;
  private abort: AbortController | null = null;
  /** Последний известный статус задач. */
  private statuses = new Map<string, NoticeState>();
  /** При смене подключения сбрасываются статусы, но сервер может вернуть тот же итог. */
  private readonly handledSchedules = new Set<string>();
  /** Был ли уже снимок: до него сверять не с чем. */
  private synced = false;
  // Сервер может успеть выполнить просроченное задание до подписки на /stream.
  private readonly startedAt = Date.now() / 1000;
  private names = new Map<string, string>();
  private openTask: string | null = null;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
    this.delay = deps.delay ?? defaultDelay;
  }

  /** Открыть поток нового подключения (прежний закрывается); `null` — только закрыть. */
  connect(client: NotifierClient | null): void {
    this.abort?.abort();
    this.abort = null;
    if (client === null) return;
    const controller = new AbortController();
    this.abort = controller;
    void this.run(client, controller.signal);
  }

  /** Закрыть поток и забыть статусы. */
  stop(): void {
    this.connect(null);
    this.statuses.clear();
    this.synced = false;
  }

  /** Какая задача открыта в окне (`null` — никакая). */
  setOpenTask(id: string | null): void {
    this.openTask = id;
  }

  /** Сколько задач работает (идёт, в очереди, ждёт решения). */
  running(): number {
    let n = 0;
    for (const { status } of this.statuses.values()) if (WORKING_STATUSES.has(status)) n += 1;
    return n;
  }

  private async run(client: NotifierClient, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        for await (const event of client.stream(signal)) {
          if (signal.aborted) return;
          if (event.event === "snapshot") attempt = 0;
          this.apply(event, client, signal);
        }
      } catch {
        // связь оборвалась — переподключаемся ниже
      }
      if (signal.aborted) return;
      const pause = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5000;
      attempt += 1;
      await this.delay(pause, signal);
    }
  }

  private apply(event: StreamEvent, client: NotifierClient, signal: AbortSignal): void {
    if (event.event === "snapshot") {
      const previous = this.statuses;
      const wasSynced = this.synced;
      this.statuses = new Map(event.sessions.map((row) => [row.id, noticeState(row)]));
      this.synced = true;
      void this.refreshNames(client, signal);
      for (const row of event.sessions) {
        if (
          wasSynced
            ? changed(previous.get(row.id), row)
            : row.status === "done" &&
              row.scheduledTitle &&
              (row.noticeFinishedAt ?? row.updated) >= this.startedAt
        )
          this.notify(row);
      }
    } else if (event.event === "session_status") {
      const prev = this.statuses.get(event.session.id);
      this.statuses.set(event.session.id, noticeState(event.session));
      if (changed(prev, event.session)) this.notify(event.session);
    } else if (event.event === "session_removed") {
      this.statuses.delete(event.id);
    } else if (event.event === "projects_changed") {
      void this.refreshNames(client, signal);
    }
  }

  private notify(row: SessionStatusRow): void {
    const notice = noticeFor(row, this.names);
    if (notice === null) return;
    if (row.status === "done" && row.scheduledTitle && row.noticeRunId) {
      if (this.handledSchedules.has(row.noticeRunId)) return;
      remember(this.handledSchedules, row.noticeRunId, 1000);
    }
    if (row.id === this.openTask && this.deps.focused()) return;
    try {
      this.deps.show(notice);
    } catch {
      // уведомления недоступны в системе — работа приложения не страдает
    }
  }

  /** Имена проектов для текста; ошибка — остаются прежние (или имена папок). */
  private async refreshNames(client: NotifierClient, signal: AbortSignal): Promise<void> {
    try {
      const projects = await client.listProjects();
      if (signal.aborted) return;
      this.names = new Map(projects.map((p) => [p.workdir, p.name]));
    } catch {
      // не критично
    }
  }
}
