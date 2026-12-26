/** @jsxImportSource react */
// Задачи выбранного проекта: «Новая задача», фильтр, строки со статусом и временем.
// В узком окне колонка уже, но названия задач остаются.
import type { SessionStatusRow } from "@luna/client";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { describeTaskError, SERVER_INTERRUPTED } from "../../../shared/server-errors.ts";
import { displayTitle, usePendingTitles } from "../state/pending-titles.ts";
import { formatWhen, STATUS_TEXT, type TaskFilter } from "../state/projects.ts";
import { chatId } from "../state/threads.ts";
import { BranchTrash } from "./BranchTrash.tsx";
import { Icon } from "./Icon.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { TaskActions } from "./TaskActions.tsx";
import { plural } from "./ToolSummary.tsx";
import { isBranch, RETENTION_MS, taskTree } from "./task-tree.ts";

import "../styles/isolated-task.css";
import "../styles/task-branches.css";

interface TaskListProps {
  navigation?: ReactNode;
  plannerOpen?: boolean;
  title: string;
  tasks: readonly SessionStatusRow[];
  filter: TaskFilter;
  onFilter: (filter: TaskFilter) => void;
  selectedTask: string | null;
  onChangeTask: ((id: string, title: string | null) => Promise<void>) | null;
  onTrashBranch?: ((id: string, restore: boolean) => Promise<void>) | undefined;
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

/** Задача оборвалась перезапуском сервера: о таких — одна строка над списком. */
const interrupted = (task: SessionStatusRow): boolean =>
  task.status === "error" && task.error === SERVER_INTERRUPTED;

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

/** Срабатывает и когда строка пришла в потоке уже после выбора чата. */
function revealSelected(button: HTMLButtonElement | null) {
  button?.scrollIntoView?.({ block: "nearest" });
}

export function TaskList({
  navigation,
  plannerOpen,
  title,
  tasks,
  filter,
  onFilter,
  selectedTask,
  onChangeTask,
  onTrashBranch,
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
  const [removed, setRemoved] = useState<string | null>(null);
  const dismiss = useCallback(() => setRemoved(null), []);
  const [restored, setRestored] = useState<{ chat: string; previous: string | null } | null>(null);
  const now = Date.now();
  const { live, deleted, groups, active, waiting } = taskTree(tasks, filter, now);
  const cut = live.filter(interrupted).length;

  // HTTP и обновление списка могут прийти в любом порядке. Открыть можно только живую версию.
  useEffect(() => {
    if (!restored) return;
    const row = tasks.find((task) => chatId(task) === restored.chat);
    if (row && selectedTask === restored.previous) {
      if (row.thread?.deletedAt !== undefined) return;
      if (filter !== "all") onFilter("all");
      onOpen(row.id);
    }
    setRestored(null);
  }, [restored, tasks, selectedTask, filter, onFilter, onOpen]);

  // Срок хранения истекает и в открытом окне без новых событий.
  const [tick, refresh] = useState(0);
  const oldest = deleted.at(-1)?.thread?.deletedAt;
  useEffect(() => {
    if (oldest === undefined) return;
    const remaining = oldest + RETENTION_MS - Date.now();
    const timer = setTimeout(() => refresh(tick + 1), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [oldest, tick]);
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

  function row(task: SessionStatusRow, fold?: ReactNode) {
    const branch = isBranch(task);
    const name = displayTitle(task);
    const status = interrupted(task) ? "прервана" : STATUS_TEXT[task.status];
    const failure =
      task.status === "error" && !interrupted(task) && task.error
        ? describeTaskError(task.error)
        : null;
    return (
      <div className="task-row" data-branch={branch || undefined}>
        <button
          type="button"
          className={`task task--${task.status}`}
          ref={task.id === selectedTask ? revealSelected : undefined}
          data-task={task.id}
          data-isolated={task.projectRoot !== undefined || undefined}
          aria-current={task.id === selectedTask ? "true" : undefined}
          onClick={() => onOpen(task.id)}
        >
          {branch ? (
            <>
              <svg
                className="branch-icon"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden="true"
              >
                <circle cx="6" cy="5" r="2.5" />
                <circle cx="18" cy="5" r="2.5" />
                <circle cx="6" cy="19" r="2.5" />
                <path d="M6 8v8M18 8c0 7-12 2-12 8" />
              </svg>
              <span className="visually-hidden">Ветка</span>
            </>
          ) : (
            <StatusDot status={task.status} />
          )}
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
                <span className={`task__status task__status--${task.status}`}>{status}</span>
              )}
              <span className="task__time">{formatWhen(task.updated, now)}</span>
            </span>
            {failure && (
              <span className="task__error" title={failure.details ?? failure.message}>
                {failure.message}
              </span>
            )}
          </span>
        </button>
        {fold}
        <TaskActions
          id={task.id}
          name={name}
          branch={branch}
          onChange={onChangeTask}
          onDeleteBranch={
            branch && onTrashBranch
              ? async () => {
                  await onTrashBranch(task.id, false);
                  setRemoved(chatId(task));
                }
              : undefined
          }
        />
      </div>
    );
  }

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
        title={missing ? "Папка проекта не найдена" : "Новый чат"}
      >
        <Icon name="plus" size={16} />
        <span>{plannerOpen ? "Новый чат" : "Новая задача"}</span>
      </button>
      {navigation}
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
      {groups.length === 0 ? (
        <p className="tasks__empty">
          {live.length === 0 ? "Здесь пока нет задач" : "Нет задач с этим статусом"}
        </p>
      ) : (
        <ul className="task-list" aria-label="Задачи">
          {groups.map(({ root, branches }) => (
            <TaskGroup
              key={chatId(root)}
              root={root}
              branches={branches}
              filter={filter}
              selectedTask={selectedTask}
              row={row}
            />
          ))}
        </ul>
      )}
      <BranchTrash
        deleted={deleted}
        key={tasks[0]?.projectRoot ?? tasks[0]?.workdir}
        removed={removed ? tasks.find((task) => chatId(task) === removed) : undefined}
        onDismiss={dismiss}
        onRestored={(task) => setRestored({ chat: chatId(task), previous: selectedTask })}
        onTrashBranch={onTrashBranch}
      />
    </aside>
  );
}

interface GroupProps {
  root: SessionStatusRow;
  branches: readonly SessionStatusRow[];
  filter: TaskFilter;
  selectedTask: string | null;
  row: (task: SessionStatusRow, fold?: ReactNode) => ReactNode;
}

function TaskGroup({ root, branches, filter, selectedTask, row }: GroupProps) {
  const [foldedFor, setFoldedFor] = useState<TaskFilter | null>(null);
  const folded = foldedFor === filter;
  const groupId = useId();
  if (!branches.length) return <li>{row(root)}</li>;
  // При сворачивании оставляем открытый диалог на виду.
  const visible = folded ? branches.filter((task) => task.id === selectedTask) : branches;
  const count = branches.length;
  const label = `${folded ? "Развернуть" : "Свернуть"} ветки · ${count}`;
  return (
    <li>
      {row(
        root,
        <button
          type="button"
          className="branch-fold"
          aria-expanded={!folded}
          aria-controls={groupId}
          aria-label={label}
          title={label}
          aria-describedby={`task-name-${root.id}`}
          onClick={() => setFoldedFor(folded ? null : filter)}
        >
          <span>{count}</span>
          <Icon name="back" size={15} />
        </button>,
      )}
      <ul
        className="task-branches"
        id={groupId}
        hidden={!visible.length}
        aria-label={`Ветки · ${displayTitle(root)}`}
      >
        {visible.map((branch) => (
          <li key={chatId(branch)}>{row(branch)}</li>
        ))}
      </ul>
    </li>
  );
}
