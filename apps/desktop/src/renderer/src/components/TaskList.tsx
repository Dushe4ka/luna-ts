/** @jsxImportSource react */
// Задачи выбранного проекта: «Новая задача», фильтр, строки со статусом и временем.
// В узком окне — столбец значков: статус и название остаются в подписи кнопки.
import type { SessionStatusRow } from "@luna/client";
import { SERVER_INTERRUPTED, taskErrorText } from "../../../shared/server-errors.ts";
import { modelErrorText } from "../lib/model-error.ts";
import { displayTitle, usePendingTitles } from "../state/pending-titles.ts";
import { formatWhen, STATUS_TEXT, type TaskFilter } from "../state/projects.ts";
import { Icon } from "./Icon.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { plural } from "./ToolSummary.tsx";

interface TaskListProps {
  title: string;
  tasks: readonly SessionStatusRow[];
  filter: TaskFilter;
  onFilter: (filter: TaskFilter) => void;
  selectedTask: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  /** Папка проекта пропала: новая задача недоступна. */
  missing: boolean;
  compact: boolean;
  error: string | null;
  /** Тихая строка о потоке статусов (не обновляется и т. п.). */
  notice: string | null;
}

const ACTIVE = new Set(["running", "queued"]);

function matches(filter: TaskFilter, task: SessionStatusRow): boolean {
  if (filter === "active") return ACTIVE.has(task.status);
  if (filter === "waiting") return task.status === "waiting";
  return true;
}

/** Задача оборвалась перезапуском сервера: о таких — одна строка над списком. */
const interrupted = (task: SessionStatusRow): boolean =>
  task.status === "error" && task.error === SERVER_INTERRUPTED;

/** Текст ошибки задачи для строки: без имени провайдера и HTTP-кода. */
function errorText(error: string): string {
  return modelErrorText(error) ?? taskErrorText(error);
}

/** Статус словами; у ошибки — её текст. */
function statusText(task: SessionStatusRow): string {
  if (interrupted(task)) return "прервана перезапуском";
  if (task.status === "error" && task.error) return `ошибка: ${errorText(task.error)}`;
  return STATUS_TEXT[task.status];
}

/** «N задач прервано перезапуском Luna». */
export function interruptedText(count: number): string {
  const verb = plural(count, ["прервана", "прерваны", "прервано"]);
  return `${count} ${plural(count, ["задача", "задачи", "задач"])} ${verb} перезапуском Luna`;
}

export function TaskList({
  title,
  tasks,
  filter,
  onFilter,
  selectedTask,
  onOpen,
  onNew,
  missing,
  compact,
  error,
  notice,
}: TaskListProps) {
  // безымянная задача (ждёт очереди) берёт название из отправленного текста
  usePendingTitles();
  const active = tasks.filter((t) => ACTIVE.has(t.status)).length;
  const waiting = tasks.filter((t) => t.status === "waiting").length;
  const cut = tasks.filter(interrupted).length;
  const shown = tasks.filter((t) => matches(filter, t));
  const now = Date.now();
  const chip = (value: TaskFilter, label: string, count: number) => (
    <button
      type="button"
      className="chip"
      aria-pressed={filter === value}
      onClick={() => onFilter(value)}
    >
      {count > 0 ? `${label} ${count}` : label}
    </button>
  );

  return (
    <aside className="tasks" aria-label="Задачи проекта">
      {!compact && (
        <div className="tasks__head">
          <h2 className="tasks__project" title={title}>
            {title}
          </h2>
          {missing && <p className="tasks__missing">Папка не найдена</p>}
        </div>
      )}
      <button
        type="button"
        className="btn btn--primary tasks__new"
        onClick={onNew}
        disabled={missing}
        aria-label={compact ? "Новая задача" : undefined}
        title={missing ? "Папка проекта не найдена" : "Новая задача"}
      >
        <Icon name="plus" size={16} />
        {!compact && <span>Новая задача</span>}
      </button>
      {compact && missing && (
        <p className="tasks__missing tasks__missing--compact">Папка не найдена</p>
      )}
      {!compact && (
        <fieldset className="chips">
          <legend className="visually-hidden">Показать</legend>
          {chip("all", "Все", 0)}
          {chip("active", "Идут", active)}
          {chip("waiting", "Ждут", waiting)}
        </fieldset>
      )}
      {notice !== null && (
        <p className="tasks__notice" role="status" title={compact ? notice : undefined}>
          {compact ? <Icon name="alert" size={16} /> : notice}
          {compact && <span className="visually-hidden">{notice}</span>}
        </p>
      )}
      {error !== null && (
        <p className="tasks__error" role="alert">
          {compact ? <Icon name="alert" size={16} /> : error}
          {compact && <span className="visually-hidden">{error}</span>}
        </p>
      )}
      {cut > 0 && (
        <p className="tasks__notice tasks__notice--cut" role="status">
          {interruptedText(cut)}
        </p>
      )}
      {shown.length === 0 ? (
        !compact && (
          <p className="tasks__empty">
            {tasks.length === 0 ? "Здесь пока нет задач" : "Нет задач с этим статусом"}
          </p>
        )
      ) : (
        <ul className="task-list" aria-label="Задачи">
          {shown.map((task) => {
            const name = displayTitle(task);
            const status = statusText(task);
            const full = task.access === "full" ? ", полный доступ" : "";
            const label = `${status ? `${name} — ${status}` : name}${full}`;
            return (
              <li key={task.id}>
                <button
                  type="button"
                  className={`task task--${task.status}`}
                  data-task={task.id}
                  aria-current={task.id === selectedTask ? "true" : undefined}
                  aria-label={compact ? label : undefined}
                  title={compact ? label : undefined}
                  onClick={() => onOpen(task.id)}
                >
                  <StatusDot status={task.status} />
                  {!compact && (
                    <span className="task__body">
                      <span className="task__top">
                        <span className="task__name">{name}</span>
                        {task.access === "full" && (
                          <span className="full-dot" role="img" aria-label="Полный доступ" />
                        )}
                      </span>
                      <span className="task__meta">
                        {status && (
                          <span className={`task__status task__status--${task.status}`}>
                            {interrupted(task)
                              ? "прервана"
                              : task.status === "error"
                                ? STATUS_TEXT.error
                                : status}
                          </span>
                        )}
                        <span className="task__time">{formatWhen(task.updated, now)}</span>
                      </span>
                      {task.status === "error" && task.error && !interrupted(task) && (
                        <span className="task__error" title={task.error}>
                          {errorText(task.error)}
                        </span>
                      )}
                    </span>
                  )}
                  {compact && task.access === "full" && (
                    <span className="full-dot full-dot--corner" aria-hidden="true" />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
