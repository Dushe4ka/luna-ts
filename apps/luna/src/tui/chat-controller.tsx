/**
 * Управляющая часть панели чата (перенос `ChatPane` из `PY/luna/tui/chat.py`): отправка строки,
 * slash-команды и их эффекты, модалки выбора/подтверждения/темы/ключа, отправка в фон, отмена
 * хода, перечитывание истории и строки статуса.
 *
 * Контроллер один на приложение; текущие сессию, хранилище и команды он каждый раз берёт из
 * `live()`, поэтому долгие сценарии (команда с модалкой) не держат устаревшее состояние.
 */
import { type CommandResultWire, type LunaClient, ServerError } from "@luna/client";
import type { CommandInfo } from "@luna/protocol";
import type { SessionStore, SessionsView } from "@luna/react";
import { readable } from "@luna/react";
import type { ReactNode } from "react";
import { resumedAccessNotice } from "../access.ts";
import type { Env } from "../commands/base.ts";
import { GROUP_HEADER } from "../commands/base.ts";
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
import { type ChoiceItem, ChoiceModal, ThemeModal } from "./modals/choice.tsx";
import { ConfirmModal } from "./modals/confirm.tsx";
import { KeyModal, type KeyNeed } from "./modals/key.tsx";
import type { ToastOptions } from "./toasts.tsx";

/** Тексты Python дословно. */
export const LOADING_REFUSAL = "История обновляется, повторите через секунду.";
export const BACKGROUND_EMPTY = "Введите задачу, затем Ctrl+G.";
export const BACKGROUND_SENT = "отправлено в фон — результат придёт уведомлением (/agents)";
export const BACKGROUND_USAGE = "/background <задача>";
export const KEY_CANCELLED = "ввод ключа отменён";

/** Строка статуса с сервера. */
export interface StatusFields {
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
  sessionId: string;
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
    let state: Record<string, unknown>;
    try {
      state = await client.state(sid, workdir);
    } catch (err) {
      deps.toast(errorText(err), { level: "error" });
      return null;
    }
    if (deps.live().sessionId !== sid) return null;
    deps.setStatus({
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
   * Открытие сессии: история, строка статуса и напоминание об уровне `auto` / `full` в ленте —
   * уровень сохраняется в сессии, и продолжение не должно молча работать с ним.
   */
  async function openHistory(store: SessionStore): Promise<void> {
    await store.loadHistory();
    const state = await refreshState();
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

  /** Ход: стримить ответ, затем строка статуса и список сессий (Python `TurnFinished`). */
  async function send(
    store: SessionStore,
    text: string,
    opts: { echo?: boolean; reloadAfter?: boolean } = {},
  ): Promise<void> {
    await store.send(text, opts);
    await Promise.all([refreshState(), deps.refreshSessions()]);
  }

  /** Запустить `text` в фоне в этой сессии (Python `send_background`). */
  async function sendBackground(store: SessionStore, text: string): Promise<void> {
    try {
      await client.background(store.sessionId, text, workdir);
    } catch (err) {
      store.append({ kind: "notice", level: "error", text: errorText(err) });
      return;
    }
    store.append({ kind: "user", text });
    store.append({ kind: "notice", level: "dim", text: BACKGROUND_SENT });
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
  async function collectKey(store: SessionStore, need: KeyNeed): Promise<void> {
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
      result = await client.runCommand(store.sessionId, `/provider ${provider}`, workdir);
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
  async function renderResult(store: SessionStore, result: CommandResultWire): Promise<void> {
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
      const picked = await ask<string | null>((done) => (
        <ChoiceModal title={title} items={items} onPick={done} />
      ));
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
      await collectKey(store, fx.needKey);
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
      result = await client.runCommand(store.sessionId, line, workdir);
    } catch (err) {
      deps.toast(errorText(err), { title: line, level: "error" });
      return;
    }
    deps.toast(commandToastBody(result), { title: line, timeoutMs: 10_000 });
  }

  /** Slash-команда: команды клиента здесь, остальные — на сервере (Python `_run_command`). */
  async function runCommand(store: SessionStore, line: string, midTurn: boolean): Promise<void> {
    const { name, arg } = splitCommand(line);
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
        result = await client.runCommand(store.sessionId, line, workdir);
      } catch (err) {
        store.append({ kind: "notice", level: "error", text: errorText(err) });
        return;
      }
      await renderResult(store, result);
    }
  }

  /** Строка целиком; неожиданная ошибка — в ленту, а не в никуда (Python `_run_line`). */
  async function runLine(content: string, ownsBusy: boolean, midTurn: boolean): Promise<void> {
    const store = deps.live().store;
    if (ownsBusy) {
      lines += 1;
      deps.setLines((n) => n + 1);
    }
    try {
      if (content.startsWith("/")) await runCommand(store, content, midTurn);
      else await send(store, content);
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
    submit(content: string): void {
      if (loadingHistory) {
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
      const midTurn = isBusy() && light;
      void runLine(content, !light, midTurn);
    },

    /** Esc / Ctrl+C: отменить идущий ход (Python `action_cancel_turn`). */
    async cancel(): Promise<void> {
      await deps.live().store.cancel();
    },

    /** Ctrl+G: текст поля — в фон этой сессии (Python `action_send_background`). */
    async sendBackgroundFromInput(): Promise<void> {
      const field = deps.input();
      const text = (field?.text() ?? "").trim();
      if (!text) {
        deps.toast(BACKGROUND_EMPTY, { level: "warn" });
        return;
      }
      if (isBusy()) {
        deps.toast(BUSY_REFUSAL, { level: "warn" });
        return;
      }
      field?.setText("");
      poller?.arm();
      await sendBackground(deps.live().store, text);
    },
  };
}
