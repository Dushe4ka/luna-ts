/**
 * Встроенные команды сессии (порт `PY/luna/commands/builtin.py`, кроме `/model`,
 * `/provider` — `model.ts`, `/theme` — `theme.ts`, `/agents`, `/subagents` — `agents.ts`). Тексты —
 * как в Python. Импорт модуля регистрирует команды.
 */
import { existsSync } from "node:fs";
import {
  type AccessLevel,
  comparePy,
  LunaError,
  ProviderError,
  parseAccess,
  pyFixed,
  pyRepr,
  pySlice,
  readableError,
  type Session,
  ShlexError,
  shlexSplit,
  splitlines,
  splitWords,
  strip,
  writeProjectFileAsync,
} from "@luna/core";
import { messageText, totalTokens } from "@luna/protocol";
import {
  ACCESS_CHOICES,
  ACCESS_HELP,
  ACCESS_HINTS,
  ACCESS_LABELS,
  ACCESS_LIST,
  accessTitle,
  FULL_ACCESS_QUESTION,
} from "../access.ts";
import { initPrompt } from "../extensions/initgen.ts";
import * as diagnose from "../turn/diagnose.ts";
import type { Notice, NoticeLevel } from "../turn/engine.ts";
import { runVerify } from "../turn/verify.ts";
import { type AccessScope, type CommandEnv, type CommandResult, commandResult } from "./base.ts";
import { isManagement } from "./management.ts";
import { REGISTRY, register } from "./registry.ts";

const notice = (level: NoticeLevel, text: string): Notice => ({ level, text });
const notices = (level: NoticeLevel, text: string): CommandResult =>
  commandResult({ notices: [notice(level, text)] });
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

register(
  "/tools",
  "list the agent's tools",
  "read",
  (env) => commandResult({ text: [...env.agent().toolNames].sort(comparePy).join(", ") }),
  { agent: true },
);

register("/usage", "show token usage and cost this session", "read", (env) => {
  const usage = env.session.usage();
  const total = totalTokens(usage);
  if (!total) return notices("info", "no usage recorded yet");
  const turns = env.session.turnIds().length;
  const lines = [
    `turns: ${turns}  in: ${usage.input}  out: ${usage.output}  ` +
      `cached: ${usage.cache_read}  total: ${total}`,
  ];
  const cost = env.session.cost();
  if (cost) lines.push(`cost: $${pyFixed(cost, 4)}`);
  return commandResult({ text: lines.join("\n") });
});

register(
  "/compact",
  "summarise old history to free context (/compact [focus])",
  "mutate",
  async (env, arg) => {
    const agent = env.agent();
    const compactor = agent.compactor;
    if (compactor === undefined) return notices("error", "/compact is not available here");
    const out: Notice[] = [];
    try {
      for await (const event of compactor.compact(agent, env.session, { instructions: arg })) {
        if (event.event === "compacted") {
          out.push(notice("info", `compacted ${event.removed} messages into a summary`));
        } else if (event.event === "notice") {
          out.push(notice(event.level, event.text));
        }
      }
    } catch (err) {
      // сорвавшаяся компакция не должна ронять сессию
      return notices("error", `/compact failed: ${errorText(err)}`);
    }
    return commandResult({
      notices: out.length > 0 ? out : [notice("dim", "nothing to compact yet")],
    });
  },
  { agent: true },
);

register("/diff", "show file changes made this session", "read", async (env) => {
  const journal = env.session.undoJournal;
  const text = journal !== null ? await journal.diff() : "";
  if (!text) return notices("dim", "no changes this session");
  const fence = "```";
  return commandResult({ text: `${fence}diff\n${text}\n${fence}` });
});

/** Первая строка сообщения пользователя последнего видимого хода — для вопроса /undo. */
function lastUserLine(session: Session): string {
  const last = session.turnIds().at(-1);
  if (last === undefined) return "";
  for (const entry of session.entries()) {
    if (entry.turnId === last && entry.message.role === "user") {
      const text = strip(messageText(entry.message));
      return text ? pySlice(splitlines(text)[0] ?? "", 0, 60) : "";
    }
  }
  return "";
}

const BACKGROUND_BUSY =
  "background tasks are still running and may be writing files — " +
  "wait for them (or cancel them) before /undo, /redo or /rewind";

/** Отказ командам истории, пока работает фоновый субагент сессии. */
function backgroundBusy(env: CommandEnv): CommandResult | null {
  return env.liveTasks() ? notices("error", BACKGROUND_BUSY) : null;
}

register("/undo", "revert the last turn (files + conversation)", "mutate", async (env, arg) => {
  const refused = backgroundBusy(env);
  if (refused !== null) return refused;
  if (env.session.turnIds().length === 0) return notices("dim", "nothing to undo");
  if (strip(arg) !== "--yes") {
    const what = lastUserLine(env.session);
    const question = what
      ? `undo the last turn «${what}» (files + conversation)?`
      : "undo the last turn (files + conversation)?";
    return commandResult({
      confirm: { question, resubmit: "/undo --yes", cancelled: "undo cancelled" },
    });
  }
  const result = await env.session.undo();
  if (result === null) return notices("dim", "nothing to undo");
  return commandResult({
    notices: [notice("info", `undid the turn: ${result.note}`)],
    effects: { undo_depth: await env.session.undoDepth() },
  });
});

register("/redo", "re-apply the last undone turn", "mutate", async (env) => {
  const refused = backgroundBusy(env);
  if (refused !== null) return refused;
  const result = await env.session.redo();
  if (result === null) return notices("dim", "nothing to redo");
  return commandResult({
    notices: [notice("info", `redo: ${result.note}`)],
    effects: { undo_depth: await env.session.undoDepth() },
  });
});

/** Python `str.isdigit()` для ASCII-цифр (другие цифры Unicode здесь — не число). */
const isDigits = (s: string): boolean => /^[0-9]+$/.test(s);

register("/rewind", "undo the last N turns (/rewind 3)", "mutate", async (env, arg) => {
  const refused = backgroundBusy(env);
  if (refused !== null) return refused;
  const parts = splitWords(arg);
  const numbers = parts.filter((p) => p !== "--yes");
  const head = numbers[0];
  if (numbers.length > 1 || (head !== undefined && (!isDigits(head) || head === "0"))) {
    return notices("error", "/rewind: n must be a positive number");
  }
  let count = head !== undefined ? Number(head) : 1;
  const available = env.session.turnIds().length;
  if (!available) return notices("dim", "nothing to rewind");
  count = Math.min(count, available);
  if (!parts.includes("--yes")) {
    return commandResult({
      confirm: {
        question: `rewind the last ${count} turn(s) (files + conversation)?`,
        resubmit: `/rewind ${count} --yes`,
        cancelled: "rewind cancelled",
      },
    });
  }
  let done = 0;
  for (let k = 0; k < count; k++) {
    if ((await env.session.undo()) === null) break;
    done += 1;
  }
  return commandResult({
    notices: [notice("info", `rewound ${done} turn(s)`)],
    effects: { undo_depth: await env.session.undoDepth() },
  });
});

const EXPORT_FORMATS = ["md", "html", "json"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const isFormat = (s: string): s is ExportFormat =>
  (EXPORT_FORMATS as readonly string[]).includes(s);

/** Ошибка разбора аргументов `/export` (Python `ValueError`). */
class ExportArgs extends Error {}

/** Python `PurePosixPath(path).suffix`. */
function posixSuffix(path: string): string {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  const name = parts.at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

/** Аргументы `/export` → `[формат, путь, force]` (Python `_parse_export`). */
export function parseExport(arg: string): [ExportFormat | null, string | null, boolean] {
  let parts: string[];
  try {
    parts = shlexSplit(arg);
  } catch (err) {
    if (err instanceof ShlexError) throw new ExportArgs(err.message);
    throw err;
  }
  const force = parts.includes("--force");
  parts = parts.filter((p) => p !== "--force");
  let fmt: ExportFormat | null = null;
  const lead = parts[0];
  if (lead !== undefined && !lead.includes(".") && !lead.includes("/")) {
    parts.shift();
    if (!isFormat(lead)) {
      throw new ExportArgs(`unknown format ${pyRepr(lead)} (use md, html or json)`);
    }
    fmt = lead;
  }
  if (parts.length > 1) throw new ExportArgs("usage: /export [md|html|json] [path] [--force]");
  const path = parts[0] ?? null;
  if (path !== null) {
    const ext = posixSuffix(path).replace(/^\.+/, "").toLowerCase();
    if (!isFormat(ext)) {
      throw new ExportArgs(`unsupported file extension ${pyRepr(path)} (use .md, .html or .json)`);
    }
    if (fmt !== null && fmt !== ext) {
      throw new ExportArgs(`format ${fmt} does not match the extension of ${pyRepr(path)}`);
    }
    fmt = ext;
  }
  return [fmt, path, force];
}

/** Python `time.strftime("%Y%m%d-%H%M%S")` (местное время). */
function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

// вид "mutate": команда пишет файл проекта, посреди хода её запускать нельзя
register(
  "/export",
  "save the transcript (/export [md|html|json] [path] [--force])",
  "mutate",
  async (env, arg) => {
    let parsed: ReturnType<typeof parseExport>;
    try {
      parsed = parseExport(arg);
    } catch (err) {
      if (err instanceof ExportArgs) return notices("error", `/export: ${err.message}`);
      throw err;
    }
    const [fmtArg, relArg, force] = parsed;
    const fmt = fmtArg ?? "md";
    const rel = relArg ?? `.luna/exports/${env.session.id.slice(0, 8)}-${stamp()}.${fmt}`;
    const workspace = env.agent().workspace;
    let shown: string;
    try {
      const target = workspace.resolve(rel);
      shown = workspace.rel(target);
      const parts = shown.split("/");
      if (parts.includes(".git")) return notices("error", "/export: refusing to write into .git");
      const exists = () => notices("error", `/export: ${shown} exists; add --force to overwrite`);
      if (existsSync(target) && !force) return exists();
      const text = env.session.export(fmt);
      // безопасный писатель: каталоги по одному через Workspace, файл без следования по
      // ссылке и только обычный (не жёсткая ссылка на чужой файл); без --force — только
      // новый файл (O_EXCL): появившийся после проверки файл не перезаписывается
      const name = parts.pop() as string;
      try {
        await writeProjectFileAsync(workspace, parts, name, text, force ? "replace" : "create");
      } catch (err) {
        if (!force && (err as NodeJS.ErrnoException).code === "EEXIST") return exists();
        throw err;
      }
    } catch (err) {
      return notices("error", `/export failed: ${errorText(err)}`);
    }
    return commandResult({
      notices: [notice("info", `exported to ${shown}`)],
      effects: { path: shown },
    });
  },
  { agent: true },
);

register(
  "/btw",
  "ask a side question without adding it to the conversation",
  "read",
  async (env, arg) => {
    if (!arg) return notices("dim", "usage: /btw <question>");
    const agent = env.agent();
    let answer: Awaited<ReturnType<typeof agent.sideQuestion>>;
    try {
      answer = await agent.sideQuestion(
        env.session,
        arg,
        env.signal === undefined ? {} : { signal: env.signal },
      );
    } catch (err) {
      if (err instanceof ProviderError) {
        return notices("error", readableError(err, agent.provider.name));
      }
      if (err instanceof LunaError) return notices("error", `/btw failed: ${err.message}`);
      throw err;
    }
    return commandResult({
      text: answer.text,
      notices: answer.notice ? [notice("warn", answer.notice)] : [],
    });
  },
  { agent: true },
);

register(
  "/steer",
  "add guidance to the running turn (read at the next step)",
  "read",
  (env, arg) => {
    if (!arg) return notices("dim", "usage: /steer <text>");
    env.session.queue(arg);
    return notices(
      "dim",
      env.session.busy
        ? "queued — the agent reads it at the next step"
        : "queued for the next turn",
    );
  },
);

register("/fork", "continue in a new session that copies this one", "mutate", async (env) => {
  const child = await env.fork();
  return commandResult({
    notices: [notice("info", `forked into ${child.id.slice(0, 8)}`)],
    effects: { session: child.id },
  });
});

register("/add", "pin files into context (/add path ...)", "mutate", (env, arg) => {
  if (!arg) return notices("dim", "usage: /add path ...");
  env.pinned.add(...splitWords(arg));
  return commandResult({
    notices: [notice("dim", `pinned: ${env.pinned.paths.join(", ")}`)],
    effects: { pinned: env.pinned.paths.length },
  });
});

register("/drop", "unpin files (/drop path ...)", "mutate", (env, arg) => {
  env.pinned.drop(...splitWords(arg));
  return commandResult({
    notices: [notice("dim", `pinned: ${env.pinned.paths.join(", ") || "(none)"}`)],
    effects: { pinned: env.pinned.paths.length },
  });
});

register("/context", "list pinned files", "read", (env) => {
  const paths = env.pinned.paths;
  if (paths.length === 0) return notices("dim", "(no pinned files)");
  return commandResult({ text: paths.join("\n") });
});

register("/verify", "run the project's verify command now", "mutate", async (env) => {
  const cfg = env.config();
  if (!cfg.verifyCommand) return notices("dim", "set agent.verify_command in config first");
  const { ok, tail } = await runVerify(cfg.verifyCommand, env.workdir, {
    passEnv: cfg.executePassEnv,
  });
  return ok ? notices("ok", "✓ verify ok") : notices("warn", `verify failed\n${tail}`);
});

register("/diagnose", "run the project's diagnostics command now", "mutate", async (env) => {
  let cmd = env.config().diagnoseCommand;
  if (cmd === "auto") cmd = diagnose.detect(env.workdir);
  if (!cmd) return notices("dim", "no diagnose command configured or detected");
  const text = await diagnose.run(cmd, env.workdir, []);
  return text ? commandResult({ text }) : notices("dim", "no findings");
});

register("/init", "generate or update AGENTS.md", "prompt", (env) =>
  // Клиент шлёт промпт с reload_after=true: флаг едет с сообщением, поэтому неотправленный
  // промпт не оставит пересборку висеть.
  commandResult({ prompt: initPrompt(env.workdir), effects: { reload_after_turn: true } }),
);

register("/reload", "rebuild the agent with the current config", "mutate", async (env) => {
  if (!env.canRebuild) return notices("error", "/reload is not available here");
  try {
    await env.rebuild();
  } catch (err) {
    // неверный конфиг не должен ронять сессию
    return notices("error", `/reload failed: ${errorText(err)}`);
  }
  return commandResult({
    notices: [notice("info", "reloaded — capabilities refreshed")],
    effects: { agent_rebuilt: true },
  });
});

register("/commands", "list custom slash commands", "read", (env) => {
  const names = [...env.userCommands.keys()].sort(comparePy);
  if (names.length === 0) return notices("dim", "(no custom commands)");
  return commandResult({
    text: names
      .map((n) => {
        const name = `/${n}`;
        const info =
          REGISTRY.has(name) || isManagement(name)
            ? "имя занято встроенной командой, переименуйте файл .md"
            : (env.userCommands.get(n)?.description ?? "");
        return `- \`${name}\` — ${info}`;
      })
      .join("\n"),
  });
});

register("/plan", "toggle plan mode (blocks writes/execute)", "mutate", (env, arg) => {
  const current = env.getPlan();
  if (current === null) return notices("dim", "plan mode is not available here");
  const on = arg === "on" || arg === "off" ? arg === "on" : !current;
  env.setPlan(on);
  return commandResult({
    notices: [notice("info", `plan mode: ${on ? "on" : "off"}`)],
    effects: { plan: on },
  });
});

/** Флаг области `/access` → область. */
const SCOPE_FLAGS: Readonly<Record<string, AccessScope>> = {
  "--project": "project",
  "--always": "always",
};

/** Что сказать после смены уровня в области `scope`. */
function accessNotices(level: AccessLevel, scope: AccessScope): Notice[] {
  const where =
    scope === "always"
      ? "В этом чате и по умолчанию в настройках пользователя"
      : scope === "project" && level === "full"
        ? "В этом чате и новых чатах папки"
        : "В этом чате";
  const out = [
    notice(
      level === "full" ? "warn" : "info",
      `${where} · ${ACCESS_LABELS[level]}. ${ACCESS_HINTS[level]}`,
    ),
  ];
  if (scope === "project" && level !== "full") {
    out.push(
      notice(
        "dim",
        "Полный доступ для папки снят. Чтобы задать уровень для новых чатов этой папки, " +
          `укажите access = "${level}" в разделе [agent] файла .luna.toml.`,
      ),
    );
  }
  return out;
}

register("/access", ACCESS_HELP, "mutate", (env, arg) => {
  const current = env.getAccess();
  if (current === null) return notices("dim", "access levels are not available here");
  const words = arg.split(/\s+/).filter(Boolean);
  const levels = words.filter((w) => !w.startsWith("--"));
  const flags = words.filter((w) => w.startsWith("--"));
  const unknown = flags.find((f) => f !== "--confirmed" && !(f in SCOPE_FLAGS));
  if (unknown !== undefined) {
    return notices("error", `unknown option ${pyRepr(unknown)}; use --project or --always`);
  }
  const scopes = flags.filter((f) => f in SCOPE_FLAGS);
  if (scopes.length > 1) return notices("error", "use only one of --project and --always");
  if (levels.length === 0) {
    if (flags.length > 0) return notices("error", `name a level: ${ACCESS_LIST}`);
    return commandResult({
      choice: {
        title: accessTitle(current),
        current,
        options: ACCESS_CHOICES.map((level) => [level, ACCESS_LABELS[level]] as const),
        resubmit: "/access {value}",
      },
    });
  }
  const level = levels.length === 1 ? parseAccess(levels[0]) : null;
  if (level === null) {
    return notices(
      "error",
      `unknown access level ${pyRepr(levels.join(" "))}; use one of: ${ACCESS_LIST}`,
    );
  }
  const flag = scopes[0];
  const scope: AccessScope = flag === undefined ? "session" : (SCOPE_FLAGS[flag] as AccessScope);
  if (level === "full" && !flags.includes("--confirmed")) {
    // переход на full — только после «да» человека: клиент присылает команду заново
    const question =
      scope === "always"
        ? "Включить полный доступ в этом чате и по умолчанию?"
        : scope === "project"
          ? "Включить полный доступ в этом чате и новых чатах папки?"
          : "Включить полный доступ?";
    return commandResult({
      confirm: {
        question: `${question}\n${FULL_ACCESS_QUESTION}`,
        resubmit: `/access full${flag === undefined ? "" : ` ${flag}`} --confirmed`,
        cancelled: `Доступ не изменён · ${ACCESS_LABELS[current]}`,
      },
    });
  }
  try {
    env.setAccess(level, scope);
  } catch (err) {
    return notices("error", `/access failed: ${errorText(err)}`);
  }
  const out = accessNotices(level, scope);
  // ниже full, а конфиг держит full: новые сессии здесь начнутся с full — сказать откуда
  const folder = level !== "full" ? (env.folderAccess?.() ?? null) : null;
  if (folder?.level === "full") {
    out.push(
      folder.source === "project"
        ? notice(
            "warn",
            "Для новых чатов папки по-прежнему включён полный доступ ([access.projects]). " +
              `Снять его — /access ${level} --project`,
          )
        : notice(
            "warn",
            "В новых чатах по-прежнему включён полный доступ ([agent] access или LUNA_ACCESS). " +
              `Изменить настройки пользователя — /access ${level} --always`,
          ),
    );
  }
  return commandResult({ notices: out, effects: { access: level } });
});
