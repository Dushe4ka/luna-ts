/**
 * Типы slash-команд, не зависящие от транспорта (порт `PY/luna/commands/base.py`).
 *
 * Обработчик ничего не печатает и ничего не читает: он возвращает {@link CommandResult}.
 * Сервер отдаёт его JSON-ом, клиенты (TUI) рисуют его сами. Вопрос пользователю (выбор или
 * да/нет) — это `choice` / `confirm`, ответ на который — та же команда, присланная заново с
 * аргументом, поэтому ни одной поверхности не нужно хранить незаданный вопрос.
 */
import type { AccessLevel, Agent, AgentManager, PinnedFiles, Session } from "@luna/core";
import type { CommandKind, CommandResultWire } from "@luna/protocol";
import type { AgentBundle } from "../agent.ts";
import type { LunaConfig } from "../config/config.ts";
import type { SessionState } from "../session-state.ts";
import type { Notice } from "../turn/engine.ts";
import type { UserCommand } from "./usercmd.ts";

export type { CommandKind } from "@luna/protocol";

/** Окружение процесса (ключи провайдеров, пути настроек). */
export type Env = Record<string, string | undefined>;

/** Виды команд (Python `KINDS`). */
export const KINDS: readonly CommandKind[] = ["ui", "read", "mutate", "prompt"];

/** Значение варианта `Choice`, которое — заголовок группы: показывается, не выбирается. */
export const GROUP_HEADER = "";
/** С такого числа выбираемых вариантов выбор предлагает фильтр по вводу. */
// Пока не используется: сохранено для выбора с фильтром в TUI (фаза 5).
export const FILTER_FROM = 12;

/** Команды, переписывающие файлы и историю: отказ, пока идут фоновые задачи. */
export const HISTORY_COMMANDS: ReadonlySet<string> = new Set(["/undo", "/redo", "/rewind"]);

/**
 * Выбрать один вариант и прислать заново `resubmit` с `{value}`. Вариант со значением
 * {@link GROUP_HEADER} — заголовок вариантов после него.
 */
export interface Choice {
  readonly title: string;
  readonly current?: string;
  readonly options: ReadonlyArray<readonly [string, string]>;
  readonly resubmit: string;
}

/** Да/нет: на «да» прислать заново `resubmit`, на «нет» показать `cancelled`. */
export interface Confirm {
  readonly question: string;
  readonly resubmit: string;
  readonly cancelled: string;
}

/** Всё, что команда хочет показать или сделать на клиенте. */
export interface CommandResult {
  text: string;
  notices: Notice[];
  choice: Choice | null;
  confirm: Confirm | null;
  prompt: string | null;
  effects: Record<string, unknown>;
}

/** Python `CommandResult(...)`: незаданные поля — значения по умолчанию. */
export function commandResult(fields: Partial<CommandResult> = {}): CommandResult {
  return {
    text: fields.text ?? "",
    notices: fields.notices ?? [],
    choice: fields.choice ?? null,
    confirm: fields.confirm ?? null,
    prompt: fields.prompt ?? null,
    effects: fields.effects ?? {},
  };
}

/** JSON ответа `POST /sessions/{id}/command` (Python `CommandResult.to_json`). */
export function toJson(result: CommandResult): CommandResultWire {
  return {
    text: result.text,
    notices: result.notices.map((n) => ({ level: n.level, text: n.text })),
    choice: result.choice
      ? {
          title: result.choice.title,
          ...(result.choice.current !== undefined ? { current: result.choice.current } : {}),
          options: result.choice.options.map(([value, label]) => [value, label]),
          resubmit: result.choice.resubmit,
        }
      : null,
    confirm: result.confirm
      ? {
          question: result.confirm.question,
          resubmit: result.confirm.resubmit,
          cancelled: result.confirm.cancelled,
        }
      : null,
    prompt: result.prompt,
    effects: result.effects,
  };
}

/**
 * Где запомнить уровень доступа (`/access`): только эта сессия, ещё и эта папка
 * (`[access.projects]` пользовательского конфига) или по умолчанию (`[agent] access`).
 */
export type AccessScope = "session" | "project" | "always";

/** Что доступно обработчику (Python `CommandEnv`); реализации — сервер, позже TUI. */
export interface CommandEnv {
  readonly workdir: string;
  /** Окружение процесса: ключи провайдеров и пользовательский `config.toml` (Python `os.environ`). */
  readonly env: Env;
  readonly userCommands: ReadonlyMap<string, UserCommand>;
  readonly pinned: PinnedFiles;
  readonly session: Session;
  readonly state: SessionState;
  readonly bundle: AgentBundle | null;
  readonly manager: AgentManager | null;
  /** Может ли эта поверхность пересобрать агента. */
  readonly canRebuild: boolean;
  /**
   * Отмена команды (у сервера — отключение клиента, `c.req.raw.signal`): `/btw` с ней не
   * ждёт паузу rate gate (до 300 с) и запрос к модели впустую.
   */
  readonly signal?: AbortSignal;
  /** Действующий конфиг (с настройками сессии); неверный конфиг — исключение. */
  config(): LunaConfig;
  /** Текущий агент сессии (`bundle.agent`); не собран — исключение. */
  agent(): Agent;
  /** Есть ли у сессии фоновая задача в очереди или в работе. */
  liveTasks(): boolean;
  /** Режим плана; `null` — режима плана здесь нет. */
  getPlan(): boolean | null;
  /** Включить или выключить режим плана. */
  setPlan(on: boolean): void;
  /** Действующий уровень доступа сессии; `null` — уровней доступа здесь нет. */
  getAccess(): AccessLevel | null;
  /**
   * Уровень доступа этой сессии; `scope` — где ещё его запомнить. Ошибка записи конфига —
   * исключение.
   */
  setAccess(level: AccessLevel, scope: AccessScope): void;
  /**
   * Уровень, с которым начнутся новые сессии в этой папке (конфиг без уровня сессии), и его
   * источник: `project` — запись папки в `[access.projects]`, `config` — остальное
   * (`[agent] access`, окружение); конфиг не читается — `null`.
   */
  folderAccess?(): { level: AccessLevel; source: "project" | "config" } | null;
  /** Пересобрать агента; неверный конфиг — исключение. */
  rebuild(): Promise<void>;
  /** Модель для этой сессии; при сбое возвращается прежняя и бросается исключение. */
  switchModel(model: string): Promise<void>;
  /** Провайдер для этой сессии; при сбое возвращается прежний и бросается исключение. */
  switchProvider(provider: string): Promise<void>;
  /** Провайдер и модель вместе; при сбое возвращаются оба и бросается исключение. */
  switch(provider: string, model: string | null): Promise<void>;
  /**
   * Ветка сессии (`/fork`): новая сессия с копией истории и, если у этой сессии есть журнал
   * /undo, со своим журналом (Python `Session.fork` открывает его сам; ядро TS — нет).
   */
  fork(): Promise<Session>;
}

/** Обработчик команды: `arg` — текст после имени (без крайних пробелов). */
export type CommandHandler = (
  env: CommandEnv,
  arg: string,
) => CommandResult | Promise<CommandResult>;

/** Одна зарегистрированная команда. */
export interface Command {
  readonly name: string;
  readonly help: string;
  readonly kind: CommandKind;
  /** `null` — команда клиента (`ui`): видна в списке, здесь не выполняется. */
  readonly run: CommandHandler | null;
  /** Обработчик читает `env.agent()` (сервер собирает агента только для таких). */
  readonly agent: boolean;
}
