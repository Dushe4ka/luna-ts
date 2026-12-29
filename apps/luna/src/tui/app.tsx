/**
 * Приложение TUI (перенос `LunaApp` из `PY/luna/tui/app.py` и управляющей части `ChatPane` из
 * `PY/luna/tui/chat.py`): раскладка, фокус, клавиши, slash-команды и их эффекты, опрос
 * `/agents`, тосты, смена сессии.
 *
 * Раскладка (`luna.tcss`): сайдбар сессий слева (ширина 30, фон `panel`) и колонка чата на всю
 * оставшуюся ширину — лента, поле ввода, строка статуса; внизу во всю ширину — подсказка клавиш
 * (Textual `Footer`). Тосты — справа сверху, модалки — поверх всего.
 *
 * Клавиши: Ctrl+B — сайдбар, Ctrl+N — новая сессия, Ctrl+G — текст поля в фон, Esc — отмена
 * хода, Tab — фокус между сайдбаром и полем, Ctrl+C — отмена хода или подсказка (второе
 * нажатие в течение секунды — выход с кодом 130), Ctrl+Q — выход.
 *
 * Узкий терминал (Review Focus 1, решение пользователя B4): уже {@link SIDEBAR_AUTO_WIDTH}
 * колонок сайдбар по умолчанию скрыт, чтобы чату оставалось не меньше 50 колонок; Ctrl+B
 * показывает и прячет его вручную при любой ширине, где колонке чата хватает
 * {@link CHAT_MIN_WIDTH}. В Python сайдбар сам не прятался. Автоскрытый сайдбар отдаёт фокус полю
 * ввода: когда он появится снова, фокус в нём не «оживает».
 *
 * Перерисовки (стриминг): снимок ленты читает только {@link SessionTranscript}; оболочка
 * подписана на часть снимка (`busy`, подтверждения, стоимость) через `useSessionSelector`, а
 * сайдбар, баннер, поле ввода, строка статуса и подсказка клавиш — под `memo` со стабильными
 * обработчиками. Дельта текста перерисовывает только ленту.
 */
import type { LunaClient } from "@luna/client";
import { ServerError } from "@luna/client";
import { parseAccess } from "@luna/core";
import {
  readable,
  SessionStore,
  SessionsStore,
  type SessionView,
  useCommands,
  useSessionSelector,
  useSessions,
} from "@luna/react";
import { TextAttributes } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Env } from "../commands/base.ts";
import { terminalCommands } from "../commands/management.ts";
import { hasModelPolicy } from "../plugins/policy.ts";
import { resolveTheme, type ThemeSpec } from "../ui/themes/index.ts";
import { AgentsPoller } from "./agents-poll.ts";
import {
  type ChatController,
  createChatController,
  type StatusFields,
} from "./chat-controller.tsx";
import { CTRL_C_WINDOW_MS, EXIT_INTERRUPTED } from "./exit-keys.ts";
import { ChatInput, type ChatInputHandle } from "./input.tsx";
import { localServer } from "./management/host.ts";
import { ApprovalModal } from "./modals/approval.tsx";
import { ModalLayer } from "./modals/layer.tsx";
import { motionEnabled } from "./motion.ts";
import { usePanelProbe } from "./probe.ts";
import { PulseProvider } from "./pulse.tsx";
import { QUEUE_COMMAND, TuiQueue } from "./queue.ts";
import { SessionsSidebar, SIDEBAR_WIDTH } from "./sidebar.tsx";
import { StatusBar } from "./status-bar.tsx";
import { buildTuiTheme, SyntaxStyleProvider, ThemeContext, useTheme } from "./theme.ts";
import { ToastStore, Toasts } from "./toasts.tsx";
import { SessionTranscript } from "./transcript.tsx";

/** Минимальная ширина колонки чата: уже рядом с сайдбаром не бывает даже по Ctrl+B. */
export const CHAT_MIN_WIDTH = 30;
/** Уже этой ширины терминала сайдбар по умолчанию скрыт (чату — не меньше 50 колонок). */
export const SIDEBAR_AUTO_WIDTH = 80;
/** Период опроса `/agents`, мс (Python `set_interval(3.0, self._tick)`). */
export const POLL_MS = 3_000;
// окно двойного Ctrl+C и код выхода общие с запасным обработчиком `launchTui`
export { CTRL_C_WINDOW_MS, EXIT_INTERRUPTED };

/** Подсказка Ctrl+C без хода (Python `action_cancel_turn`, дословно). */
export const EXIT_HINT = "Ctrl+Q или /exit — выйти.";
/** Смена сессии во время хода (Python `_turn_running`). */
export const SWITCH_REFUSAL = "Дождитесь окончания ответа, затем переключайте сессию.";

export interface LunaAppProps {
  client: LunaClient;
  workdir: string;
  sessionId: string;
  provider: string;
  model: string | null;
  /** Настройка темы: `auto` или id темы. */
  themeChoice: string;
  /** Тёмный ли фон терминала (во что разрешается `auto`), R3. */
  darkTerminal: boolean;
  /** `ui.motion`; `NO_MOTION` и `TEXTUAL_ANIMATIONS=none` из `env` тоже выключают анимацию. */
  motion: boolean;
  env: Env;
  language?: string;
  /** Предупреждения загрузки тем — тостами после монтирования (R3). */
  themeWarnings?: readonly string[];
  /** Выход из приложения (`/exit`, Ctrl+Q — 0, двойной Ctrl+C — 130). */
  onExit?(code: number): void;
  /** Период опроса `/agents`, мс (тесты укорачивают); по умолчанию {@link POLL_MS}. */
  pollMs?: number;
  /** Монотонные часы, мс (окно двойного Ctrl+C); тесты подставляют свои. */
  now?: () => number;
  /**
   * Необработанные ошибки процесса (`uncaughtException`/`unhandledRejection`), которые ловит
   * запуск: пока TUI на экране, каждая — тост уровня error.
   */
  errors?: ErrorFeed;
}

/** Источник текстов ошибок для тостов; `subscribe` возвращает отписку. */
export interface ErrorFeed {
  subscribe(fn: (text: string) => void): () => void;
}

/** Часть снимка сессии, которая нужна оболочке (не меняется от дельт текста). */
function shellSlice(view: SessionView) {
  return { busy: view.busy, approvals: view.approvals, cost: view.cost };
}

/**
 * Равенство частей снимка: каждый снимок копирует массив подтверждений, поэтому он
 * сравнивается поэлементно (сами запросы — те же объекты, пока не изменились).
 */
function sameShellSlice(a: ReturnType<typeof shellSlice>, b: ReturnType<typeof shellSlice>) {
  return (
    a.busy === b.busy &&
    Object.is(a.cost, b.cost) &&
    a.approvals.length === b.approvals.length &&
    a.approvals.every((req, i) => req === b.approvals[i])
  );
}

/** Приложение TUI; тема и анимация — свои провайдеры контекста внутри. */
export function LunaApp(props: LunaAppProps): ReactNode {
  const [location, setLocation] = useState({
    workdir: props.workdir,
    sessionId: props.sessionId,
    themeChoice: props.themeChoice,
  });
  const [spec, setSpec] = useState<ThemeSpec>(
    () =>
      resolveTheme(props.themeChoice, { darkTerminal: props.darkTerminal, env: props.env }).theme,
  );
  const theme = buildTuiTheme(spec);
  return (
    <ThemeContext.Provider value={theme}>
      <PulseProvider enabled={motionEnabled(props.env, props.motion)}>
        <SyntaxStyleProvider>
          <AppShell
            key={location.workdir}
            {...props}
            {...location}
            onTheme={setSpec}
            onProject={(workdir, sessionId, themeChoice) =>
              setLocation({ workdir, sessionId, themeChoice })
            }
          />
        </SyntaxStyleProvider>
      </PulseProvider>
    </ThemeContext.Provider>
  );
}

/** Подсказка клавиш внизу (Textual `Footer` по `BINDINGS` Python). */
const Footer = memo(function Footer(): ReactNode {
  usePanelProbe("footer");
  const { color } = useTheme();
  const keys: ReadonlyArray<readonly [string, string]> = [
    ["^b", "Панель"],
    ["^n", "Новая сессия"],
    ["^g", "В фон"],
  ];
  return (
    <box
      height={1}
      flexShrink={0}
      flexDirection="row"
      backgroundColor={color.panel}
      overflow="hidden"
    >
      <text wrapMode="none">
        {keys.map(([key, label]) => (
          <span key={key}>
            <span fg={color.accent} attributes={TextAttributes.BOLD}>{` ${key} `}</span>
            <span fg={color.text}>{`${label} `}</span>
          </span>
        ))}
      </text>
    </box>
  );
});

function AppShell(
  props: LunaAppProps & {
    onTheme(spec: ThemeSpec): void;
    onProject(workdir: string, sessionId: string, themeChoice: string): void;
  },
): ReactNode {
  usePanelProbe("shell");
  const { client, workdir } = props;
  const { color } = useTheme();
  const { width } = useTerminalDimensions();

  const toasts = useMemo(() => new ToastStore(), []);
  useEffect(() => () => toasts.dispose(), [toasts]);

  const [sessionId, setSessionId] = useState(props.sessionId);
  // баннер — один раз, на сессии, с которой TUI открылся (Python `on_mount`); смена сессии и
  // `/clear` его убирают
  const [banner, setBanner] = useState(true);
  // лента очищена `/clear`: пустая лента показывает подсказку, а не пустоту
  const [cleared, setCleared] = useState(false);
  const store = useMemo(
    () => new SessionStore({ client, sessionId, workdir }),
    [client, sessionId, workdir],
  );
  // не весь снимок: дельта текста не должна перерисовывать оболочку (ленту читает
  // `SessionTranscript`)
  const view = useSessionSelector(store, shellSlice, sameShellSlice);
  const queue = useMemo(() => new TuiQueue(client, sessionId), [client, sessionId]);
  const queueView = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const sessions = useMemo(() => new SessionsStore({ client, workdir }), [client, workdir]);
  useEffect(() => () => sessions.dispose(), [sessions]);
  const sessionsView = useSessions(sessions);
  const shared = useCommands(client, workdir);
  const local = localServer(client.baseUrl);
  const [closed] = useState(() => hasModelPolicy(props.env));
  const [offline, setOffline] = useState<boolean | null>(null);
  const [channels, setChannels] = useState(false);
  useEffect(() => {
    if (!local || closed || offline !== false) return;
    let current = true;
    // Только локальный статус, без проверки токена, модели и фонового опроса.
    void client.channels().then(
      (status) => {
        if (current) setChannels(status.state !== "closed");
      },
      () => {
        if (current) setChannels(false);
      },
    );
    return () => {
      current = false;
    };
  }, [client, local, closed, offline]);
  const language =
    props.language || props.env.LC_ALL || props.env.LC_MESSAGES || props.env.LANG || "";
  const commands = useMemo(() => {
    const all = local
      ? terminalCommands(
          shared,
          !closed && offline === false && channels,
          !/^(en\b|en_|english)/i.test(language),
        )
      : shared;
    return [...all.filter((c) => c.name !== "/queue"), QUEUE_COMMAND];
  }, [shared, channels, local, closed, offline, language]);

  // `null` — сайдбар по ширине терминала; Ctrl+B ставит явный выбор
  const [sidebarChoice, setSidebarChoice] = useState<boolean | null>(null);
  const [focus, setFocus] = useState<"input" | "sidebar">("input");
  const [modals, setModals] = useState<ReadonlyArray<{ key: string; node: ReactNode }>>([]);
  const deciding = useRef<SessionView["approvals"][number] | null>(null);
  const [sending, setSending] = useState<SessionView["approvals"][number] | null>(null);
  const [lines, setLines] = useState(0);
  const [status, setStatus] = useState<StatusFields>({
    sessionId,
    access: null,
    provider: props.provider,
    model: props.model ?? "",
    plan: false,
    usageSummary: "",
    pinned: 0,
    undoDepth: 0,
  });

  const input = useRef<ChatInputHandle>(null);
  // свежие пропсы для контроллера (создан один раз) и клавиш: поздняя смена `onExit` и т. п.
  const latestProps = useRef(props);
  latestProps.current = props;
  const busy = view.busy || lines > 0;
  const access = status.sessionId === sessionId ? status.access : null;
  const live = useRef({ store, queue, sessionId, access, busy, commands, sessionsView });
  live.current = { store, queue, sessionId, access, busy, commands, sessionsView };

  // контроллер команд и хода: один на приложение, состояние читает из `live`
  const [chat] = useState<ChatController>(() =>
    createChatController({
      client,
      workdir,
      env: props.env,
      darkTerminal: props.darkTerminal,
      themeChoice: props.themeChoice,
      closed,
      setOffline,
      setChannels,
      onProject: props.onProject,
      live: () => live.current,
      input: () => input.current,
      toast: (text, opts) => toasts.push(text, opts),
      setLines,
      setModals,
      setStatus,
      onTheme: props.onTheme,
      openSession: (id, checkBusy) => actions.current.openSession(id, checkBusy),
      newSession: (checkBusy) => actions.current.newSession(checkBusy),
      refreshSessions: () => sessions.refresh(),
      hideBanner: () => {
        setBanner(false);
        setCleared(true);
      },
      exit: (code) => latestProps.current.onExit?.(code),
    }),
  );

  const poller = useMemo(
    () =>
      new AgentsPoller({
        agents: () => client.agents(),
        openSessionId: () => live.current.sessionId,
        isBusy: () => chat.isBusy(),
        sessionsRunning: () => live.current.sessionsView.anyRunning,
        toast: (text, level) => toasts.push(text, { level }),
        refreshSessions: () => sessions.refresh(),
        reloadHistory: () => chat.reloadHistory(live.current.store, true),
        watch: () => live.current.store.startWatching(),
      }),
    [client, sessions, toasts, chat],
  );
  chat.setPoller(poller);
  useEffect(() => {
    const abort = new AbortController();
    let detached = false;
    void queue.watch(
      abort.signal,
      (running, missed) => {
        if (live.current.store !== store || store.getSnapshot().busy) return;
        if (running) {
          detached = true;
          store.startWatching();
          poller.arm();
        } else if (detached || missed) {
          detached = false;
          void chat.reloadHistory(store);
          void sessions.refresh();
        }
      },
      (value) => {
        const level = parseAccess(value);
        if (!level || live.current.store !== store) return;
        setStatus((prev) =>
          prev.sessionId === store.sessionId && prev.access !== level
            ? { ...prev, access: level }
            : prev,
        );
      },
    );
    return () => abort.abort();
  }, [queue, store, chat, poller, sessions]);
  useEffect(() => {
    const id = setInterval(() => void poller.tick(), props.pollMs ?? POLL_MS);
    return () => clearInterval(id);
  }, [poller, props.pollMs]);

  // открытие сессии: история, строка статуса, наблюдение вне хода (R6); старое хранилище — dispose
  useEffect(() => {
    void (async () => {
      await chat.openHistory(store);
      store.startWatching();
    })();
    return () => store.dispose();
  }, [store, chat]);

  // необработанные ошибки процесса — тостами (запуск ставит `openConsoleOnError: false`)
  const errors = props.errors;
  useEffect(
    () => errors?.subscribe((text) => toasts.push(text, { level: "error" })),
    [errors, toasts],
  );

  // предупреждения тем — тостами после монтирования (R3)
  const warnings = props.themeWarnings;
  useEffect(() => {
    for (const w of warnings ?? []) toasts.push(w, { level: "warn" });
  }, [warnings, toasts]);

  // ошибки списка сессий — тостом (Python показывал их в сайдбаре)
  const shownError = useRef<string | null>(null);
  useEffect(() => {
    const error = sessionsView.error;
    if (error !== null && error !== shownError.current) toasts.push(error, { level: "error" });
    shownError.current = error;
  }, [sessionsView.error, toasts]);

  /** Открыть сессию (Python `_open_thread`); во время хода — отказ тостом. */
  function openSession(id: string, checkBusy = true): void {
    if (checkBusy && chat.isBusy()) {
      toasts.push(SWITCH_REFUSAL);
      return;
    }
    setFocus("input");
    setCleared(false);
    if (id === live.current.sessionId) {
      // та же сессия — только перечитать (Python перечитывает всегда)
      live.current.store.stopWatching();
      void chat.reloadHistory().then(() => live.current.store.startWatching());
      return;
    }
    setBanner(false);
    setSessionId(id);
  }

  /** Новая сессия в папке (Ctrl+N, «+ новая сессия», `/new`). */
  async function newSession(checkBusy = true): Promise<void> {
    if (checkBusy && chat.isBusy()) {
      toasts.push(SWITCH_REFUSAL);
      return;
    }
    let id: string;
    try {
      id = await client.createSession(workdir);
    } catch (err) {
      toasts.push(err instanceof ServerError ? readable(err) : String(err), { level: "error" });
      return;
    }
    openSession(id, false);
  }

  // контроллер зовёт действия последнего рендера, а не первого
  const actions = useRef({ openSession, newSession });
  actions.current = { openSession, newSession };

  const lastCtrlC = useRef(Number.NEGATIVE_INFINITY);
  const fitsSidebar = width >= SIDEBAR_WIDTH + CHAT_MIN_WIDTH;
  const showSidebar = (sidebarChoice ?? width >= SIDEBAR_AUTO_WIDTH) && fitsSidebar;
  const sidebarFocused = focus === "sidebar" && showSidebar;
  const latestKeys = useRef({ showSidebar, sidebarFocused });
  latestKeys.current = { showSidebar, sidebarFocused };

  // сайдбар спрятался (узкий терминал, Ctrl+B) — фокус в поле ввода
  useEffect(() => {
    if (!showSidebar) setFocus("input");
  }, [showSidebar]);

  // стабильные обработчики для панелей под `memo`: свежие действия берутся из ref
  const onSelectSession = useCallback((id: string) => actions.current.openSession(id), []);
  const onNewSession = useCallback(() => void actions.current.newSession(), []);
  const onSubmit = useCallback((text: string, now?: boolean) => chat.submit(text, now), [chat]);
  const onCancel = useCallback(() => void chat.cancel(), [chat]);
  const onRefused = useCallback((text: string) => toasts.push(text, { level: "warn" }), [toasts]);

  useKeyboard((key) => {
    const { showSidebar: shown, sidebarFocused: inSidebar } = latestKeys.current;
    if (key.ctrl && !key.meta) {
      switch (key.name) {
        case "c": {
          key.preventDefault();
          const now = (latestProps.current.now ?? performance.now.bind(performance))();
          if (now - lastCtrlC.current < CTRL_C_WINDOW_MS) {
            latestProps.current.onExit?.(EXIT_INTERRUPTED);
            return;
          }
          lastCtrlC.current = now;
          if (chat.isBusy() || queue.getSnapshot().running) void chat.cancel();
          else toasts.push(EXIT_HINT, { timeoutMs: 3_000 });
          return;
        }
        case "q":
          key.preventDefault();
          latestProps.current.onExit?.(0);
          return;
        case "b":
          key.preventDefault();
          setSidebarChoice(!shown);
          if (inSidebar) setFocus("input");
          return;
        case "n":
          key.preventDefault();
          void newSession();
          return;
        case "g":
          key.preventDefault();
          void chat.sendBackgroundFromInput();
          return;
        default:
          return;
      }
    }
    if (key.meta) return;
    if (key.name === "escape") {
      // поле ввода отменяет ход само (обработчики глобальные идут раньше поля): здесь — только
      // когда фокус на сайдбаре; `preventDefault` не нужен
      if (inSidebar && (chat.isBusy() || queue.getSnapshot().running)) void chat.cancel();
      return;
    }
    if (key.name === "tab") {
      if (inSidebar) {
        key.preventDefault();
        setFocus("input");
        return;
      }
      if (!shown) return;
      // Tab в поле подставляет команду из открытого списка (поле зовёт `preventDefault`);
      // поле разбирает клавишу после глобальных обработчиков, поэтому решение — после него
      queueMicrotask(() => {
        if (!key.defaultPrevented) setFocus("sidebar");
      });
    }
  });

  const approval = view.approvals[0];
  // Повторный call_id возможен даже внутри одного хода. Черновик живёт ровно один запрос.
  const approvalKey = useMemo(() => approval && crypto.randomUUID(), [approval]);
  const showWorking =
    queueView.running &&
    !view.busy &&
    !approval &&
    !(
      showSidebar &&
      sessionsView.groups.some((group) =>
        group.rows.some((row) => row.id === sessionId && row.running),
      )
    );
  const layer: ReactNode[] = modals.map((m) => <Fragment key={m.key}>{m.node}</Fragment>);
  if (approval !== undefined) {
    layer.push(
      <ApprovalModal
        key={approvalKey}
        request={approval}
        sending={sending === approval}
        onDecide={(decision) => {
          if (
            live.current.store !== store ||
            deciding.current === approval ||
            !store.getSnapshot().approvals.includes(approval)
          )
            return;
          deciding.current = approval;
          setSending(approval);
          void store.decide(approval.call_id, decision).finally(() => {
            if (deciding.current !== approval) return;
            deciding.current = null;
            setSending(null);
          });
        }}
      />,
    );
  }

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={color.bg}>
      <box flexDirection="row" flexGrow={1} minHeight={0}>
        {showSidebar ? (
          <SessionsSidebar
            store={sessions}
            workdir={workdir}
            currentId={sessionId}
            focused={sidebarFocused && modals.length === 0 && approval === undefined}
            onSelect={onSelectSession}
            onNew={onNewSession}
          />
        ) : null}
        <box
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          minWidth={CHAT_MIN_WIDTH}
          backgroundColor={color.bg}
        >
          <SessionTranscript key={sessionId} store={store} banner={banner} cleared={cleared} />
          <ChatInput
            queue={queueView.queue}
            running={view.busy || queueView.running}
            showWorking={showWorking}
            width={showSidebar ? width - SIDEBAR_WIDTH : width}
            workdir={workdir}
            commands={commands}
            busy={busy}
            focused={!sidebarFocused && modals.length === 0 && approval === undefined}
            planMode={status.plan}
            onSubmit={onSubmit}
            onCancel={onCancel}
            onRefused={onRefused}
            handleRef={input}
          />
          <StatusBar
            access={access}
            model={status.model}
            provider={status.provider}
            costUsd={view.cost ?? 0}
            usageSummary={status.usageSummary}
            contextFile={null}
            planMode={status.plan}
            undoDepth={status.undoDepth}
            pinned={status.pinned}
          />
        </box>
      </box>
      <Footer />
      <Toasts store={toasts} />
      <ModalLayer>{layer}</ModalLayer>
    </box>
  );
}
