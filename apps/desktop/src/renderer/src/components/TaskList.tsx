/** @jsxImportSource react */
// Задачи выбранного проекта: «Новая задача», фильтр, строки со статусом и временем.
// В узком окне колонка уже, но названия задач остаются.
import type { SessionStatusRow } from "@luna/client";
import { useLayoutEffect, useRef } from "react";
import { SERVER_INTERRUPTED, taskErrorText } from "../../../shared/server-errors.ts";
import { modelErrorText } from "../lib/model-error.ts";
import { displayTitle, usePendingTitles } from "../state/pending-titles.ts";
import { formatWhen, STATUS_TEXT, type TaskFilter } from "../state/projects.ts";
import { Icon } from "./Icon.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { TaskActions } from "./TaskActions.tsx";
import { plural } from "./ToolSummary.tsx";

import "../styles/isolated-task.css";

interface TaskListProps {
  title: string;
  tasks: readonly SessionStatusRow[];
  filter: TaskFilter;
  onFilter: (filter: TaskFilter) => void;
  selectedTask: string | null;
  onChangeTask: ((id: string, title: string | null) => Promise<void>) | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  onNewIsolated?: (() => void) | undefined;
  /** Новая задача создаётся: кнопка ждёт ответа сервера. */
  creating?: boolean;
  /** Папка проекта пропала: новая задача недоступна. */
  missing: boolean;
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

/** Измеряем обе ширины при смене названия, шрифта и размера панели. */
function TaskName({ id, name }: { id: string; name: string }) {
  const viewport = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const box = viewport.current;
    const label = box?.firstElementChild;
    if (!box || !label || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const distance = label.clientWidth - box.clientWidth;
      if (distance > 0) {
        box.style.setProperty("--travel", `${distance}px`);
        box.style.setProperty("--pan-time", `${Math.max(0.6, distance / 48)}s`);
      }
      box.toggleAttribute("data-overflow", distance > 0);
    });
    observer.observe(box);
    observer.observe(label);
    return () => observer.disconnect();
  }, []);

  return (
    <span id={`task-name-${id}`} className="task__name" title={name} ref={viewport}>
      <span className="task__label">{name}</span>
    </span>
  );
}

export function TaskList({
  title,
  tasks,
  filter,
  onFilter,
  selectedTask,
  onChangeTask,
  onOpen,
  onNew,
  onNewIsolated,
  creating = false,
  missing,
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
      <div className="tasks__head">
        <h2 className="tasks__project" title={title}>
          {title}
        </h2>
        {missing && <p className="tasks__missing">Папка не найдена</p>}
      </div>
      <button
        type="button"
        className="btn btn--primary tasks__new"
        onClick={onNew}
        disabled={missing || creating}
        aria-busy={creating || undefined}
        title={missing ? "Папка проекта не найдена" : undefined}
      >
        <Icon name="plus" size={16} />
        <span>Новая задача</span>
      </button>
      {onNewIsolated && (
        <button
          type="button"
          className="btn tasks__new tasks__isolated"
          disabled={missing || creating}
          onClick={onNewIsolated}
          aria-haspopup="dialog"
        >
          Изолированная задача
        </button>
      )}
      <fieldset className="chips">
        <legend className="visually-hidden">Показать</legend>
        {chip("all", "Все", 0)}
        {chip("active", "В работе", active)}
        {chip("waiting", "Ждут тебя", waiting)}
      </fieldset>
      {notice !== null && (
        <p className="tasks__notice" role="status">
          {notice}
        </p>
      )}
      {error !== null && (
        <p className="tasks__error" role="alert">
          {error}
        </p>
      )}
      {cut > 0 && (
        <p className="tasks__notice tasks__notice--cut" role="status">
          {interruptedText(cut)}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="tasks__empty">
          {tasks.length === 0 ? "Здесь пока нет задач" : "Нет задач с этим статусом"}
        </p>
      ) : (
        <ul className="task-list" aria-label="Задачи">
          {shown.map((task) => {
            const name = displayTitle(task);
            const status = statusText(task);
            return (
              <li key={task.id} className="task-row">
                <button
                  type="button"
                  className={`task task--${task.status}`}
                  data-task={task.id}
                  data-isolated={task.projectRoot !== undefined || undefined}
                  aria-current={task.id === selectedTask ? "true" : undefined}
                  onClick={() => onOpen(task.id)}
                >
                  <StatusDot status={task.status} />
                  <span className="task__body">
                    <span className="task__top">
                      <TaskName id={task.id} name={name} />
                      {task.access === "full" && (
                        <span
                          className="full-dot"
                          role="img"
                          aria-label="Полный доступ"
                          title="Полный доступ"
                        />
                      )}
                    </span>
                    <span className="task__meta">
                      {task.projectRoot !== undefined && (
                        <span className="task__isolation" title={task.workdir}>
                          Изолирована
                        </span>
                      )}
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
                </button>
                <TaskActions id={task.id} name={name} onChange={onChangeTask} />
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
