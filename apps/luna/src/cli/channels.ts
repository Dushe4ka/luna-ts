/** Управление Telegram возможно только с хоста, без сессии и вызова модели. */
import type { LunaClient } from "@luna/client";
import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import { type CliDeps, defaultConnect } from "../cli.ts";
import { userSetting } from "../config/config.ts";
import {
  accessUnchanged,
  controlChange,
  controlConfirmed,
  controlOptions,
} from "./channel-control.ts";
import { SecretInterrupted } from "./secret.ts";
import {
  type Ask,
  type Choice,
  channelsAllowed,
  clientAt,
  localClient,
  terminal,
  translate,
  wizard,
} from "./wizard.ts";

type T = ReturnType<typeof translate>;
const usage = "usage: luna channels {setup telegram,list,status,disable,unlink} [--json] [--yes]\n";
const nameOf = (s: ChannelStatus) => (/^@?\w{1,32}$/.test(s.bot ?? "") ? s.bot : undefined);
const accountOf = (s: ChannelStatus) =>
  /^(?:@\w{1,32}(?: · \d+)?|\d+)$/.test(s.account ?? "") ? s.account : undefined;

const CHANGED = "Настройки Telegram изменились. Проверьте аккаунт и права ещё раз.";
const allProjects = (t: T) => t("Все проекты и чаты", "All projects and chats");
const selectedProjects = (t: T) => t("Выбранные проекты", "Selected projects");

function accessSummary(s: ChannelStatus, t: T) {
  const count = s.projects.length;
  if (s.projectMode === "all") return `${allProjects(t)} · ${t("проектов", "projects")} ${count}`;
  const detail = count || t("только личный чат бота", "bot chat only");
  return `${selectedProjects(t)} · ${detail}`;
}

async function apply(client: LunaClient, snapshot: ChannelStatus, change: ChannelChange) {
  const { revision } = snapshot;
  if (revision === undefined && (change.action === "projects" || change.action === "control")) {
    const current = await client.channels();
    if (!accessUnchanged(snapshot, current)) return { ...current, error: CHANGED };
  }
  const next = await client.channel(
    revision === undefined ? change : { ...change, expectedRevision: revision },
  );
  if (change.action === "control" && !controlConfirmed(change, next))
    return { ...next, error: CHANGED };
  if (
    next.error &&
    revision !== undefined &&
    next.revision !== undefined &&
    next.revision !== revision
  )
    return { ...next, error: CHANGED };
  return next;
}

function report(deps: CliDeps, s: ChannelStatus, json: boolean, t: T) {
  const bot = nameOf(s);
  if (json) {
    const summary = {
      state: s.state,
      bot,
      control: s.control,
      projectMode: s.projectMode,
      projects: s.projects.length,
    };
    deps.out(`${JSON.stringify(summary)}\n`);
    return;
  }
  const access =
    s.state === "connected"
      ? accessSummary(s, t)
      : `${t("Проектов", "Projects")} ${s.projects.length}`;
  const mode = s.control ? ` · ${controlOptions(t).labels[s.control]}` : "";
  deps.out(`Telegram  ${bot || ""}  ${s.state} · ${access}${mode}\n`);
}

/** Не цитируем HTTP-ошибку или свободный текст, в котором мог отразиться токен. */
function problem(s: ChannelStatus, t: T) {
  if (/изменил|ревизи|revision/i.test(s.error ?? ""))
    return t(CHANGED, "Telegram settings changed. Check the account and permissions again.");
  if (/webhook|конфликт|другим|занят/i.test(s.error ?? ""))
    return t(
      "Бот уже используется. Выберите отдельного бота без webhook.",
      "Bot already in use. Choose a separate bot without a webhook.",
    );
  if (/ссылк|срок/i.test(s.error ?? ""))
    return t("Ссылка истекла. Запросите новую.", "Link expired. Request another one.");
  return t(
    "Проверьте токен, соединение и версию сервера Luna.",
    "Check your token, connection and Luna server version.",
  );
}

async function saveAccess(
  client: LunaClient,
  s: ChannelStatus,
  projectMode: "all" | "selected",
  projects: ChannelStatus["projects"],
) {
  if (!s.binding) throw new Error();
  return apply(client, s, { action: "projects", binding: s.binding, projectMode, projects });
}

async function projectAccess(client: LunaClient, s: ChannelStatus, ask: Ask, t: T) {
  // В режиме all сервер возвращает эффективные права, а не выбор владельца.
  const grants = s.projectMode === "all" ? [] : s.projects;
  const selected = new Map(grants.map((p) => [p.path, p]));
  const available = new Set(
    (await client.listProjects())
      .filter((p) => p.kind === "project" && p.exists)
      .map((p) => p.workdir),
  );
  const paths = [...new Set([...available, ...selected.keys()])];
  let focus = paths.length ? "0" : "save";
  for (;;) {
    const rows: Choice[] = paths.map((path, i) => {
      const grant = selected.get(path);
      if (!grant) return [String(i), `–  ${path}`];
      const access = grant.access === "edit" ? t("Правки", "Edit") : t("Чтение", "Read");
      const chats = grant.chats ? t("чаты вкл.", "chats on") : t("чаты выкл.", "chats off");
      return [String(i), `${access} · ${chats}  ${path}`];
    });
    rows.push(["save", `${t("Сохранить доступ", "Save access")} · ${selected.size}`]);
    const choice = await ask({
      title: selectedProjects(t),
      rows,
      focus,
      hint: t(
        "При добавлении чаты включены. Чтобы выключить,\nснова выберите папку. «Личное» скрыто.\nБез проектов останется только личный чат бота.",
        "New projects include chats. Select a folder again\nto turn them off. Personal stays hidden.\nAn empty list keeps the bot chat only.",
      ),
    });
    if (choice === null) return s;
    if (choice === "save") return saveAccess(client, s, "selected", Array.from(selected.values()));
    const path = paths[Number(choice)];
    if (!path) continue;
    focus = choice;
    const grant = selected.get(path);
    const enabled = grant?.chats === true;
    const label = enabled
      ? t("Чаты проекта · вкл.", "Project chats · on")
      : t("Чаты проекта · выкл.", "Project chats · off");
    const exists = available.has(path);
    const options: Choice[] = [];
    if (exists)
      options.push(
        ["read", t("Только чтение", "Read only")],
        [
          "edit",
          s.control === "session" || s.control === "full"
            ? t("Чтение и правки", "Read and edit")
            : t("Правки с подтверждением", "Edits with confirmation"),
        ],
      );
    options.push(["none", t("Закрыть доступ", "Remove access")]);
    if (grant && exists) options.push(["chats", label]);
    const access = await ask({
      title: t("Доступ к проекту", "Project access"),
      hint: path,
      focus: exists ? (grant?.access ?? "read") : "none",
      rows: options,
    });
    if (access === "none") selected.delete(path);
    else if (!exists) continue;
    else if (access === "read" || access === "edit")
      selected.set(path, grant ? { ...grant, access } : { path, access, chats: true });
    else if (access === "chats" && grant) {
      const action = enabled ? "off" : "on";
      const reply = await ask({
        title: label,
        hint:
          `${accountOf(s) ?? nameOf(s) ?? "Telegram"}\n${path}\n` +
          t(
            "/chats позволяет владельцу бота продолжать чаты проекта из Luna. В контекст входят последние текстовые сообщения без вложений.\nИстория по запросу. Выбор вступит в силу после сохранения доступа.",
            "/chats lets the bot owner continue Luna project chats. Context includes recent text messages without attachments.\nHistory on request. Changes take effect when you save access.",
          ),
        rows: [
          ["cancel", t("Отмена", "Cancel")],
          [action, enabled ? t("Выключить", "Turn off") : t("Включить", "Turn on")],
        ],
      });
      if (reply === action) selected.set(path, { ...grant, chats: !enabled });
    }
  }
}

/** Ссылка и код существуют только на экране владельца до привязки. */
async function pair(client: LunaClient, status: ChannelStatus, ask: Ask, t: T) {
  let s = status;
  while (s.state === "pairing" || s.state === "confirm") {
    if (s.expiresAt !== undefined && s.expiresAt <= Date.now())
      return { ...s, error: "Ссылка истекла" };
    if (s.state === "confirm") {
      const account = accountOf(s);
      if (!account) throw new Error();
      const answer = await ask({
        title: t("Проверьте аккаунт", "Verify account"),
        hint:
          `${nameOf(s) ?? "Telegram"}  →  ${account}\n${controlOptions(t).allScope("session")}\n` +
          t(
            "Чтобы начать только с личного чата бота,\nвыберите «Выбранные проекты».",
            "Choose “Selected projects” to start with\nthe bot chat only.",
          ),
        rows: [
          ["cancel", t("Отмена", "Cancel")],
          [
            "confirm",
            `${t("Подтвердить", "Confirm")} · ${allProjects(t)} ${t("(по умолчанию)", "(default)")}`,
          ],
          ["selected", `${t("Подтвердить", "Confirm")} · ${selectedProjects(t)}`],
        ],
      });
      if (answer !== "confirm" && answer !== "selected") return null;
      if (s.expiresAt !== undefined && s.expiresAt <= Date.now())
        return { ...s, error: "Ссылка истекла" };
      return apply(client, s, {
        action: "confirm",
        account,
        ...(answer === "selected" && { projectMode: "selected" }),
      });
    }
    const match = /^https:\/\/t\.me\/(\w{1,32})\?start=([\w-]{1,64})$/.exec(s.link ?? "");
    if (!match || match[1] !== nameOf(s)?.replace(/^@/, "")) throw new Error();
    const answer = await ask({
      title: t("Привязка Telegram", "Pair Telegram"),
      hint:
        t("Откройте личный чат и нажмите «Старт».", "Open the private chat and press Start.") +
        `\n${s.link}\n/start ${match[2]}` +
        (s.expiresAt ? `\n${t("До", "Until")} ${new Date(s.expiresAt).toLocaleTimeString()}` : ""),
      rows: [
        ["refresh", t("Проверить аккаунт", "Check account")],
        ["cancel", t("Отмена", "Cancel")],
      ],
    });
    if (answer !== "refresh") return null;
    s = await client.channels();
    if (s.bot !== status.bot) throw new Error();
  }
  return s;
}

export async function setupTelegram(
  client: LunaClient,
  ask: Ask,
  t: T,
): Promise<ChannelStatus | null> {
  let s = await client.channels();
  if (s.state === "closed") return s;
  const creating = !s.bot;
  if (creating) {
    const token = await ask({
      title: t("Токен Telegram", "Telegram bot token"),
      input: "secret",
      hint: t(
        "Создайте личного бота у @BotFather через /newbot. Enter проверит и сохранит токен на этой машине.",
        "Create a private bot with @BotFather using /newbot. Enter verifies and stores the token on this machine.",
      ),
    });
    if (!token) return null;
    s = await apply(client, s, { action: "setup", token });
  } else if (s.state === "disabled" || s.state === "off" || s.state === "error") {
    const action = s.account || s.state === "disabled" ? "enable" : "pair";
    const reply = await ask({
      title: `Telegram · ${nameOf(s) ?? ""}`,
      rows: [
        [action, t("Подключить", "Connect")],
        ["cancel", t("Отмена", "Cancel")],
      ],
    });
    if (reply !== action) return null;
    s = await apply(client, s, { action });
  }
  if (s.error) return s;
  let paired: ChannelStatus | null = null;
  try {
    paired = await pair(client, s, ask, t);
  } finally {
    // Убираем только своё незавершённое подключение. Подтверждённый или сменившийся
    // за время вопроса канал принадлежит другому действию владельца.
    if (!paired && creating && s.state === "pairing" && s.expiresAt !== undefined) {
      const active = await client.channels();
      if (
        (active.state === "pairing" || active.state === "confirm") &&
        active.bot === s.bot &&
        active.expiresAt === s.expiresAt &&
        active.revision === s.revision &&
        !active.binding
      ) {
        const result = await apply(client, s, { action: "unlink" });
        if (result.error) paired = result;
      }
    }
  }
  if (!paired || paired.error || paired.state !== "connected") return paired;
  s = paired;
  const controls = controlOptions(t);
  for (;;) {
    const rows: Choice[] = [
      ["done", t("Готово", "Done")],
      [
        "projects",
        s.projectMode === "all"
          ? selectedProjects(t)
          : t("Настроить выбранные проекты", "Manage selected projects"),
      ],
    ];
    if (s.projectMode === "selected") rows.push(["all", allProjects(t)]);
    if (s.binding && s.control)
      rows.push(["control", `${t("Подключение", "Connection")} · ${controls.labels[s.control]}`]);
    rows.push(["test", t("Отправить тестовое сообщение", "Send a test message")]);
    const action = await ask({
      title: `Telegram · ${nameOf(s) ?? ""}`,
      hint: `${accountOf(s) ?? ""}\n${t("Сейчас", "Current")} · ${accessSummary(s, t)}`,
      rows,
    });
    if (action === "projects") s = await projectAccess(client, s, ask, t);
    else if (action === "control" && s.control && s.binding) {
      const mode = await ask(controls.picker(s.control));
      const change = controlChange(s, mode);
      if (!change) continue;
      const answer = await ask({
        title: controls.labels[change.control],
        hint: `${accountOf(s) ?? nameOf(s) ?? "Telegram"}\n${controls.review(change.control)}`,
        rows: [
          ["cancel", t("Отмена", "Cancel")],
          ["save", t("Сохранить режим", "Save mode")],
        ],
      });
      if (answer === "save") s = await apply(client, s, change);
    } else if (action === "all" && s.projectMode === "selected") {
      const answer = await ask({
        title: allProjects(t),
        hint: `${accountOf(s) ?? nameOf(s) ?? "Telegram"}\n${controls.allScope(s.control)}`,
        rows: [
          ["cancel", t("Отмена", "Cancel")],
          ["save", t("Сохранить доступ", "Save access")],
        ],
      });
      if (answer === "save") s = await saveAccess(client, s, "all", []);
    } else if (action === "test") s = await apply(client, s, { action: "test" });
    else return s;
    if (s.error || s.state !== "connected") return s;
  }
}

async function revoke(client: LunaClient, action: "disable" | "unlink", ask: Ask | null, t: T) {
  const s = await client.channels();
  if (s.state === "closed") return s;
  if (!ask) return apply(client, s, { action });
  const label =
    action === "unlink"
      ? t("Отвязать Telegram", "Unlink Telegram")
      : t("Выключить Telegram", "Disable Telegram");
  const reply = await ask({
    title: [label, nameOf(s), accountOf(s)].filter(Boolean).join(" · "),
    hint:
      action === "unlink"
        ? t(
            "Очередь и задания этой привязки остановятся. Локальная история сохранится.",
            "Pending work and schedules for this account will stop. Local history stays.",
          )
        : t(
            "Бот перестанет принимать задания и доставлять сообщения. Привязка останется.",
            "The bot will stop receiving tasks and sending messages. Your account stays linked.",
          ),
    rows: [
      ["cancel", t("Отмена", "Cancel")],
      [action, label],
    ],
  });
  return reply === action ? apply(client, s, { action }) : null;
}

export async function runChannels(argv: string[], deps: CliDeps): Promise<number> {
  const args = argv.filter((arg) => arg !== "--json" && arg !== "--yes");
  const [action] = args;
  const tty = terminal(deps);
  const json = argv.includes("--json") || !tty;
  const read = action === "list" || action === "status";
  const change = action === "disable" || action === "unlink";
  const setup = action === "setup" && args[1] === "telegram";
  const yes = argv.includes("--yes");
  let t = translate(deps.env);
  if (!channelsAllowed(deps.env)) {
    if (read) report(deps, { state: "closed", projects: [] }, true, t);
    else
      deps.err(
        t(
          "luna: внешние каналы недоступны по политике сети.\n",
          "luna: network policy blocks external channels.\n",
        ),
      );
    return read ? 0 : 2;
  }
  if (action === "--help" || action === "-h") {
    deps.out(usage);
    return 0;
  }
  if (
    (!read && !change && !setup) ||
    args.length !== (setup ? 2 : 1) ||
    (yes && !change) ||
    (setup && json) ||
    (change && !yes && json)
  ) {
    deps.err(usage);
    return 2;
  }
  let client: LunaClient | undefined;
  try {
    const local = setup
      ? await localClient(deps)
      : clientAt(
          deps,
          await (deps.connect ?? defaultConnect)(deps.env, (text) => deps.err(`${text}\n`)),
        );
    client = local;
    const language = String(userSetting("agent.language", deps.env) ?? "");
    t = translate(deps.env, language);
    const status = read
      ? await local.channels()
      : change && yes
        ? await revoke(local, action, null, t)
        : await wizard(
            deps,
            String(deps.env.LUNA_THEME || userSetting("ui.theme", deps.env) || "auto"),
            language,
            (ask) => (change ? revoke(local, action, ask, t) : setupTelegram(local, ask, t)),
          );
    if (!status) return 130;
    report(deps, status, json, t);
    if (status.error || status.state === "error" || (status.state === "closed" && !read)) {
      deps.err(`luna: ${problem(status, t)}\n`);
      return 1;
    }
    return 0;
  } catch (err) {
    if (err instanceof SecretInterrupted) throw err;
    deps.err(
      t(
        "luna: Проверьте локальный сервер и его версию через luna doctor.\n",
        "luna: Run luna doctor to check the local server and its version.\n",
      ),
    );
    return 1;
  } finally {
    await client?.close();
  }
}
