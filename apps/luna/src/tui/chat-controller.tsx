/**
 * Управляющая часть панели чата (перенос `ChatPane` из `PY/luna/tui/chat.py`): отправка строки,
 * slash-команды и их эффекты, модалки выбора/подтверждения/темы/ключа, отправка в фон, отмена
 * хода, перечитывание истории и строки статуса.
 *
 * Контроллер один на приложение; текущие сессию, хранилище и команды он каждый раз берёт из
 * `live()`, поэтому долгие сценарии (команда с модалкой) не держат устаревшее состояние.
 */
import { type CommandResultWire, type LunaClient, ServerError } from "@luna/client";
import { type AccessLevel, parseAccess } from "@luna/core";
import type { CommandInfo } from "@luna/protocol";
import type { SendTurnOptions, SessionStore, SessionsView } from "@luna/react";
import { readable } from "@luna/react";
import type { ReactNode } from "react";
import { resumedAccessNotice } from "../access.ts";
import type { Env } from "../commands/base.ts";
import { GROUP_HEADER } from "../commands/base.ts";
import { channelLine, isManagement, type ManagementName } from "../commands/management.ts";
import { loadThemes, resolveTheme, type ThemeSpec } from "../ui/themes/index.ts";
import type { AgentsPoller } from "./agents-poll.ts";
import {
  commandToastBody,
  helpMarkdown,
  helpToastBody,
  needKeyText,
  readEffects,
  splitCommand,
} from "./command-effects.ts";
import { allowedWhileBusy, BUSY_REFUSAL, type ChatInputHandle } from "./input.tsx";
import { type Host, localServer, UserIssue } from "./management/host.ts";
import { AccessModal, type ChoiceItem, ChoiceModal, ThemeModal } from "./modals/choice.tsx";
import { ConfirmModal } from "./modals/confirm.tsx";
import { KeyModal, type KeyNeed } from "./modals/key.tsx";
import { FieldModal, ReviewModal } from "./modals/management.tsx";
import { QueueModal } from "./modals/queue.tsx";
import { QUEUE_MODES, queueError, queueSend, type TuiQueue } from "./queue.ts";
import type { ToastOptions } from "./toasts.tsx";

/** Тексты Python дословно. */
export const LOADING_REFUSAL = "История обновляется, повторите через секунду.";
export const BACKGROUND_EMPTY = "Введите задачу, затем Ctrl+G.";
export const BACKGROUND_SENT = "отправлено в фон — результат придёт уведомлением (/agents)";
export const BACKGROUND_USAGE = "/background <задача>";
const CHANNEL_USAGE = "Откройте /channels без аргументов. Ввод токена только в скрытом поле.";
export const KEY_CANCELLED = "ввод ключа отменён";

/** Строка статуса с сервера. */
export interface StatusFields {
  sessionId: string;
  access: AccessLevel | null;
  provider: string;
  model: string;
  plan: boolean;
  usageSummary: string;
  pinned: number;
  undoDepth: number;
}

/** Текущее состояние приложения, которое читает контроллер. */
export interface LiveState {
  store: SessionStore;
  queue?: TuiQueue;
  sessionId: string;
  access?: AccessLevel | null;
  /** Идёт ход (снимок хранилища). */
  busy: boolean;
  commands: readonly CommandInfo[];
  sessionsView: SessionsView;
}

export interface ChatControllerDeps {
  client: LunaClient;
  workdir: string;
  env: Env;
  darkTerminal: boolean;
  themeChoice: string;
  closed?: boolean;
  setChannels?(visible: boolean): void;
  setOffline?(offline: boolean): void;
  onProject?(workdir: string, sessionId: string, themeChoice: string): void;
  live(): LiveState;
  input(): ChatInputHandle | null;
  toast(text: string, opts?: ToastOptions): void;
  /** Число строк, держащих панель занятой (для перерисовки `busy`). */
  setLines(update: (n: number) => number): void;
  setModals(
    update: (
      modals: ReadonlyArray<{ key: string; node: ReactNode }>,
    ) => ReadonlyArray<{ key: string; node: ReactNode }>,
  ): void;
  setStatus(status: StatusFields): void;
  onTheme(spec: ThemeSpec): void;
  openSession(id: string, checkBusy: boolean): void;
  newSession(checkBusy: boolean): Promise<void>;
  refreshSessions(): Promise<void>;
  /** Убрать баннер (`/clear` чистит ленту целиком, с баннером). */
  hideBanner(): void;
  exit(code: number): void;
}

export type ChatController = ReturnType<typeof createChatController>;

/** Текст ошибки для ленты и тостов: `ServerError` — по-русски (Python `readable`). */
function errorText(err: unknown): string {
  if (err instanceof ServerError) return readable(err);
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function createChatController(deps: ChatControllerDeps) {
  const { client, workdir } = deps;
  let offline = true;
  let managing = false;
  let profile: { sessionId: string; reviewId: string | null } | undefined;
  const expected = (store: SessionStore) =>
    profile?.sessionId === store.sessionId ? profile.reviewId : undefined;
  function network(value: boolean) {
    offline = value;
    deps.setOffline?.(value);
    if (value) deps.setChannels?.(false);
  }
  /** Строк, держащих панель занятой; счётчик синхронный (Python ставит `busy` до воркера). */
  let lines = 0;
  /** Идёт перечитывание истории (Python `loading_history`). */
  let loadingHistory = false;
  /** Выбранная тема (`auto` или id); меняется и просмотром в выборе темы, как в Python. */
  let themeChoice = deps.themeChoice;
  /** Эффект `theme` применён (`_pick_theme` иначе возвращает прежнюю тему). */
  let themeApplied = false;
  let poller: AgentsPoller | null = null;
  let modalSeq = 0;

  const isBusy = (): boolean => lines > 0 || deps.live().busy;

  /** Показать модалку и дождаться ответа (Python `push_screen_wait`). */
  function ask<T>(render: (done: (value: T) => void) => ReactNode): Promise<T> {
    return new Promise<T>((resolve) => {
      modalSeq += 1;
      const key = `modal-${modalSeq}`;
      let answered = false;
      const done = (value: T): void => {
        if (answered) return;
        answered = true;
        deps.setModals((modals) => modals.filter((m) => m.key !== key));
        resolve(value);
      };
      deps.setModals((modals) => [...modals, { key, node: render(done) }]);
    });
  }

  /** Применить тему по выбору (`auto` — по фону этого терминала), Python `apply_theme_choice`. */
  function applyTheme(choice: string): void {
    const { theme } = resolveTheme(choice, { darkTerminal: deps.darkTerminal, env: deps.env });
    deps.onTheme(theme);
    themeChoice = choice;
  }

  /** Перечитать строку статуса открытой сессии (Python `refresh_state`). */
  async function refreshState(): Promise<Record<string, unknown> | null> {
    const sid = deps.live().sessionId;
    let state: Awaited<ReturnType<LunaClient["state"]>>;
    try {
      state = await client.state(sid, workdir);
    } catch (err) {
      deps.toast(errorText(err), { level: "error" });
      return null;
    }
    if (deps.live().sessionId !== sid) return null;
    network(state.offline !== false);
    profile = { sessionId: sid, reviewId: state.lead_profile?.reviewId ?? null };
    deps.setStatus({
      sessionId: sid,
      access: parseAccess(state.access),
      provider: str(state.provider),
      model: str(state.model),
      plan: Boolean(state.plan),
      usageSummary: str(state.usage_summary),
      pinned: Array.isArray(state.pinned) ? state.pinned.length : 0,
      undoDepth: typeof state.undo_depth === "number" ? state.undo_depth : 0,
    });
    return state;
  }

  /**
   * Открытие сессии: история, строка статуса и напоминание об автоматических разрешениях —
   * уровень сохраняется в сессии, и продолжение не должно молча работать с ним.
   */
  async function openHistory(store: SessionStore): Promise<void> {
    await store.loadHistory();
    const state = await refreshState();
    if (state?.running && deps.live().store === store) poller?.followDetached(store.sessionId);
    const notice = state === null ? null : resumedAccessNotice(state.access);
    if (notice !== null && deps.live().store === store) {
      store.append({ kind: "notice", level: notice.level, text: notice.text });
    }
  }

  /**
   * Перечитать историю и строку статуса. `guard` — перечитывание по опросу: отправка в это
   * время отказывается (Python `loading_history`).
   */
  async function reloadHistory(store = deps.live().store, guard = false): Promise<void> {
    if (guard) loadingHistory = true;
    try {
      await store.loadHistory();
    } finally {
      if (guard) loadingHistory = false;
    }
    await refreshState();
  }

  async function showQueue(modeOnly = false): Promise<void> {
    const queue = deps.live().queue;
    if (!queue) return;
    try {
      await queue.refresh();
      if (queue !== deps.live().queue) return;
      await ask<void>((done) => (
        <QueueModal
          store={queue}
          modeOnly={modeOnly}
          onClose={(notice) => {
            done();
            if (notice) deps.toast(notice, { timeoutMs: 3000 });
          }}
        />
      ));
      if (queue === deps.live().queue) poller?.arm();
    } catch (err) {
      deps.toast(queueError(err), { level: "error" });
    }
  }

  /** Ход без очереди по-прежнему идёт через /messages. Только отказ session_busy допускает перенос. */
  async function send(
    store: SessionStore,
    text: string,
    opts: SendTurnOptions = {},
    enqueue = false,
    now = false,
  ): Promise<void> {
    const queue = deps.live().queue;
    const expectedProfile = expected(store);
    const options: SendTurnOptions = {
      ...opts,
      returnBusy: !!queue,
      ...(expectedProfile === undefined ? {} : { expectedProfile }),
    };
    const request = { workdir, ...options };
    const expectedMode = queue?.getSnapshot().queue?.mode;
    const retry = queue?.retry(text, request, now);
    if (!queue || (!enqueue && !retry)) {
      const before = queue?.runRevision ?? 0;
      const result = await store.send(text, options);
      if (deps.live().store !== store) return;
      // Пока открыт поток /messages, перечитывать ленту нельзя. За это время
      // сервер мог перейти от нашего хода к следующему и даже закончить его.
      if (queue && queue.runRevision > before + 1) {
        if (queue.getSnapshot().running) poller?.followDetached(store.sessionId);
        else await store.loadHistory();
      }
      if (
        !queue ||
        result?.status !== "rejected" ||
        result.error?.status !== 409 ||
        result.error.code !== "session_busy"
      ) {
        await Promise.all([refreshState(), deps.refreshSessions()]);
        return;
      }
    }
    try {
      await queue.change(
        retry ?? {
          ...queueSend(text, request, now),
          ...(!now && expectedMode ? { expectedMode } : {}),
        },
      );
      if (deps.live().store !== store) return;
      // QueueHint уже отражает состояние. Всплывающая копия перекрывала быстрые ответы.
      poller?.arm();
    } catch (err) {
      if (deps.live().store !== store) return;
      const field = deps.input();
      if (field && !field.text()) field.setText(text);
      else store.append({ kind: "notice", level: "error", text: `Не отправлено · ${text}` });
      deps.toast(queueError(err), { level: "error" });
      if (err instanceof ServerError && err.status === 409) await refreshState();
    }
  }

  /** Запустить `text` в фоне в этой сессии (Python `send_background`). */
  async function sendBackground(store: SessionStore, text: string): Promise<void> {
    if (channelLine(text)) return deps.toast(CHANNEL_USAGE, { level: "warn" });
    if (expected(store) === undefined) await refreshState();
    if (deps.live().store !== store) return;
    const expectedProfile = expected(store);
    if (expectedProfile === undefined) {
      deps.toast(LOADING_REFUSAL, { level: "warn" });
      return;
    }
    try {
      await client.background(store.sessionId, text, workdir, { expectedProfile });
    } catch (err) {
      store.append({ kind: "notice", level: "error", text: errorText(err) });
      return;
    }
    store.append({ kind: "user", text });
    store.append({ kind: "notice", level: "dim", text: BACKGROUND_SENT });
    poller?.arm();
    await deps.refreshSessions();
  }

  /** Выбор прошлой сессии (`/sessions`, `/resume`); с аргументом — сразу эта сессия. */
  async function pickSession(arg: string): Promise<void> {
    if (arg) {
      deps.openSession(arg, false);
      return;
    }
    const items: ChoiceItem[] = [];
    for (const group of deps.live().sessionsView.groups) {
      items.push({ value: GROUP_HEADER, label: group.label });
      for (const row of group.rows)
        items.push({ value: row.id, label: `${row.title}  ${row.time}` });
    }
    const current = deps.live().sessionId;
    const picked = await ask<string | null>((done) => (
      <ChoiceModal title="Сессии" items={items} current={current} onPick={done} />
    ));
    if (picked !== null) deps.openSession(picked, false);
  }

  /** Выбор темы с живым просмотром; Enter сохраняет через `/theme <id>`, Esc — прежняя тема. */
  async function pickTheme(store: SessionStore): Promise<void> {
    const original = themeChoice;
    const themes = loadThemes(deps.env).themes;
    const picked = await ask<string | null>((done) => (
      <ThemeModal
        current={original}
        themes={themes}
        darkTerminal={deps.darkTerminal}
        onPreview={applyTheme}
        onPick={done}
      />
    ));
    if (picked === null) return;
    themeApplied = false;
    await runCommand(store, `/theme ${picked}`, false);
    // не сохранилось (ошибка сервера или отказ): просмотр отменяется
    if (!themeApplied) applyTheme(original);
  }

  /** Спросить недостающий ключ, сохранить его и повторить переключение (Python `_collect_key`). */
  async function collectKey(store: SessionStore, need: KeyNeed, modelLine?: string): Promise<void> {
    const { provider } = need;
    const saved = await ask<boolean>((done) => (
      <KeyModal
        need={need}
        save={async (key) => {
          // ключ — только в тело запроса: ни в строку команды, ни в ленту, ни в состояние
          await client.setKey(provider, key, workdir);
        }}
        onDone={done}
      />
    ));
    if (!saved) {
      store.append({ kind: "notice", level: "dim", text: KEY_CANCELLED });
      return;
    }
    let result: CommandResultWire;
    try {
      result = await client.runCommand(
        store.sessionId,
        modelLine ?? `/provider ${provider}`,
        workdir,
        expected(store),
      );
    } catch (err) {
      deps.toast(`Ключ сохранён. ${errorText(err)}`, { level: "warn" });
      return;
    }
    deps.toast(
      result.effects.provider === provider
        ? `Ключ сохранён, провайдер → ${provider}`
        : "Ключ сохранён",
    );
    await renderResult(store, result);
  }

  /** Показать ответ команды и выполнить её эффекты (Python `_render_command_result`). */
  async function renderResult(
    store: SessionStore,
    result: CommandResultWire,
    modelLine?: string,
  ): Promise<void> {
    const fx = readEffects(result.effects);
    if (fx.theme !== null) {
      // сервер сохранил выбор; рисует его этот процесс (для «auto» — по своему терминалу)
      applyTheme(fx.theme);
      themeApplied = true;
    }
    const notices = fx.needKey
      ? [{ level: "dim" as const, text: needKeyText(fx.needKey.provider) }]
      : result.notices;
    for (const n of notices) store.append({ kind: "notice", level: n.level, text: n.text });
    if (result.text) store.append({ kind: "system", text: result.text });
    if (fx.pickTheme) {
      await pickTheme(store);
    } else if (result.choice) {
      const { title, options, resubmit } = result.choice;
      const items = options.map(([value, label]) => ({ value, label }));
      const current = parseAccess(result.choice.current) ?? deps.live().access ?? null;
      const picked = await ask<string | null>((done) =>
        resubmit === "/access {value}" ? (
          <AccessModal current={current} items={items} onPick={done} />
        ) : (
          <ChoiceModal title={title} items={items} onPick={done} />
        ),
      );
      if (picked !== null) await runCommand(store, resubmit.replaceAll("{value}", picked), false);
    } else if (result.confirm) {
      const { question, resubmit, cancelled } = result.confirm;
      const yes = await ask<boolean>((done) => (
        <ConfirmModal question={question} onAnswer={done} />
      ));
      if (yes) await runCommand(store, resubmit, false);
      else store.append({ kind: "notice", level: "dim", text: cancelled });
    } else if (result.prompt) {
      // строка команды уже показана: промпт не повторяется сообщением пользователя
      await send(store, result.prompt, { echo: false, reloadAfter: fx.reloadAfterTurn });
    }
    if (fx.needKey) {
      await collectKey(store, fx.needKey, modelLine);
      return;
    }
    if (fx.any) await refreshState();
    if (fx.session) {
      deps.openSession(fx.session, false);
      await deps.refreshSessions();
    }
  }

  /** Команда во время хода: ответ — тостом, лента не трогается (Python `_run_command_as_toast`). */
  async function commandAsToast(store: SessionStore, line: string): Promise<void> {
    if (splitCommand(line).name === "/help") {
      deps.toast(helpToastBody(deps.live().commands), { title: "/help", timeoutMs: 15_000 });
      return;
    }
    let result: CommandResultWire;
    try {
      result = await client.runCommand(store.sessionId, line, workdir, expected(store));
    } catch (err) {
      deps.toast(errorText(err), { title: line, level: "error" });
      return;
    }
    if (result.confirm && splitCommand(line).name === "/access") {
      deps.toast("Чтобы подтвердить полный доступ, повторите /access после ответа.", {
        level: "warn",
      });
      return;
    }
    deps.toast(commandToastBody(result), { title: line, timeoutMs: 10_000 });
    if (result.effects.access !== undefined) await refreshState();
  }

  async function manage(
    store: SessionStore,
    name: ManagementName,
    midTurn: boolean,
  ): Promise<void> {
    if (managing) return;
    if (!localServer(client.baseUrl)) {
      deps.toast("Управление доступно только через локальный сервер.", { level: "warn" });
      return;
    }
    const queueMode = deps.live().queue?.getSnapshot().queue?.mode;
    const host: Host = {
      client,
      workdir,
      env: deps.env,
      sessionId: store.sessionId,
      access: deps.live().access ?? null,
      offline,
      closed:
        !!deps.closed ||
        (name === "/planner" && !deps.live().commands.some((c) => c.name === "/channels")),
      pick: (title, options, current) =>
        ask<string | null>((done) => (
          <ChoiceModal
            title={title}
            items={options.map(([value, label]) => ({ value, label }))}
            {...(current ? { current } : {})}
            onPick={done}
          />
        )),
      input: (title, initial = "", hint = "") =>
        ask<string | null>((done) => (
          <FieldModal title={title} initial={initial} hint={hint} onDone={done} />
        )),
      secret: (provider, save, telegram = false) =>
        ask<boolean>((done) => (
          <KeyModal need={{ provider }} telegram={telegram} save={save} onDone={done} />
        )),
      review: (title, body, action) =>
        ask<boolean>((done) => (
          <ReviewModal title={title} body={body} {...(action ? { action } : {})} onDone={done} />
        )),
      notice: (text) => deps.toast(text),
      open: (path, id) => {
        if (midTurn || deps.live().store !== store) {
          deps.toast("Дождитесь конца ответа или откройте задачу в другом терминале.", {
            level: "warn",
          });
          return;
        }
        poller?.arm();
        if (path === workdir) deps.openSession(id, false);
        else deps.onProject?.(path, id, themeChoice);
      },
      command: (line) => runCommand(store, line, false),
      queueMode: () => showQueue(true),
      ...(queueMode ? { queueModeLabel: QUEUE_MODES[queueMode] } : {}),
      refresh: refreshState,
      setOffline: network,
      setChannels: (visible) => deps.setChannels?.(visible),
    };
    managing = true;
    try {
      const { runManagement } = await import("./management/index.ts");
      await runManagement(host, name);
    } catch (error) {
      const text =
        error instanceof UserIssue
          ? error.message
          : "Не удалось выполнить действие. Обновите данные и повторите выбор.";
      deps.toast(text, { level: "error" });
    } finally {
      managing = false;
    }
  }

  /** Slash-команда: команды клиента здесь, остальные — на сервере (Python `_run_command`). */
  async function runCommand(store: SessionStore, line: string, midTurn: boolean): Promise<void> {
    const { name, arg } = splitCommand(line);
    if (name === "/queue") {
      if (arg.trim()) deps.toast("Откройте /queue без аргументов.", { level: "warn" });
      else await showQueue();
      return;
    }
    if (isManagement(name)) {
      if (arg.trim()) deps.toast(`Откройте ${name} без аргументов.`, { level: "warn" });
      else await manage(store, name, midTurn);
      return;
    }
    if (name === "/exit" || name === "/quit") {
      deps.exit(0);
      return;
    }
    if (midTurn) {
      await commandAsToast(store, line);
      return;
    }
    if (name === "/clear") {
      store.clear();
      deps.hideBanner();
      return;
    }
    if (name === "/background") {
      const task = arg.trim();
      if (task) await sendBackground(store, task);
      else store.append({ kind: "notice", level: "warn", text: BACKGROUND_USAGE });
      return;
    }
    store.append({ kind: "user", text: line });
    if (name === "/help") {
      store.append({ kind: "system", text: helpMarkdown(deps.live().commands) });
    } else if (name === "/new") {
      await deps.newSession(false);
    } else if (name === "/sessions" || name === "/resume") {
      await pickSession(arg.trim());
    } else {
      let result: CommandResultWire;
      try {
        result = await client.runCommand(store.sessionId, line, workdir, expected(store));
      } catch (err) {
        store.append({ kind: "notice", level: "error", text: errorText(err) });
        return;
      }
      await renderResult(store, result, name === "/model" ? line : undefined);
    }
  }

  /** Строка целиком; неожиданная ошибка — в ленту, а не в никуда (Python `_run_line`). */
  async function runLine(
    content: string,
    ownsBusy: boolean,
    midTurn: boolean,
    now: boolean,
  ): Promise<void> {
    const store = deps.live().store;
    if (ownsBusy) {
      lines += 1;
      deps.setLines((n) => n + 1);
    }
    try {
      if (content.startsWith("/")) await runCommand(store, content, midTurn);
      else await send(store, content, {}, midTurn, now);
    } catch (err) {
      store.append({ kind: "notice", level: "error", text: errorText(err) });
    } finally {
      if (ownsBusy) {
        lines -= 1;
        deps.setLines((n) => n - 1);
      }
    }
  }

  return {
    isBusy,
    reloadHistory,
    openHistory,
    refreshState,
    setPoller(next: AgentsPoller): void {
      poller = next;
    },

    /** Отправленная строка поля (Python `on_input_submitted` после проверок поля). */
    submit(content: string, now = false): void {
      if (channelLine(content)) {
        if (content.trim().toLowerCase() !== "/channels") {
          deps.toast(CHANNEL_USAGE, { level: "warn" });
          return;
        }
        content = "/channels";
      }
      const command = content.startsWith("/");
      const name = command ? splitCommand(content).name : "";
      const queued = !command && !!deps.live().queue?.active;
      if (loadingHistory && !queued && name !== "/queue") {
        // перечитывание стёрло бы отправленное: текст возвращается в поле
        deps.toast(LOADING_REFUSAL, { level: "warn" });
        deps.input()?.setText(content);
        return;
      }
      const light = allowedWhileBusy(content, deps.live().commands);
      if (isBusy() && !light) {
        // синхронно, до любого await: быстрый второй Enter не проскочит (Python ставит `busy`
        // до воркера)
        deps.toast(BUSY_REFUSAL, { level: "warn" });
        return;
      }
      const midTurn = isBusy() || queued;
      void runLine(
        content,
        !command || !light || (!midTurn && (isManagement(name) || name === "/queue")),
        midTurn,
        now,
      );
    },

    /** Esc / Ctrl+C: отменить идущий ход (Python `action_cancel_turn`). */
    async cancel(): Promise<void> {
      const { store, queue } = deps.live();
      const runId = queue?.activeRunId;
      // У хода из очереди нет потока store.send. Останавливаем только увиденный запуск.
      if (!runId) {
        if (queue?.getSnapshot().running && !store.getSnapshot().busy) {
          deps.toast("Остановите задачу через /stop.", { level: "warn" });
          return;
        }
        return store.cancel();
      }
      try {
        const cancelled = await client.cancel(store.sessionId, runId);
        if (!cancelled && deps.live().store === store) deps.toast("Ход уже завершён.");
      } catch (error) {
        if (deps.live().store === store) deps.toast(errorText(error), { level: "error" });
      }
    },

    /** Ctrl+G: текст поля — в фон этой сессии (Python `action_send_background`). */
    async sendBackgroundFromInput(): Promise<void> {
      const field = deps.input();
      const text = (field?.text() ?? "").trim();
      if (!text) {
        deps.toast(BACKGROUND_EMPTY, { level: "warn" });
        return;
      }
      if (channelLine(text)) {
        field?.setText("");
        deps.toast(CHANNEL_USAGE, { level: "warn" });
        return;
      }
      if (isBusy()) {
        deps.toast(BUSY_REFUSAL, { level: "warn" });
        return;
      }
      field?.setText("");
      await sendBackground(deps.live().store, text);
    },
  };
}
