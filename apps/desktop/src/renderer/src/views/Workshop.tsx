/** @jsxImportSource react */
// «Мастерская»: полоса проектов, задачи проекта, лента (слот) и правая панель.

import type { LunaClient, SessionStatusRow } from "@luna/client";
import type { AgentRun, ProfileChoice } from "@luna/protocol";
import { type Scheduler, useAgentActivity } from "@luna/react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { SERVER_INTERRUPTED } from "../../../shared/server-errors.ts";
import { NewCanvas } from "../canvas/CanvasPanel.tsx";
import { CanvasContext } from "../canvas/context.ts";
import { useCanvasSize, useCanvasWorkspace } from "../canvas/useWorkspace.ts";
import { WorkspacePanel } from "../canvas/WorkspacePanel.tsx";
import { AgentChatPanel } from "../components/AgentChatPanel.tsx";
import { Agents } from "../components/Agents.tsx";
import { AssignmentActions, useAssignmentController } from "../components/AssignmentActions.tsx";
import { CommandPalette } from "../components/CommandPalette.tsx";
import { CreatingComposer } from "../components/Composer.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/Icon.tsx";
import { InfoPanel, type InfoTab } from "../components/InfoPanel.tsx";
import { ProjectRail } from "../components/ProjectRail.tsx";
import { Sidebar } from "../components/Sidebar.tsx";
import { SidebarNavigation } from "../components/SidebarNavigation.tsx";
import { TaskList } from "../components/TaskList.tsx";
import { ParentLink, type ThreadNav } from "../components/TurnTrail.tsx";
import type { StartTarget } from "../state/firstRun.ts";
import { NARROW_QUERY, useMediaQuery } from "../state/media.ts";
import { displayTitle } from "../state/pending-titles.ts";
import {
  type OpenTask,
  PERSONAL_KEY,
  type TaskFilter,
  type TaskStatus,
  type TextDraft,
  useProjects,
  WORKING_STATUSES,
} from "../state/projects.ts";
import { useSidebars } from "../state/sidebars.ts";
import { branchLinks } from "../state/threads.ts";
import type { RuleField } from "./planner/EventView.tsx";

/** Что получает лента открытой задачи. */
export interface TaskSlot {
  threadNav?: ThreadNav;
  onQuestion?: (id: string | null) => void;
  openAutomation?: (id: string) => void;
  showAllSteps?: boolean;
  orbSource?: ReturnType<typeof useOrbBridge>;
  startProfileChat?: ((choice: ProfileChoice, summary?: string) => Promise<void>) | undefined;
  /** `null`, пока связь потеряна: лента остаётся на месте и ждёт нового клиента. */
  client: LunaClient | null;
  sessionId: string;
  workdir: string;
  /** Папка пропала: только история, без ввода. */
  readOnly: boolean;
  /** Статус задачи из списка; `null` — строки ещё нет. */
  status: TaskStatus | null;
  queueRevision?: number | undefined;
  noticeRunId?: string | undefined;
  telegramActive?: boolean;
  interrupted?: boolean;
  hasChangesTab?: boolean;
  creating?: boolean;
  textDraft?: TextDraft | undefined;
}

import { useOrbPrefs } from "../orb/preferences.ts";
import { useOrbBridge } from "../orb/useOrbBridge.ts";
import type { SessionCache } from "../state/session-cache.ts";

const Planner = lazy(async () => ({ default: (await import("./Planner.tsx")).Planner }));

function sessionTarget({ id, workdir, projectRoot }: SessionStatusRow | OpenTask): OpenTask {
  return projectRoot === undefined ? { id, workdir } : { id, workdir, projectRoot };
}

export interface StoreTarget {
  task: OpenTask;
  onChat: () => void;
}

interface WorkshopProps {
  onOpenPlugins?: (target: StoreTarget) => void;
  sessions?: SessionCache | null;

  /** `null` — связь потеряна: окно остаётся с последним снимком, действия недоступны. */
  client: LunaClient | null;
  bridge: LunaBridge;
  scheduler?: Scheduler;
  /** Лента и поле ввода открытой задачи; без неё — заглушка. */
  renderTask?: (slot: TaskSlot) => ReactNode;
  /** Шестерёнка в полосе проектов. */
  onOpenSettings?: () => void;
  /**
   * Открытые настройки (поверх «Мастерской»; она остаётся смонтированной, ленты и ходы
   * живут); `null`/нет — настройки закрыты.
   */
  renderSettings?: ((task: OpenTask | null) => ReactNode) | null;
  /** С чего начать (после мастера первого запуска): выбрать проект или открыть задачу. */
  start?: StartTarget | null;
}

export function Workshop({
  sessions: cache = null,
  client,
  bridge,
  scheduler,
  renderTask,
  onOpenPlugins,
  onOpenSettings,
  renderSettings = null,
  start = null,
}: WorkshopProps) {
  const projects = useProjects(client, { scheduler });
  const [orbPrefs] = useOrbPrefs();
  const [showAllSteps, setShowAllSteps] = useState(() => {
    try {
      return localStorage.getItem("luna.chat.showAllSteps") === "1";
    } catch {
      return false;
    }
  });
  function toggleSteps() {
    setShowAllSteps(!showAllSteps);
    try {
      localStorage.setItem("luna.chat.showAllSteps", showAllSteps ? "0" : "1");
    } catch {
      /* выбор действует до закрытия окна */
    }
  }
  const orbSource = useOrbBridge(bridge, { client, sessions: cache, projects });
  const collapse = () => bridge.orbCommand?.({ type: "collapse" });
  const compact = useMediaQuery(NARROW_QUERY);
  const opened = projects.openedTask;
  const openedId = opened?.id ?? null;
  const [planner, setPlanner] = useState<{
    automations?: { key: string; create: boolean };
    initialTaskId?: string;
    initialField?: RuleField;
    error?: string;
  } | null>(null);
  const plannerOpen = planner !== null;
  const automationsOpen = !!planner?.automations;
  const editorGuard = useRef<((leave: () => void) => void) | null>(null);
  function navigate(leave: () => void) {
    if (editorGuard.current) editorGuard.current(leave);
    else leave();
  }
  const chat = useRef<HTMLElement>(null);
  const [waitingChat, setWaitingChat] = useState<string | null>(null);
  const focusChat = useRef(false);
  const settingsOpen = renderSettings !== null;
  const returnToChat = useCallback(() => {
    focusChat.current = true;
    setPlanner(null);
  }, []);
  useEffect(() => {
    if (!focusChat.current || plannerOpen || settingsOpen) return;
    focusChat.current = false;
    chat.current?.querySelector<HTMLTextAreaElement>(".composer__input")?.focus();
  }, [plannerOpen, settingsOpen]);
  const openedRow =
    opened === null ? undefined : projects.tasks.find((task) => task.id === opened.id);
  const threadNav: ThreadNav = {
    current: openedRow,
    rows: projects.versions,
    branches: useMemo(
      () => branchLinks(projects.tasks, projects.versions, openedRow),
      [projects.tasks, projects.versions, openedRow],
    ),
    open: projects.openVersion,
    jump: opened?.jump,
  };
  const readOnly = opened !== null && projects.isReadOnly(opened.projectRoot ?? opened.workdir);
  const {
    session: canvas,
    state: canvasState,
    context: canvasContext,
    busy: canvasBusy,
    forget: forgetCanvas,
  } = useCanvasWorkspace(openedId, client, readOnly, WORKING_STATUSES.has(openedRow?.status ?? ""));
  const doc = canvas.doc ?? canvasState.preview;
  const focus = !plannerOpen && !!doc && canvasState.focus;
  const assignments = useAssignmentController(openedId);
  const activity = useAgentActivity(client, openedId);
  const drafts = useRef(new Map<string, string>());
  const [conversation, setConversation] = useState<{
    sessionId: string;
    run: AgentRun;
    source: HTMLButtonElement;
    restorePanel: boolean;
  } | null>(null);
  const current = conversation?.sessionId === openedId ? conversation : null;
  const activeRun =
    current && (activity.data?.runs.find((r) => r.id === current.run.id) ?? current.run);
  useEffect(() => {
    if (conversation && conversation.sessionId !== openedId) setConversation(null);
  }, [openedId, conversation]);
  // фильтр — свой у выбранного проекта: при переключении снова «Все»
  const [filterOf, setFilterOf] = useState<{ key: string | null; value: TaskFilter }>({
    key: null,
    value: "all",
  });
  const [confirming, setConfirming] = useState(false);
  // узкое окно: панель «О задаче» спрятана за кнопкой и выезжает поверх ленты
  const [infoOpen, setInfoOpen] = useState(false);
  const {
    left,
    right,
    preview,
    setPreview,
    floatingWidth,
    viewport,
    dragging: sidebarDragging,
  } = useSidebars(!!opened, compact);
  const showPlanner = useCallback(
    (initialTaskId?: string, initialField?: RuleField) => {
      setPreview(null);
      setInfoOpen(false);
      setPlanner({
        ...(initialTaskId && { initialTaskId }),
        ...(initialField && { initialField }),
      });
    },
    [setPreview],
  );
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string" && detail.trim()) showPlanner(detail);
      else if (
        detail &&
        typeof detail === "object" &&
        "id" in detail &&
        typeof detail.id === "string" &&
        "field" in detail &&
        (detail.field === "source" || detail.field === "condition" || detail.field === "text")
      )
        showPlanner(detail.id, detail.field);
    };
    window.addEventListener("luna-open-planner", open);
    return () => window.removeEventListener("luna-open-planner", open);
  }, [showPlanner]);
  const size = useCanvasSize(viewport, left.width, !!doc && !plannerOpen, focus);
  const dragging = sidebarDragging || (!!doc && size.dragging);
  const rightWidth = plannerOpen ? 0 : doc ? size.width : right.width;
  const visibleCanvas = !!doc;
  const [transition, setTransition] = useState(false);
  useEffect(() => {
    if (!visibleCanvas) {
      const end = setTimeout(() => setTransition(false), 350);
      return () => clearTimeout(end);
    }
    setPreview(null);
    setInfoOpen(false);
    setTransition(true);
  }, [visibleCanvas, setPreview]);
  const leftToggle = useRef<HTMLButtonElement>(null);
  const previewLeft = preview === "left" && !size.leftWidth && !focus;
  const previewRight = !doc && preview === "right" && !!opened && !right.width && !infoOpen;
  const infoCollapsed = !right.width;
  const restoreLeft = useRef(false);
  useEffect(() => {
    if (!left.width && restoreLeft.current) {
      leftToggle.current?.focus();
      restoreLeft.current = false;
    }
  }, [left.width]);
  const hideLeft = () => {
    restoreLeft.current = true;
    left.close();
  };
  useEffect(() => {
    if (!preview) return;
    const dismissPreview = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[aria-modal="true"], .settings-layer')
      )
        setPreview(null);
    };
    document.addEventListener("keydown", dismissPreview);
    return () => document.removeEventListener("keydown", dismissPreview);
  }, [preview, setPreview]);
  const [section, setSection] = useState<{ id: string | null; tab: InfoTab } | null>(null);
  const tab = section?.id === openedId ? section.tab : "О задаче";
  const chooseTab = (tab: InfoTab) => {
    setConversation(null);
    setSection({ id: openedId, tab });
  };
  const showTab = (tab: InfoTab) => {
    if (doc) canvas.close();
    chooseTab(tab);
    setPreview(null);
    if (compact) setInfoOpen(true);
    else right.open();
  };
  const infoId = useId();
  const infoToggle = useRef<HTMLButtonElement>(null);
  const restoreInfoFocus = useRef(false);
  const showInfo =
    !doc && opened !== null && (previewRight || (compact ? infoOpen : !infoCollapsed));
  useEffect(() => {
    if (!compact) setInfoOpen(false);
  }, [compact]);
  const closeInfo = () => {
    setConversation(null);
    setPreview(null);
    restoreInfoFocus.current = true;
    if (compact) setInfoOpen(false);
    else right.close();
  };
  useEffect(() => {
    if (showInfo || !restoreInfoFocus.current) return;
    infoToggle.current?.focus();
    restoreInfoFocus.current = false;
  }, [showInfo]);
  const openChat = (run: AgentRun, source: HTMLButtonElement) => {
    if (!openedId) return;
    if (doc) canvas.close();
    if (current?.run.id === run.id) {
      closeChat();
      return;
    }
    setConversation({
      sessionId: openedId,
      run,
      source,
      restorePanel: current?.restorePanel ?? (showInfo && !previewRight),
    });
    setPreview(null);
    if (compact) setInfoOpen(true);
    else right.open();
  };
  function closeChat() {
    if (!current) return;
    if (current.restorePanel) setConversation(null);
    else closeInfo();
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) current.source.focus({ preventScroll: true });
    });
  }
  // Esc закрывает выехавшую панель (диалоги и настройки ловят свой Esc раньше)
  useEffect(() => {
    if (plannerOpen || (!infoOpen && !(current && showInfo))) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"], .settings-layer') !== null) return;
      if (current) {
        event.preventDefault();
        closeChat();
        return;
      }
      restoreInfoFocus.current = true;
      setInfoOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });
  const { addProject, addProjects, newTask, select, openPersonal } = projects;
  // стартовая цель применяется при появлении: выбор проекта или готовая задача «Личного»
  useEffect(() => {
    if (start === null) return;
    if (start.kind === "project") select(start.workdir);
    else openPersonal({ id: start.id, workdir: start.workdir });
  }, [start, select, openPersonal]);
  const filter = filterOf.key === projects.selected ? filterOf.value : "all";
  const setFilter = (value: TaskFilter) => setFilterOf({ key: projects.selected, value });

  const pick = useCallback(async () => {
    const folder = await bridge.pickFolder();
    if (folder !== null) await addProject(folder);
  }, [bridge, addProject]);

  const [isolationRoot, setIsolationRoot] = useState<string | null>(null);
  useEffect(() => {
    if (isolationRoot !== projects.selected) setIsolationRoot(null);
  }, [isolationRoot, projects.selected]);
  const onNewIsolated = () => {
    const project = projects.selectedItem;
    if (project?.kind === "project" && project.exists && !projects.creating) {
      setIsolationRoot(project.key);
    }
  };
  const onNew = () => {
    setPlanner(null);
    if (projects.busy) setConfirming(true);
    else void newTask();
  };

  // При первом запуске ещё может не быть ни одного выбранного проекта.
  const [startPersonal, setStartPersonal] = useState(false);
  useEffect(() => {
    if (!startPersonal || projects.selected !== PERSONAL_KEY) return;
    setStartPersonal(false);
    void newTask();
  }, [startPersonal, projects.selected, newTask]);
  const startChat = () => {
    if (projects.selectedItem?.exists) onNew();
    else {
      setPlanner(null);
      select(PERSONAL_KEY);
      setStartPersonal(true);
    }
  };

  // папку бросают куда угодно в окно: слушаем весь документ
  useEffect(() => {
    const hasFiles = (event: DragEvent): boolean =>
      [...(event.dataTransfer?.types ?? [])].includes("Files");
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      // без preventDefault Electron откроет файл вместо окна
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (event: DragEvent) => {
      // бросок уже принял кто-то внутри (например, вложения ленты) — это не проект
      if (event.defaultPrevented) return;
      event.preventDefault();
      // открыт модальный диалог или настройки — окно за ними не принимает папки
      if (document.querySelector('[aria-modal="true"], .settings-layer') !== null) return;
      const paths = [...(event.dataTransfer?.files ?? [])]
        .map((file) => bridge.pathForFile(file))
        .filter((path) => path !== "");
      void addProjects(paths);
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
    };
  }, [bridge, addProjects]);

  // главный процесс: открытая задача (о ней не уведомляет, пока окно в фокусе) и «Открыть»
  // из уведомления — выбрать проект задачи и открыть её, когда она появится в списке
  useEffect(() => {
    setInfoOpen(false);
    bridge.setOpenTask(plannerOpen ? null : openedId);
  }, [bridge, openedId, plannerOpen]);
  const [reveal, setReveal] = useState<OpenTask | null>(null);
  const { openTask, tasks, sessions, rail, selected } = projects;
  useEffect(() => bridge.onOpenTask(setReveal), [bridge]);
  useEffect(() => {
    if (!reveal) return;
    // Уведомление может прийти раньше снимка с исходной папкой worktree.
    const root =
      Object.keys(sessions).find((key) => sessions[key]?.some((row) => row.id === reveal.id)) ??
      reveal.projectRoot ??
      reveal.workdir;
    const owner = rail.find((entry) => entry.workdir === root);
    if (!owner) return;
    if (owner.kind === "personal") openPersonal(reveal);
    else if (selected !== owner.key) {
      select(owner.key);
      return;
    } else if (tasks.some((row) => row.id === reveal.id)) openTask(reveal.id);
    else return;
    setPlanner(null);
    setReveal(null);
  }, [reveal, sessions, rail, selected, tasks, openTask, select, openPersonal]);

  const openScheduledChat = (id: string) => {
    if (id === openedId) {
      returnToChat();
      return;
    }
    // В списке чатов видна только последняя версия. Для расписания важен точный id.
    for (const owner of rail) {
      if (!owner.workdir) continue;
      const row = sessions[owner.workdir]?.find(
        (entry) => entry.id === id && entry.thread?.deletedAt === undefined,
      );
      if (!row) continue;
      select(owner.key);
      projects.openVersion(sessionTarget(row));
      setFilterOf({ key: owner.key, value: "all" });
      returnToChat();
      return;
    }
    setPlanner((current) => ({ ...current, error: "Чат не найден в списке проектов." }));
  };

  const item = projects.selectedItem;
  // Магазину нужна сессия. Предлагаем создать чат, только если в проекте ещё нет подходящего.
  const personalDir = rail.find((entry) => entry.kind === "personal")?.workdir;
  const storeRows = !item && personalDir ? sessions[personalDir] : tasks;
  const storeTask =
    opened ??
    storeRows?.find((task) => task.thread?.deletedAt === undefined && !task.thread?.editPending);
  const [storeRequest, setStoreRequest] = useState<"confirm" | "creating" | null>(null);
  const openStore = useCallback(
    (task: OpenTask) => {
      setPreview(null);
      focusChat.current = !plannerOpen;
      onOpenPlugins?.({ task, onChat: returnToChat });
    },
    [onOpenPlugins, plannerOpen, returnToChat, setPreview],
  );
  useEffect(() => {
    if (storeRequest !== "creating" || startPersonal || projects.creating) return;
    setStoreRequest(null);
    if (opened && !settingsOpen && client) openStore(opened);
  }, [storeRequest, startPersonal, projects.creating, opened, settingsOpen, client, openStore]);

  function showAutomations(create = false, id?: string) {
    if (automationsOpen) return;
    navigate(() => {
      setPreview(null);
      setInfoOpen(false);
      setPlanner({
        automations: { key: item?.key ?? PERSONAL_KEY, create },
        ...(id ? { initialTaskId: `automation:${id}` } : {}),
      });
    });
  }
  const navigation = (
    <SidebarNavigation
      client={client}
      hidden={settingsOpen}
      plannerOpen={plannerOpen && !automationsOpen}
      automationsOpen={automationsOpen}
      onPlanner={() => navigate(() => showPlanner())}
      onAutomations={() => showAutomations()}
      onPlugins={
        onOpenPlugins && !projects.creating
          ? () => {
              if (storeTask) openStore(sessionTarget(storeTask));
              else setStoreRequest("confirm");
            }
          : null
      }
    />
  );
  // поток статусов не работает (а связь с сервером есть) — список может быть устаревшим
  const notice =
    client !== null && !projects.connected && projects.error !== null
      ? `Список задач не обновляется: ${projects.error}`
      : null;

  let center: ReactNode;
  if (item === null) {
    center = (
      <div className="empty">
        <p className="empty__title">Откройте папку или начните в Личном</p>
        <p className="empty__hint">Папку можно перетащить прямо в окно.</p>
        <div className="empty__actions">
          <button
            type="button"
            className="btn btn--primary"
            aria-busy={projects.adding || undefined}
            onClick={() => void pick()}
          >
            Открыть папку
          </button>
          <button type="button" className="btn" onClick={() => projects.select(PERSONAL_KEY)}>
            Начать в Личном
          </button>
        </div>
      </div>
    );
  } else if (opened === null && projects.creating && projects.textDraft) {
    center = (
      <section className="chat" aria-label="Новая задача">
        <div className="empty" role="status">
          Создаём задачу…
        </div>
        <div className="chat__bottom">
          <CreatingComposer draft={projects.textDraft} />
        </div>
      </section>
    );
  } else if (opened === null) {
    center = (
      <div className="empty">
        <p className="empty__title">
          {item.exists ? "Выберите задачу или начните новую" : "Папка проекта не найдена"}
        </p>
        {!item.exists && (
          <p className="empty__hint">Старые задачи можно открыть, чтобы прочитать историю.</p>
        )}
      </div>
    );
  } else {
    center = renderTask?.({
      onQuestion: setWaitingChat,
      // Временные деревья изолированных задач не являются отдельными проектами.
      ...(!opened.projectRoot || opened.projectRoot === opened.workdir
        ? { openAutomation: (id: string) => showAutomations(false, id) }
        : {}),
      threadNav,
      showAllSteps,
      orbSource,
      client,
      sessionId: opened.id,
      workdir: opened.workdir,
      readOnly,
      status: openedRow?.status ?? null,
      queueRevision: openedRow?.queueRevision,
      noticeRunId: openedRow?.noticeRunId,
      telegramActive: openedRow?.activeChannel === "telegram",
      interrupted:
        openedRow?.interrupted === true ||
        (openedRow?.status === "error" && openedRow.error === SERVER_INTERRUPTED),
      hasChangesTab: item.kind === "project",
      creating: projects.creating,
      textDraft: projects.textDraft,
      startProfileChat: projects.startProfileChat,
    }) ?? (
      <div className="empty">
        <p className="empty__title">
          {openedRow === undefined ? "Новая задача" : displayTitle(openedRow)}
        </p>
      </div>
    );
  }

  const showTasksButton = !size.leftWidth && !left.dragging;
  const tasksButton = showTasksButton && (
    <button
      ref={leftToggle}
      type="button"
      className="info-toggle tasks-open"
      onClick={size.temporary ? () => setPreview("left") : left.open}
      title="Открыть панель задач"
      aria-label="Открыть панель задач"
    >
      <Icon name="sidebar" size={16} />
    </button>
  );
  const showInfoButton = !doc && opened !== null && !right.dragging && (compact || infoCollapsed);
  const commands: { label: string; run: () => void }[] = [
    { label: "Открыть папку", run: () => void pick() },
  ];
  if (item?.exists && client && !projects.creating)
    commands.push({ label: "Новая задача", run: onNew });
  if (item?.kind === "project" && item.exists && client && !projects.creating)
    commands.push({ label: "Изолированная задача", run: onNewIsolated });
  if (opened) {
    if (item?.kind === "project")
      commands.push({ label: "Изменения", run: () => showTab("Изменения") });
    commands.push(
      { label: "Агенты", run: () => showTab("Агенты") },
      { label: "О задаче", run: () => showTab("О задаче") },
    );
  }
  if (canvasContext && !canvasBusy) commands.push({ label: "Создать холст", run: canvas.create });
  if (orbPrefs.enabled) commands.push({ label: "Свернуть в Луну", run: collapse });
  if (onOpenSettings) commands.push({ label: "Настройки", run: onOpenSettings });
  for (const task of projects.tasks)
    if (task.thread?.deletedAt === undefined)
      commands.push({
        label: `Открыть задачу · ${displayTitle(task)}`,
        run: () => projects.openTask(task.id),
      });

  return (
    <AssignmentActions.Provider value={assignments}>
      <CanvasContext.Provider value={canvasContext}>
        <Agents.Provider
          value={{ ...activity, openChat, selectedRun: showInfo ? activeRun?.id : undefined }}
        >
          <CommandPalette
            commands={commands}
            disabled={plannerOpen || settingsOpen || confirming || isolationRoot !== null}
          />
          <div
            className="workshop"
            data-compact={compact}
            data-focus={focus}
            data-canvas-motion={transition}
            style={
              {
                gridTemplateColumns: `${size.leftWidth}px minmax(0,1fr) ${rightWidth}px`,
                "--sidebar-w": `${size.leftWidth}px`,
                "--info-w": `${rightWidth || 324}px`,
                "--peek-w": `${floatingWidth}px`,
              } as React.CSSProperties
            }
            data-dragging={dragging}
            data-review={showInfo && !current && tab === "Изменения"}
            data-info={rightWidth ? "open" : "closed"}
            data-platform={bridge.platform}
            inert={settingsOpen}
          >
            <div className="workshop-drag" aria-hidden="true" />
            <Sidebar
              panel={{ ...left, width: size.leftWidth, close: hideLeft }}
              preview={previewLeft}
              disabled={focus || dragging || infoOpen || settingsOpen}
              setPreview={setPreview}
            >
              <button
                type="button"
                className="info__close tasks-toggle"
                onClick={
                  size.temporary ? () => setPreview(null) : previewLeft ? left.open : hideLeft
                }
                title={
                  previewLeft && !size.temporary
                    ? "Закрепить панель задач"
                    : "Свернуть панель задач"
                }
                aria-label={
                  previewLeft && !size.temporary
                    ? "Закрепить панель задач"
                    : "Свернуть панель задач"
                }
              >
                <Icon name={previewLeft && !size.temporary ? "pin" : "sidebar"} size={16} />
              </button>
              <ProjectRail
                {...(orbPrefs.enabled ? { onCollapse: collapse } : {})}
                items={projects.rail}
                selected={projects.selected}
                onSelect={(key) =>
                  navigate(() => {
                    setPlanner(automationsOpen ? { automations: { key, create: false } } : null);
                    select(key);
                  })
                }
                onAdd={() => navigate(() => void pick())}
                adding={projects.adding}
                {...(onOpenSettings !== undefined ? { onSettings: onOpenSettings } : {})}
              />
              {item === null ? (
                <aside className="tasks" aria-label="Задачи проекта">
                  <div className="tasks__intro">
                    <p className="tasks__intro-title">Здесь будут задачи проекта</p>
                    <p className="tasks__intro-hint">
                      Откройте папку — Luna будет работать с её файлами. Или перетащите папку в
                      окно.
                    </p>
                  </div>
                  {/* главная кнопка — в центре окна; здесь та же, но тише: два залитых рядом спорят */}
                  <button
                    type="button"
                    className="btn tasks__new"
                    aria-busy={projects.adding || undefined}
                    onClick={() => void pick()}
                  >
                    <Icon name="plus" size={16} />
                    <span>Открыть папку</span>
                  </button>
                  {navigation}
                  {notice !== null && (
                    <p className="tasks__notice" role="status">
                      {notice}
                    </p>
                  )}
                  {projects.actionError !== null && (
                    <p className="tasks__error" role="alert">
                      {projects.actionError}
                    </p>
                  )}
                </aside>
              ) : (
                <TaskList
                  title={item.name}
                  tasks={projects.tasks}
                  onTrashBranch={client ? projects.trashBranch : undefined}
                  filter={filter}
                  onFilter={setFilter}
                  navigation={navigation}
                  plannerOpen={plannerOpen}
                  selectedTask={plannerOpen ? null : projects.selectedTask}
                  onOpen={(id) =>
                    navigate(() => {
                      setPlanner(null);
                      openTask(id);
                    })
                  }
                  onChangeTask={
                    client
                      ? async (id, title) => {
                          await projects.changeTask(id, title);
                          if (title === null) forgetCanvas(id);
                        }
                      : null
                  }
                  onNew={() => navigate(onNew)}
                  onNewIsolated={item.kind === "project" ? onNewIsolated : undefined}
                  creating={projects.creating}
                  missing={!item.exists}
                  error={projects.actionError}
                  notice={notice}
                />
              )}
            </Sidebar>
            <main
              onPointerDown={() => setPreview(null)}
              ref={chat}
              hidden={plannerOpen}
              className="workshop-main"
              inert={focus || plannerOpen}
              data-session={opened?.id}
              data-workdir={opened?.workdir}
              data-readonly={opened === null ? undefined : readOnly}
            >
              {(showTasksButton || showInfoButton || (opened && renderTask)) && (
                <div className="workshop-main__bar">
                  {!plannerOpen && tasksButton}
                  {openedRow?.thread?.parentId && <ParentLink nav={threadNav} header />}
                  {openedRow && renderTask && (
                    <span className="workshop-main__title" title={displayTitle(openedRow)}>
                      {displayTitle(openedRow)}
                    </span>
                  )}
                  {opened && renderTask && (
                    <button
                      type="button"
                      className="info-toggle trail-mode"
                      aria-label="Все шаги"
                      aria-pressed={showAllSteps}
                      title={
                        showAllSteps
                          ? "Свернуть ход работы и оставить итог"
                          : "Показывать все шаги в чате"
                      }
                      onClick={toggleSteps}
                    >
                      <Icon name="tasks" size={17} />
                      <span>{showAllSteps ? "Все шаги" : "Итог"}</span>
                    </button>
                  )}
                  {showInfoButton && (
                    <button
                      ref={infoToggle}
                      type="button"
                      className="info-toggle info-open"
                      aria-label="О задаче"
                      title="О задаче, агенты и изменения"
                      aria-expanded={showInfo}
                      aria-controls={showInfo ? infoId : undefined}
                      onClick={() => {
                        if (compact) {
                          if (infoOpen) closeInfo();
                          else setInfoOpen(true);
                        } else right.open();
                      }}
                    >
                      <Icon name="sidebar" size={18} />
                      <span>О задаче</span>
                    </button>
                  )}
                </div>
              )}
              {center}
            </main>
            {planner && (
              <main
                className={`workshop-main workshop-planner${automationsOpen && !tasksButton && !planner.error ? " workshop-automations" : ""}`}
                onPointerDown={() => setPreview(null)}
              >
                {(tasksButton || planner.error) && (
                  <div className="workshop-main__bar">
                    {tasksButton}
                    {planner.error && <span role="alert">{planner.error}</span>}
                  </div>
                )}
                {client ? (
                  <Suspense
                    fallback={
                      <p role="status">
                        {automationsOpen ? "Открываю автоматизации…" : "Открываю планировщик…"}
                      </p>
                    }
                  >
                    <Planner
                      key={
                        planner.automations ? `automations:${planner.automations.key}` : "planner"
                      }
                      client={client}
                      sessionId={automationsOpen ? null : openedId}
                      editorGuard={editorGuard}
                      onNewWorkflow={() => showAutomations(true)}
                      automations={
                        planner.automations
                          ? {
                              ...planner.automations,
                              projects: rail,
                              select: (key) => setPlanner({ automations: { key, create: false } }),
                            }
                          : undefined
                      }
                      initialTaskId={planner.initialTaskId}
                      initialField={planner.initialField}
                      onClose={returnToChat}
                      onOpenChat={openScheduledChat}
                      onAsk={opened || projects.creating ? returnToChat : startChat}
                    />
                  </Suspense>
                ) : (
                  <div className="empty">
                    <button type="button" className="btn" onClick={returnToChat}>
                      Вернуться в чат
                    </button>
                  </div>
                )}
              </main>
            )}
            {focus && openedId && waitingChat === openedId && (
              <div className="focus-question" role="status">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    canvas.setFocus(false);
                    requestAnimationFrame(() =>
                      chat.current
                        ?.querySelector<HTMLTextAreaElement>(".question__field textarea")
                        ?.focus(),
                    );
                  }}
                >
                  Ответить на вопрос Луны
                </button>
              </div>
            )}
            {!plannerOpen && !doc && compact && infoOpen && (
              <button
                type="button"
                className="info-scrim"
                aria-label="Закрыть панель «О задаче»"
                tabIndex={-1}
                onClick={closeInfo}
              />
            )}
            <Sidebar
              panel={
                doc ? { ...right, ...size, close: canvas.close } : { ...right, close: closeInfo }
              }
              hidden={plannerOpen}
              gripLabel={doc ? "Ширина холста" : "Ширина панели «О задаче»"}
              drawer={!doc && compact && infoOpen}
              preview={previewRight}
              disabled={!opened || dragging || settingsOpen}
              setPreview={setPreview}
            >
              {doc && (
                <WorkspacePanel
                  key={canvas.sessionId}
                  client={client}
                  bridge={bridge}
                  session={canvas}
                  busy={canvasBusy}
                />
              )}
              {/* Не теряем набранный комментарий, когда курсор уходит с временной панели. */}
              {(showInfo || (opened && tab === "Изменения")) && (
                <InfoPanel
                  tab={tab}
                  onTab={chooseTab}
                  personal={item?.kind === "personal"}
                  id={current ? `${infoId}-under` : infoId}
                  bridge={bridge}
                  client={client}
                  task={opened}
                  status={openedRow?.status ?? null}
                  readOnly={readOnly}
                  drawer={compact && infoOpen && !current}
                  onPin={previewRight && !compact ? right.open : undefined}
                  onClose={closeInfo}
                  onReveal={(path) => void bridge.openPath(path)}
                />
              )}
              {showInfo && current && activeRun && (
                <AgentChatPanel
                  key={JSON.stringify([current.sessionId, activeRun.id])}
                  id={infoId}
                  sessionId={current.sessionId}
                  client={client}
                  run={activeRun}
                  readOnly={readOnly}
                  drawer={!doc && compact && infoOpen}
                  onClose={closeChat}
                  openExternal={bridge.openExternal}
                  drafts={drafts.current}
                />
              )}
            </Sidebar>
            {storeRequest === "confirm" && (
              <ConfirmDialog
                title="Создать чат для магазина плагинов?"
                message={`Luna создаст пустой чат в «${item?.exists ? item.name : "Личное"}» и откроет магазин. Отправлять сообщение не нужно.`}
                confirmLabel="Создать чат"
                confirmDisabled={!client || projects.creating}
                onCancel={() => setStoreRequest(null)}
                onConfirm={() => {
                  setStoreRequest("creating");
                  startChat();
                }}
              />
            )}
            {isolationRoot !== null && isolationRoot === item?.key && (
              <ConfirmDialog
                title="Создать изолированную задачу?"
                message="Luna создаст отдельную ветку и рабочую копию от текущего коммита (HEAD). Несохранённые изменения и правки без коммита в неё не попадут."
                confirmLabel="Создать"
                onCancel={() => setIsolationRoot(null)}
                onConfirm={() => {
                  setIsolationRoot(null);
                  setPlanner(null);
                  void projects.newIsolatedTask();
                }}
              />
            )}
            {canvasState.creating && <NewCanvas key={openedId} session={canvas} />}
            {confirming && (
              <ConfirmDialog
                title="Задачи правят одни файлы — запустить всё равно?"
                message="В этом проекте уже идёт задача. Две задачи могут менять одни и те же файлы."
                confirmLabel="Запустить"
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                  setConfirming(false);
                  void newTask();
                }}
              />
            )}
          </div>
          {settingsOpen && (
            <div className="settings-layer" data-platform={bridge.platform}>
              {renderSettings(opened)}
            </div>
          )}
        </Agents.Provider>
      </CanvasContext.Provider>
    </AssignmentActions.Provider>
  );
}
