/**
 * Вердикт на каждый вызов инструмента (allow / deny / ask) поверх {@link Rules}, режим плана,
 * yolo, якоря против правок устаревших файлов и форма решения человека на проводе (порт
 * `luna_core.policy`: `Decision`, `Verdict`, `AnchorTracker`, `Policy`).
 *
 * Fail closed: путь, который не может существовать, — отказ, а не вопрос; deny-правило
 * сверяется с путём, разрешённым через {@link Workspace}, а не с сырым аргументом.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ApprovalRequest,
  assertNever,
  type WireDecision,
  WireDecisionInput,
} from "@luna/protocol";
import { z } from "zod";
import { LunaError, ToolError } from "../errors.ts";
import { argsPreview, type Tool } from "../tools/base.ts";
import type { Workspace } from "../workspace.ts";
import { type AccessLevel, EDIT_TOOLS } from "./access.ts";
import { DEFAULT_PLATFORM, type PolicyPlatform } from "./platform.ts";
import { pyRepr, pyStr, pyTruthy } from "./pystr.ts";
import {
  caseInsensitiveFs,
  checkRuleSafe,
  DEFAULT_APPROVAL,
  MUTATING_FILE_TOOLS,
  posixNormpath,
  Rules,
  relPath,
  suggestRule,
  suggestRules,
} from "./rules.ts";

/** Ответ человека на запрос подтверждения (форма провода из `@luna/protocol`). */
export type ApprovalDecision = WireDecision;

const DECISION_TYPES: ReadonlySet<unknown> = new Set(["approve", "edit", "reject"]);

/** Python `repr()` для значения из JSON. */
const pyReprValue = (value: unknown): string =>
  typeof value === "string" ? pyRepr(value) : pyStr(value);

/**
 * Разбирает форму решения на проводе (`{"type": ..., "args"|"message"|"always": ...}`).
 *
 * Пустые `message` / `always` отбрасываются, как их опускает Python `to_dict`. Строже Python:
 * `edit` без объекта `args` и поля не того типа — {@link LunaError}, а не догадка; `always`
 * у `reject` и `message` у `approve` / `edit` не переносятся (их цикл не использует).
 */
export function decisionFromWire(data: unknown): ApprovalDecision {
  const kind =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>).type
      : undefined;
  if (!DECISION_TYPES.has(kind)) {
    throw new LunaError(`unknown decision type ${pyReprValue(kind)}`);
  }
  const parsed = WireDecisionInput.safeParse(data);
  if (!parsed.success) {
    throw new LunaError(`invalid decision: ${z.prettifyError(parsed.error)}`);
  }
  const { type, args, message, always } = parsed.data;
  const withAlways = always ? { always } : {};
  switch (type) {
    case "approve":
      return { type, ...withAlways };
    case "edit":
      if (!args) throw new LunaError("invalid decision: edit needs an args object");
      return { type, args: { ...args }, ...withAlways };
    case "reject":
      return message ? { type, message } : { type };
    default:
      return assertNever(type, "decision type");
  }
}

/** Форма решения на проводе (Python `Decision.to_dict`). */
export function decisionToWire(d: ApprovalDecision): Record<string, unknown> {
  const out: Record<string, unknown> = { type: d.type };
  if (d.type === "edit") out.args = d.args;
  if (d.type === "reject" && d.message) out.message = d.message;
  if (d.type !== "reject" && d.always) out.always = d.always;
  return out;
}

/** Что политика говорит об одном вызове (`call_id` в `request` пуст — его подставит цикл). */
export type Verdict =
  | { action: "allow" }
  | { action: "deny"; message: string }
  | { action: "ask"; request: ApprovalRequest };

/** Последний увиденный хэш содержимого по пути; правка изменившегося файла отклоняется. */
export class AnchorTracker {
  readonly root: string;
  private readonly anchors = new Map<string, string>();

  constructor(root: string) {
    this.root = root;
  }

  /**
   * Ключ якоря и файл для хэша. Путь вне проекта (`outside`, настоящий абсолютный путь из
   * `full`) ключуется самим путём с префиксом и читается напрямую, а не через корень проекта.
   */
  private static key(rel: string, outside: boolean): { key: string; file: string | null } {
    if (outside) return { key: `abs:${rel}`, file: rel };
    let lo = 0;
    while (lo < rel.length && rel[lo] === "/") lo++;
    return { key: posixNormpath(rel.slice(lo)), file: null };
  }

  private hash(key: { key: string; file: string | null }): string | null {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(key.file ?? join(this.root, key.key));
    } catch {
      return null; // Python: `OSError` → None
    }
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  }

  /** Запоминает текущее содержимое файла как увиденное. */
  remember(rel: string, outside = false): void {
    const key = AnchorTracker.key(rel, outside);
    const digest = this.hash(key);
    if (digest !== null) this.anchors.set(key.key, digest);
  }

  /** `true`, если якоря нет или файл всё ещё совпадает с ним. */
  check(rel: string, outside = false): boolean {
    const key = AnchorTracker.key(rel, outside);
    const anchored = this.anchors.get(key.key);
    return anchored === undefined || this.hash(key) === anchored;
  }

  /** Убирает один якорь. */
  forget(rel: string, outside = false): void {
    this.anchors.delete(AnchorTracker.key(rel, outside).key);
  }

  /** Убирает якорь и все якоря под ним. */
  forgetUnder(rel: string, outside = false): void {
    const prefix = AnchorTracker.key(rel, outside).key;
    this.anchors.delete(prefix);
    for (const key of [...this.anchors.keys()]) {
      if (key.startsWith(`${prefix}/`)) this.anchors.delete(key);
    }
  }
}

export interface PolicyOptions {
  rules?: Rules;
  approvalTools?: ReadonlySet<string>;
  yolo?: boolean;
  /** Уровень доступа (значение или геттер — уровень сессии меняется командой /access). */
  access?: AccessLevel | (() => AccessLevel);
  planMode?: boolean | (() => boolean);
  workspace?: Workspace;
  /** Сохранить правило; `wholeTools` — для `appendRule` (см. `checkRuleSafe`). */
  persistRule?: (rule: string, wholeTools: ReadonlySet<string>) => void;
  anchors?: AnchorTracker;
  /** По умолчанию — платформа `rules`, иначе {@link DEFAULT_PLATFORM}. */
  platform?: PolicyPlatform;
}

const ANCHORED_TOOLS: ReadonlySet<string> = new Set(["read_file", ...MUTATING_FILE_TOOLS]);

/** Путь из {@link Policy.rel} вне проекта (`full`): абсолютный, у пути проекта такого вида нет. */
const isOutside = (rel: string): boolean => rel.startsWith("/") || /^[A-Za-z]:\//.test(rel);

/** Короткое имя 8.3 Windows для `.luna` / `.luna.toml`: `LUNA~1`, `LUNA~1.TOM`. */
const SHORT_CONTROL = /^luna~\d+(?:\.[^.]{0,3})?$/;

/**
 * Часть пути так, как её поймёт Windows: без NTFS-потока (`a::$DATA`, `a:s` — всё с первого
 * `:`) и без хвостовых точек и пробелов (Windows отбрасывает их при создании), в нижнем
 * регистре. `.` и `..` не трогаются.
 */
function windowsSegment(segment: string): string {
  if (segment === "." || segment === "..") return segment;
  const colon = segment.indexOf(":");
  const name = (colon < 0 ? segment : segment.slice(0, colon)).replace(/[. ]+$/, "");
  return (name || segment).toLowerCase();
}

/**
 * Файл управления Luna в проекте: `.luna.toml` или что угодно под `.luna/` (правила, хуки,
 * MCP, команды). Правка такого файла меняет права самого агента (`[agent] access`,
 * `verify_command`, allow-правила), поэтому ниже `full` она всегда спрашивает. Для `delete`
 * сюда же попадает корень проекта — удаление его целиком сносит и `.luna/`.
 *
 * Сравнение — как у Windows на любой ОС: без учёта регистра, без хвостовых точек и пробелов,
 * без NTFS-потока; короткое имя 8.3 (`LUNA~1.TOM`) тоже считается файлом управления. Иначе
 * `write_file ".luna.toml."` на Windows создал бы `.luna.toml` без вопроса.
 */
export function isControlFile(rel: string, opts: { delete?: boolean } = {}): boolean {
  let lo = 0;
  while (lo < rel.length && rel[lo] === "/") lo++;
  const path = posixNormpath(rel.slice(lo) || ".");
  if (opts.delete && path === ".") return true;
  const first = windowsSegment(path.split("/")[0] ?? "");
  return first === ".luna.toml" || first === ".luna" || SHORT_CONTROL.test(first);
}

/** Аргумент `args[key]` как Python `args.get(key)` (только собственные поля). */
const arg = (args: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(args, key) ? args[key] : undefined;

/**
 * Python `args.get("file_path") or args.get("path") or ""`, плюс `file` — аргумент
 * LSP-инструментов: иначе правила с путём (`deny symbol_range(secrets/**)`) их не ловили бы.
 */
function rawPath(args: Record<string, unknown>): unknown {
  for (const key of ["file_path", "path", "file"]) {
    const value = arg(args, key);
    if (pyTruthy(value)) return value;
  }
  return "";
}

// Только целые вызовы. Правило вида «git *» разрешило бы и смену состояния репозитория.
// Штатный запуск тестов предполагает доверие к коду проекта.
const AUTO_COMMANDS = new Set([
  "pwd",
  "ls",
  "ls -l",
  "ls -a",
  "ls -la",
  "ls -al",
  "git status",
  "git status -s",
  "git status --short",
  "git status --porcelain",
  "git diff",
  "git diff --stat",
  "git diff --name-only",
  "git diff --cached",
  "git log --oneline",
  "git branch --show-current",
  "git ls-files",
  "bun test",
  "pytest",
  "pytest -q",
]);

/** Rules.match уже проверил правила по сегментам. Для auto сохраняем все операторы,
 * переводы строк, обёртки и подстановки, которые мог бы снять разбор shell. */
function routineCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const line = command
    .split(/[ \t]+/)
    .filter(Boolean)
    .join(" ");
  return AUTO_COMMANDS.has(line) || /^echo [\w .-]+$/.test(line);
}

/** Решает на каждый вызов инструмента: выполнить, отказать или спросить человека. */
export class Policy {
  readonly rules: Rules;
  readonly approvalTools: ReadonlySet<string>;
  readonly yolo: boolean;
  readonly planMode: boolean | (() => boolean);
  readonly workspace: Workspace | null;
  readonly persistRule: ((rule: string, wholeTools: ReadonlySet<string>) => void) | null;
  readonly anchors: AnchorTracker | null;
  readonly platform: PolicyPlatform;
  private readonly accessOpt: AccessLevel | (() => AccessLevel);
  /**
   * Имена инструментов, спросивших по флагу `requiresApproval` (общие с дочерними
   * политиками): «всегда» может разрешить такой инструмент целиком.
   */
  private wholeTools = new Set<string>();

  constructor(opts: PolicyOptions = {}) {
    this.platform = opts.platform ?? opts.rules?.platform ?? DEFAULT_PLATFORM;
    this.rules = opts.rules ?? new Rules({}, this.platform);
    this.workspace = opts.workspace ?? null;
    if (this.workspace !== null && !this.rules.foldCase) {
      this.rules.foldCase = caseInsensitiveFs(this.workspace.root);
    }
    this.approvalTools = new Set(opts.approvalTools ?? DEFAULT_APPROVAL);
    this.yolo = opts.yolo ?? false;
    // `yolo` остаётся полем ради совместимости; без `access` он означает `auto`
    this.accessOpt = opts.access ?? (this.yolo ? "auto" : "ask");
    this.planMode = opts.planMode ?? false;
    this.persistRule = opts.persistRule ?? null;
    this.anchors =
      opts.anchors ?? (this.workspace !== null ? new AnchorTracker(this.workspace.root) : null);
  }

  /** Текущий уровень доступа. */
  get level(): AccessLevel {
    return typeof this.accessOpt === "function" ? this.accessOpt() : this.accessOpt;
  }

  /** `true`, пока режим плана отклоняет мутирующие вызовы. */
  get planning(): boolean {
    return typeof this.planMode === "function" ? Boolean(this.planMode()) : this.planMode;
  }

  /** Путь файлового аргумента относительно проекта; `null`, если путь не может существовать. */
  private rel(args: Record<string, unknown>): string | null {
    return this.subject(args)?.rel ?? null;
  }

  /**
   * {@link rel} и признак `outside`: путь — настоящий путь вне проекта, разрешённый в `full`.
   * Только такой субъект сверяется с раскрытыми шаблонами (`~/…`, симлинки, 8.3); по виду
   * строки это не определить (ниже `full` внешний путь Windows из `relPath` — тоже `C:/…`).
   */
  private subject(args: Record<string, unknown>): { rel: string; outside: boolean } | null {
    const inside = (rel: string) => ({ rel, outside: false });
    const raw = rawPath(args);
    if (!pyTruthy(raw)) return inside("");
    const text = pyStr(raw);
    if (this.workspace === null) return inside(relPath(text, this.platform));
    let resolved: string;
    try {
      resolved = this.workspace.resolve(text);
    } catch (err) {
      if (err instanceof ToolError && err.kind === "outside_workspace") {
        return inside(relPath(text, this.platform));
      }
      // неверный путь, NUL-байт, отказ ОС — и любая другая ошибка: fail closed
      return null;
    }
    try {
      return inside(this.workspace.rel(resolved));
    } catch {
      // в `full` путь вне проекта — настоящий абсолютный путь с `/`: так deny-правила с
      // абсолютным шаблоном ловят и `..`, и симлинки
      if (this.level === "full") return { rel: resolved.replaceAll("\\", "/"), outside: true };
      // Python: `relative_to` после `resolve` — `ValueError` → None (а не сырой путь)
      return null;
    }
  }

  /** Вердикт для вызова `tool` с `args`. */
  check(tool: Tool, args: Record<string, unknown>): Verdict {
    const name = tool.name;
    const subject = this.subject(args);
    if (subject === null) {
      // fail closed: о пути, который не может существовать, спрашивать незачем
      return { action: "deny", message: `invalid path: ${pyReprValue(rawPath(args))}` };
    }
    // субъект правила — путь, разрешённый через workspace, а не сырой аргумент:
    // `src/../.env` должен попасть под то же deny-правило, что и `.env`
    const rel = subject.rel;
    const matchArgs = rel && name !== "execute" ? { ...args, file_path: rel } : args;
    const match = this.rules.match(name, matchArgs, { outside: subject.outside });
    if (match === "deny") {
      return { action: "deny", message: `blocked by a Luna permission rule (${name})` };
    }
    // флаг `requiresApproval` (мутирующие MCP) — то же, что имя в `approvalTools`
    const flagged = tool.requiresApproval === true;
    if (flagged) this.wholeTools.add(name);
    const needsApproval = flagged || this.approvalTools.has(name);
    const mutating = tool.mutating || needsApproval;
    if (mutating && this.planning) {
      return {
        action: "deny",
        message: `plan mode is on — refusing to ${name}. Run /plan off to make changes.`,
      };
    }
    if (
      rel &&
      MUTATING_FILE_TOOLS.has(name) &&
      this.anchors &&
      !this.anchors.check(rel, isOutside(rel))
    ) {
      return {
        action: "deny",
        message:
          `${rel} has changed on disk since Luna last saw it (hand edit, another ` +
          "process, or a formatter) — read it again before retrying",
      };
    }
    if (tool.reviewOperation) {
      return {
        action: "ask",
        request: {
          call_id: "",
          name,
          args: { ...args } as ApprovalRequest["args"],
          description: tool.describe(args),
          suggested_rule: "",
        },
      };
    }
    const level = this.level;
    // ниже `full` правка файлов управления Luna — всегда вопрос, даже при allow-правиле:
    // иначе `edits` / `auto` повышают себе доступ, переписав `.luna.toml` или `.luna/**`
    const control =
      level !== "full" &&
      MUTATING_FILE_TOOLS.has(name) &&
      rel !== "" &&
      !isOutside(rel) &&
      isControlFile(rel, { delete: name === "delete" });
    if (!control && (match === "allow" || level === "full")) return { action: "allow" };
    const auto = level === "auto";
    if (!control && match !== "ask" && !flagged) {
      if ((level === "edits" || auto) && EDIT_TOOLS.has(name)) return { action: "allow" };
      if (auto && name === "execute" && routineCommand(arg(args, "command"))) {
        return { action: "allow" };
      }
    }
    // В auto пользовательский approvalTools дополняет базовые проверки удаления и команд.
    if (control || match === "ask" || needsApproval || (auto && DEFAULT_APPROVAL.has(name))) {
      const request: ApprovalRequest = {
        call_id: "",
        name,
        args: { ...args } as ApprovalRequest["args"],
        description: argsPreview(args, 80),
        suggested_rule: suggestRule(name, args, this.platform),
        suggested_rules: suggestRules(name, args, this.rules, this.platform),
      };
      return { action: "ask", request };
    }
    return { action: "allow" };
  }

  /** Обновляет якоря после выполнения инструмента. */
  after(name: string, args: Record<string, unknown>, ok: boolean): void {
    if (this.anchors === null) return;
    const rel = this.rel(args);
    if (!rel || !ANCHORED_TOOLS.has(name)) return;
    if (name === "delete") {
      if (ok) this.anchors.forgetUnder(rel, isOutside(rel));
    } else if (name === "read_file" && !ok) {
      this.anchors.forget(rel, isOutside(rel));
    } else if (ok) {
      this.anchors.remember(rel, isOutside(rel));
    }
  }

  /**
   * Разрешает `rule` до конца сессии (и сохраняет, если задан `persistRule`).
   *
   * Бросает `UnsafeRule` — до любых изменений — для правила, которое разрешило бы любые
   * команды (см. `checkRuleSafe`).
   */
  rememberAlways(rule: string): void {
    checkRuleSafe(rule, this.platform, this.wholeTools);
    if (!this.rules.allow.includes(rule)) this.rules.allow.push(rule);
    this.persistRule?.(rule, this.wholeTools);
  }

  /**
   * Политика для субагента: те же правила и режим плана.
   *
   * Якоря общие, если субагент работает в том же workspace, и свежие — если в другом
   * (git worktree).
   */
  child(workspace?: Workspace): Policy {
    const same =
      workspace === undefined ||
      (this.workspace !== null && workspace.root === this.workspace.root);
    const target = workspace ?? this.workspace;
    const anchors = same ? this.anchors : null;
    const child = new Policy({
      rules: this.rules,
      approvalTools: this.approvalTools,
      yolo: this.yolo,
      access: this.accessOpt,
      planMode: this.planMode,
      platform: this.platform,
      ...(target !== null ? { workspace: target } : {}),
      ...(this.persistRule !== null ? { persistRule: this.persistRule } : {}),
      ...(anchors !== null ? { anchors } : {}),
    });
    child.wholeTools = this.wholeTools;
    return child;
  }
}
