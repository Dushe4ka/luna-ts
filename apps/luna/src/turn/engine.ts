/**
 * Pipeline хода приложения: подготовка сообщения и хуки format / diagnose / verify.
 * Перенос `PY/luna/turn/engine.py`.
 *
 * Стриминг живёт в поверхностях (REPL, SSE сервера); всё вокруг хода — здесь, один раз, как
 * хуки `luna-core`, поэтому REPL, сервер и фоновые запуски ведут себя одинаково.
 */

import {
  expandMentions,
  type HookResult,
  Hooks,
  isSpace,
  type PinnedFiles,
  renderPinned,
  Workspace,
} from "@luna/core";
import { assertNever, type ImageBlock, type TurnEvent } from "@luna/protocol";
import type { LunaConfig } from "../config/config.ts";
import * as diagnose from "./diagnose.ts";
import * as fmt from "./fmt.ts";
import { gitStatusResult, isGitRepo, type StatusFailure } from "./gitinfo.ts";
import { runVerify } from "./verify.ts";

/** Инструменты, успешный вызов которых делает ход мутирующим (после него — format/verify). */
export const MUTATING: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete",
  "execute",
]);

export type NoticeLevel = "dim" | "info" | "ok" | "warn" | "error";

/** Одна короткая строка статуса. */
export interface Notice {
  level: NoticeLevel;
  text: string;
}

/** Что `prepareTurn` отдаёт поверхности. */
export interface PreparedTurn {
  text: string;
  images: ImageBlock[];
  titleLine: string;
}

/** Состояние сессии, нужное pipeline (часть Python `SessionState`). */
export interface PipelineState {
  workdir: string;
  /** Python `thread_id`: хуки слушают только события этой сессии. */
  sessionId: string;
  pinned: PinnedFiles;
  pendingDiagnostics: string;
  mutated: boolean;
  fixupTurn: string | null;
  dirtyBefore: string[];
  /**
   * `beforeTurn` не смог прочесть состояние git репозитория: снимка нет, и format/diagnose
   * этого хода пропускаются (без повторных попыток). `"timeout"` — `git status` не успел.
   */
  dirtyUnknown?: boolean | StatusFailure;
}

export type PipelineConfig = Pick<
  LunaConfig,
  "workdir" | "formatCommand" | "diagnoseCommand" | "verifyCommand" | "executePassEnv"
>;

/** Python `\w` (str-шаблон): буквы, цифры (`isalnum`) и `_`. */
const WORD_CHAR = /^[\p{L}\p{N}_-]$/u;

/**
 * Python `AT_AGENT_RE = ^@([\w-]+)\s+(.+)$` (`DOTALL`): `[name, rest]` или `null`. Разбор
 * руками — без регулярки на входе пользователя, но с тем же откатом `\s+` к `.+`.
 */
function matchAtAgent(line: string): [string, string] | null {
  if (!line.startsWith("@")) return null;
  const chars = Array.from(line);
  let i = 1;
  while (i < chars.length && WORD_CHAR.test(chars[i] as string)) i++;
  if (i === 1) return null;
  const name = chars.slice(1, i).join("");
  let j = i;
  while (j < chars.length && isSpace(chars[j] as string)) j++;
  if (j === i) return null; // `\s+` — хотя бы один пробел
  if (j < chars.length) return [name, chars.slice(j).join("")];
  // одни пробелы до конца: `.+` забирает последний, если `\s+` остаётся хотя бы один
  return j - i >= 2 ? [name, chars[j - 1] as string] : null;
}

/** `@name text` — просьба делегировать субагенту, если `name` — субагент. */
export function delegateLine(line: string, subagentNames: ReadonlySet<string>): string {
  const match = matchAtAgent(line);
  if (match && subagentNames.has(match[0])) {
    return `Delegate this to the '${match[0]}' subagent using the task tool: ${match[1]}`;
  }
  return line;
}

/** Сообщение пользователя: перенесённая диагностика, закреплённые файлы, `@mentions`. */
export function prepareTurn(
  state: PipelineState,
  line: string,
  opts: {
    workdir: string;
    subagentNames: ReadonlySet<string>;
    canRead?: (path: string) => boolean;
  },
): PreparedTurn {
  const title = line;
  const delegated = delegateLine(line, opts.subagentNames);
  const diag = state.pendingDiagnostics
    ? `<diagnostics>\n${state.pendingDiagnostics}\n</diagnostics>\n\n`
    : "";
  state.pendingDiagnostics = "";
  const pinned = renderPinned(state.pinned, opts.workdir, opts.canRead);
  const { text, images } = expandMentions(delegated, new Workspace(opts.workdir), opts.canRead);
  return { text: diag + (pinned ? `${pinned}\n\n` : "") + text, images, titleLine: title };
}

/** Состояние самой Luna (`.luna/`: журнал undo, вывод инструментов) не форматируется. */
const ownPath = (path: string): boolean => path === ".luna" || path.startsWith(".luna/");

/** Изменённые пути без `.luna/`; иначе — почему их узнать не удалось. */
async function dirty(workdir: string, signal?: AbortSignal): Promise<string[] | StatusFailure> {
  const paths = await gitStatusResult(workdir, { signal });
  return Array.isArray(paths) ? paths.filter((p) => !ownPath(p)) : paths;
}

/** Сбросить состояние pipeline на ход и запомнить, какие файлы уже были изменены. */
export async function beforeTurn(state: PipelineState): Promise<void> {
  state.mutated = false;
  state.fixupTurn = null;
  const before = isGitRepo(state.workdir) ? await dirty(state.workdir) : [];
  state.dirtyBefore = Array.isArray(before) ? before : [];
  state.dirtyUnknown = Array.isArray(before) ? false : before;
}

const passEnv = (cfg: PipelineConfig): string[] => [...(cfg.executePassEnv ?? [])];

/** Состояние git репозитория прочесть не удалось — format/diagnose пропущены. */
export const SKIPPED_ALL = "⌁ git state unreadable; skipped format and diagnostics";
export const SKIPPED_DIAGNOSTICS = "⌁ git state unreadable; skipped diagnostics";
/** `git status` не уложился в таймаут — format/diagnose пропущены. */
export const SKIPPED_ALL_TIMEOUT = "⌁ git status timed out; skipped format and diagnostics";
export const SKIPPED_DIAGNOSTICS_TIMEOUT = "⌁ git status timed out; skipped diagnostics";

const skipNotice = (why: StatusFailure, all: boolean): string => {
  switch (why) {
    case "unreadable":
      return all ? SKIPPED_ALL : SKIPPED_DIAGNOSTICS;
    case "timeout":
      return all ? SKIPPED_ALL_TIMEOUT : SKIPPED_DIAGNOSTICS_TIMEOUT;
    default:
      return assertNever(why, "status failure");
  }
};

export interface FormatOptions {
  signal?: AbortSignal | undefined;
  /**
   * Снимка `beforeTurn` нет: ничего не форматировать. `true` — то же, что `"unreadable"`;
   * `"timeout"` — `git status` не успел.
   */
  beforeUnknown?: boolean | StatusFailure | undefined;
}

/**
 * Отформатировать, затем продиагностировать файлы, изменённые ходом: `[notices, diagnostics]`.
 *
 * `before` — снимок `beforeTurn`: обрабатываются только пути, ставшие изменёнными за ход, так
 * что файл, который пользователь уже правил, не трогается. `null` — весь проект. Вне
 * репозитория команды идут над всем проектом без путей (как Python). В репозитории, чьё
 * состояние git прочесть безопасно не удалось (до хода или сейчас), format и diagnose
 * пропускаются с уведомлением: «весь проект» тронул бы файлы пользователя и `.luna/`.
 */
export async function formatAndDiagnose(
  cfg: PipelineConfig,
  before: readonly string[] | null,
  opts: FormatOptions = {},
): Promise<[Notice[], string]> {
  const notices: Notice[] = [];
  const { signal } = opts;
  const beforeSet = before === null ? null : new Set(before);
  const isRepo = isGitRepo(cfg.workdir);
  const run = { passEnv: passEnv(cfg), signal };
  const skipped = (text: string): [Notice[], string] => {
    notices.push({ level: "dim", text });
    return [notices, ""];
  };
  if (isRepo && opts.beforeUnknown) {
    return skipped(skipNotice(opts.beforeUnknown === "timeout" ? "timeout" : "unreadable", true));
  }

  /** Пути, изменённые ходом; `null` — вне репозитория (весь проект); строка — не узнать. */
  const touched = async (): Promise<string[] | null | StatusFailure> => {
    if (!isRepo) return null;
    const current = await dirty(cfg.workdir, signal);
    if (!Array.isArray(current)) return current;
    return beforeSet === null ? current : current.filter((p) => !beforeSet.has(p));
  };
  const nothingNew = (changed: string[] | null) =>
    changed !== null && beforeSet !== null && changed.length === 0;

  let changed = await touched();
  if (typeof changed === "string") return skipped(skipNotice(changed, true));
  if (nothingNew(changed)) return [notices, ""];
  const fmtCmd = cfg.formatCommand === "auto" ? fmt.detect(cfg.workdir) : cfg.formatCommand;
  if (fmtCmd) {
    const formatted = await fmt.run(fmtCmd, cfg.workdir, changed ?? [], run);
    if (formatted.length) {
      notices.push({ level: "dim", text: `⌁ formatted ${formatted.length} file(s)` });
    }
  }
  const diagCmd =
    cfg.diagnoseCommand === "auto" ? diagnose.detect(cfg.workdir) : cfg.diagnoseCommand;
  if (!diagCmd) return [notices, ""];
  changed = await touched();
  if (typeof changed === "string") return skipped(skipNotice(changed, false));
  // форматирование могло вернуть правку хода к закоммиченному содержимому
  if (nothingNew(changed)) return [notices, ""];
  const text = await diagnose.run(diagCmd, cfg.workdir, changed ?? [], run);
  if (text) notices.push({ level: "dim", text });
  return [notices, text];
}

/**
 * Один запуск verify-команды: `[ok, хвост вывода, notices]`; `null` — ход отменён и команда
 * убита: результата нет (и ложного «verify failed» тоже).
 */
export async function verifyStep(
  cfg: PipelineConfig,
  signal?: AbortSignal,
): Promise<[boolean, string, Notice[]] | null> {
  const r = await runVerify(cfg.verifyCommand, cfg.workdir, { passEnv: passEnv(cfg), signal });
  if (r.aborted || signal?.aborted) return null;
  if (r.ok) return [true, "", [{ level: "ok", text: "✓ verify ok" }]];
  return [false, r.tail, [{ level: "warn", text: `verify failed\n${r.tail}` }]];
}

/** Сообщение единственного автоматического исправления после проваленного verify. */
export function fixupPrompt(cfg: PipelineConfig, tail: string): string {
  return `The verify command \`${cfg.verifyCommand}\` failed. Output:\n${tail}\nFix it.`;
}

/** Уровень уведомления хука по его первому символу (цвета старого pipeline). */
export function noticeLevel(text: string): NoticeLevel {
  if (text.startsWith("✓")) return "ok";
  if (text.startsWith("⚠") || text.startsWith("verify failed")) return "warn";
  if (text.startsWith("⌁") || text.includes("\n")) return "dim";
  return "info";
}

/** События, которыми ход заканчивается (одно на ход). */
export const FINAL: ReadonlySet<string> = new Set(["turn_done", "error", "cancelled"]);

/**
 * Уведомление `info` получает уровень по своему первому символу (уведомления хуков, Python
 * `relevel`): одна реализация для `luna run` и сервера.
 */
export function relevel(event: TurnEvent): TurnEvent {
  if (event.event === "notice" && event.level === "info") {
    return { ...event, level: noticeLevel(event.text) };
  }
  return event;
}

/**
 * Pipeline format / diagnose / verify как хуки `luna-core` для одной сессии.
 *
 * `stateFn` — текущее состояние сессии (`null`/`undefined` выключает pipeline), `cfgFn` —
 * текущий конфиг. Считаются только события своей сессии (`sessionId`), не субагента.
 * Проваленный verify на первом `turn_end` хода блокирует с просьбой исправить (цикл ядра
 * отдаёт её модели); следующий `turn_end` того же хода проверяет ещё раз и больше не просит.
 */
export function makeHooks(
  stateFn: () => PipelineState | null | undefined,
  cfgFn: () => PipelineConfig,
): Hooks {
  const hooks = new Hooks();

  /**
   * Состояние сессии — только для событий самой сессии верхнего уровня. Субагенты идут с
   * хуками родителя; их вызовы и концы ходов (другая сессия, может быть, другой worktree)
   * его не трогают.
   */
  const ownState = (payload: Record<string, unknown>): PipelineState | null => {
    const state = stateFn();
    if (state == null || payload.session_id !== state.sessionId) return null;
    return state;
  };

  const postTool = async (payload: Record<string, unknown>): Promise<HookResult | null> => {
    const state = ownState(payload);
    if (state !== null && payload.ok && MUTATING.has(String(payload.tool))) state.mutated = true;
    return null;
  };

  const turnEnd = async (
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<HookResult | null> => {
    const state = ownState(payload);
    if (state === null) return null;
    const cfg = cfgFn();
    const turnId = payload.turn_id;
    const inFixup = state.fixupTurn !== null && state.fixupTurn === turnId;
    if (!state.mutated && !inFixup) return null;
    const mutated = state.mutated;
    state.mutated = false;
    let texts: string[] = [];
    if (mutated) {
      const [notices, diagnostics] = await formatAndDiagnose(cfg, state.dirtyBefore, {
        signal,
        beforeUnknown: state.dirtyUnknown,
      });
      state.pendingDiagnostics = diagnostics;
      texts = notices.map((n) => n.text);
    }
    if (!cfg.verifyCommand || signal?.aborted) return { notices: texts };
    const step = await verifyStep(cfg, signal);
    // отменённый ход: ни уведомления verify, ни просьбы исправить
    if (step === null) return { notices: texts };
    const [ok, tail, verifyNotices] = step;
    if (ok) return { notices: [...texts, ...verifyNotices.map((n) => n.text)] };
    if (inFixup) {
      return { notices: [...texts, `⚠ verify still failing after 1 retry\n${tail}`] };
    }
    // Python `fixup_turn = turn_id`: без id повторной проверки не будет (`None`)
    state.fixupTurn = typeof turnId === "string" ? turnId : null;
    return {
      block: true,
      message: fixupPrompt(cfg, tail),
      notices: [...texts, ...verifyNotices.map((n) => n.text)],
    };
  };

  hooks.add("post_tool", postTool, { timeoutMs: 10_000 });
  hooks.add("turn_end", turnEnd, { timeoutMs: 900_000 });
  return hooks;
}
