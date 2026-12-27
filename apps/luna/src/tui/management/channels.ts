import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import {
  accessUnchanged,
  controlChange,
  controlConfirmed,
  controlOptions,
} from "../../cli/channel-control.ts";
import { type Host, type Option, UserIssue } from "./host.ts";

const STATES = {
  off: "не подключён",
  pairing: "ждём Старт",
  confirm: "сверьте аккаунт",
  connected: "подключён",
  disabled: "выключен",
  error: "ошибка подключения",
  closed: "недоступен",
};
const REVOKE =
  "Доступ старого чата прекратится. Очередь не перейдёт к новому владельцу. Проверьте адреса расписаний в /planner. Локальная история останется.";
const UNAVAILABLE = "Канал недоступен. Проверьте локальный сервер и режим сети в /settings.";
const CHANGED =
  "Настройки Telegram изменились. Откройте /channels и проверьте аккаунт и права заново.";
const ALL = "Все проекты и чаты";
const SELECTED = "Выбранные проекты";
const controls = controlOptions((ru) => ru);
const CHATS_HINT =
  "/chats позволяет владельцу бота продолжать чаты проекта из Luna. В контекст входят последние текстовые сообщения без вложений.\nИстория по запросу. Выбор вступит в силу после сохранения доступа.";

function accessLabel(project: ChannelStatus["projects"][number] | undefined): string {
  if (!project) return "Нет";
  const access = project.access === "edit" ? "Правки" : "Чтение";
  return `${access} · ${project.chats ? "чаты вкл." : "чаты выкл."}`;
}

/** У одинаковых имён показываем первый различающийся родительский каталог.
 * Полный путь можно прочесть перед выбором прав, даже на узком экране. */
function projectHints(paths: string[]) {
  const groups = new Map<string, string[][]>();
  const parts = paths.map((path) => path.split(/[\\/]/).reverse());
  for (const dirs of parts) {
    const name = dirs[0] ?? "";
    const list = groups.get(name) ?? [];
    list.push(dirs);
    groups.set(name, list);
  }
  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let n = 1;
    while (group[0]?.[n] && group.every((p) => p[n] === group[0]?.[n])) n++;
    for (const [i, dirs] of group.entries())
      hints.set(dirs.join("/"), `№${i + 1} ${dirs[n] || "…"}`);
  }
  return parts.map((p) => hints.get(p.join("/")));
}

function accessList(projects: ChannelStatus["projects"]): string {
  return (
    projects.map((p) => `${accessLabel(p)} · ${p.path}`).join("\n") ||
    "Останется только личный чат бота."
  );
}

function expired(status: ChannelStatus): boolean {
  return status.expiresAt !== undefined && status.expiresAt <= Date.now();
}

function channelTitle(status: ChannelStatus): string {
  const lines = [`Telegram · ${STATES[status.state]}`];
  if (status.bot) lines.push(`Бот · @${status.bot.replace(/^@/, "")}`);
  if (status.account) lines.push(`Аккаунт · ${status.account}`);
  if (status.state === "error" || status.error) {
    // Никогда не выводим произвольный текст или URL ошибки транспорта.
    lines.push(
      /webhook|409|конфликт|уже используется/i.test(status.error ?? "")
        ? "Бот уже занят. Используйте отдельного бота без webhook."
        : "Проверьте доступ к сети и токен бота.",
    );
  }
  if (status.state === "pairing" || status.state === "confirm") {
    if (expired(status)) lines.push("Срок истёк. Создайте новую ссылку.");
    else {
      const match = /^https:\/\/t\.me\/([a-z\d_]{1,32})\?start=([a-z\d_-]{1,64})$/i.exec(
        status.link ?? "",
      );
      if (match && match[1] === status.bot?.replace(/^@/, "") && status.state === "pairing") {
        lines.push(match[0], `В личном чате бота · /start ${match[2]}`);
      }
      if (status.expiresAt) lines.push(`До ${new Date(status.expiresAt).toLocaleTimeString("ru")}`);
    }
  }
  if (status.state === "connected") {
    const count = status.projects.length;
    lines.push(
      status.projectMode === "all"
        ? `Сейчас · ${ALL} · проектов ${count}`
        : `Сейчас · ${SELECTED} · ${count || "только личный чат бота"}`,
    );
    if (status.selected) lines.push(`Выбран · ${status.selected.split(/[\\/]/).at(-1)}`);
  }
  return lines.join("\n");
}

async function permissions(
  h: Host,
  status: ChannelStatus,
  action: "projects" | "all" | "control",
): Promise<ChannelChange | null> {
  if (!status.binding) throw new UserIssue("Проверьте привязку в /channels.");
  const owner = status.account ?? status.bot ?? "Telegram";
  if (action === "control") {
    const { title, hint, rows, focus } = controls.picker(status.control);
    const mode = await h.pick(`${title}\n${hint}`, rows, focus);
    const change = controlChange(status, mode);
    if (
      !change ||
      !(await h.review(
        controls.labels[change.control],
        `${owner}\n${controls.review(change.control)}`,
        "Сохранить режим",
      ))
    )
      return null;
    return change;
  }
  if (action === "all") {
    if (
      status.projectMode !== "selected" ||
      !(await h.review(ALL, `${owner}\n${controls.allScope(status.control)}`, "Сохранить"))
    )
      return null;
    return { action: "projects", binding: status.binding, projectMode: "all", projects: [] };
  }
  // Эффективный список all не должен становиться списком разрешений selected.
  const grants = status.projectMode === "all" ? [] : status.projects;
  const allowed = new Map(grants.map((p) => [p.path, p]));
  const available = new Set(
    (await h.client.listProjects())
      .filter((p) => p.kind === "project" && p.exists)
      .map((p) => p.workdir),
  );
  const paths = [...new Set([...available, ...allowed.keys()])];
  const hints = projectHints(paths);
  let focus: string | undefined;
  for (;;) {
    const rows: Option[] = paths.map((path, i) => [
      String(i),
      hints[i]
        ? `${hints[i]} · ${accessLabel(allowed.get(path))} · ${path.split(/[\\/]/).at(-1)}`
        : `${accessLabel(allowed.get(path))} · ${path}`,
    ]);
    const id = await h.pick(
      `${SELECTED} · ${allowed.size}\nПри добавлении чаты включены. Чтобы выключить,\nснова выберите папку. «Личное» скрыто.`,
      [...rows, ["none", "Только личный чат бота"], ["save", "Проверить и сохранить"]],
      focus,
    );
    if (id === null) return null;
    if (id === "save" || id === "none") {
      const projects = id === "none" ? [] : Array.from(allowed.values());
      if (
        !(await h.review(
          "Применить доступ?",
          `${owner}\n${SELECTED} · без чатов из «Личного»\n${accessList(projects)}`,
          "Сохранить",
        ))
      )
        continue;
      return { action: "projects", binding: status.binding, projectMode: "selected", projects };
    }
    const path = paths[Number(id)];
    if (!path) return null;
    focus = id;
    if (!available.has(path)) {
      allowed.delete(path);
      continue;
    }
    const grant = allowed.get(path);
    const enabled = grant?.chats === true;
    const label = enabled ? "Чаты проекта · вкл." : "Чаты проекта · выкл.";
    const options: Option[] = [
      ["read", "Чтение"],
      [
        "edit",
        status.control === "session" || status.control === "full"
          ? "Чтение и правки"
          : "Правки по согласованию",
      ],
      ["none", "Нет доступа"],
    ];
    if (grant) options.push(["chats", label]);
    const access = await h.pick(
      hints[Number(id)]
        ? `Права на проект · ${hints[Number(id)]}\n${path}`
        : `Права на проект · ${path.split(/[\\/]/).at(-1)}`,
      options,
      grant?.access,
    );
    if (access === "none") allowed.delete(path);
    else if (access === "read" || access === "edit")
      allowed.set(path, grant ? { ...grant, access } : { path, access, chats: true });
    else if (access === "chats" && grant) {
      const confirmed = await h.review(
        label,
        `${owner}\n${path}\n${CHATS_HINT}`,
        enabled ? "Выключить" : "Включить",
      );
      if (confirmed) allowed.set(path, { ...grant, chats: !enabled });
    }
  }
}

/** GET читает только локальное состояние. Нет фонового обновления, коды живут только в окне. */
export async function channels(h: Host): Promise<void> {
  if (h.closed || h.offline) throw new UserIssue(UNAVAILABLE);
  const request = async (change?: ChannelChange): Promise<ChannelStatus> => {
    try {
      const status = await (change ? h.client.channel(change) : h.client.channels());
      h.setChannels(status.state !== "closed");
      if (status.state === "closed") throw new UserIssue(UNAVAILABLE);
      return status;
    } catch (err) {
      if (err instanceof UserIssue) throw err;
      throw new UserIssue(
        "Не удалось обновить канал. Проверьте сеть и занятость бота, затем откройте /channels заново.",
      );
    }
  };
  let status = await request();
  for (;;) {
    const { state, account, bot, revision } = status;
    const apply = (change: ChannelChange) =>
      request(revision === undefined ? change : { ...change, expectedRevision: revision });
    const options: Option[] = [];
    if (state === "off" && !bot) options.push(["setup", "Подключить Telegram"]);
    if (state === "confirm" && account && !expired(status))
      options.push(["confirm", "Сверить аккаунт и доступ"]);
    if (state === "pairing" || state === "confirm")
      options.push(["refresh", "Обновить после /start"]);
    if (state === "disabled") options.push(["enable", "Включить"]);
    else if (state === "connected") {
      options.push(["projects", status.projectMode === "all" ? SELECTED : "Доступ к проектам"]);
      if (status.projectMode === "selected") options.push(["all", ALL]);
      if (status.control && status.binding)
        options.push(["control", `Подключение · ${controls.labels[status.control]}`]);
      options.push(["test", "Отправить тест в личный чат"]);
    } else if (bot) options.push(["pair", "Привязать · новая ссылка"]);
    if (bot) {
      if (state !== "disabled") options.push(["disable", "Временно выключить"]);
      options.push(["setup", "Сменить токен"], ["unlink", "Отвязать и удалить канал"]);
    }
    if (options.length === 0) options.push(["setup", "Подключить Telegram"]);
    const action = await h.pick(channelTitle(status), options);
    if (!action) return;
    if (action === "setup") {
      if (bot && !(await h.review("Сменить токен?", REVOKE, "Сменить"))) return;
      const saved = await h.secret(
        "Telegram",
        async (token) => {
          status = await apply({ action: "setup", token });
        },
        true,
      );
      if (!saved) return;
    } else if (action === "refresh") {
      status = await request();
      continue;
    } else if (action === "confirm" && account) {
      const mode = await h.pick(
        `Привязать этот личный чат?\nБот · ${bot}\nАккаунт · ${account}\n${controls.allScope("session")}\n«${ALL}» — по умолчанию.\nЧтобы начать только с личного чата бота,\nвыберите «${SELECTED}».`,
        [
          ["cancel", "Отмена"],
          ["all", `Привязать · ${ALL}`],
          ["selected", `Привязать · ${SELECTED}`],
        ],
      );
      if (mode !== "all" && mode !== "selected") return;
      if (expired(status)) throw new UserIssue("Срок истёк. Создайте новую ссылку в /channels.");
      status = await apply({
        action: "confirm",
        account,
        ...(mode === "selected" && { projectMode: "selected" }),
      });
    } else if (action === "projects" || action === "all" || action === "control") {
      const change = await permissions(h, status, action);
      if (!change && action === "control") continue;
      if (!change) return;
      if (revision === undefined && !accessUnchanged(status, await request()))
        throw new UserIssue(CHANGED);
      status = await apply(change);
      if (change.action === "control" && !controlConfirmed(change, status))
        throw new UserIssue(CHANGED);
    } else if (
      action === "unlink" ||
      action === "disable" ||
      action === "enable" ||
      action === "test" ||
      action === "pair"
    ) {
      if (action === "unlink" && !(await h.review("Отвязать Telegram?", REVOKE, "Отвязать")))
        return;
      if (
        action === "disable" &&
        !(await h.review(
          "Выключить Telegram?",
          "Приём и доставка остановятся. Проверьте расписания в /planner.",
          "Выключить",
        ))
      )
        return;
      status = await apply({ action });
    }
    // Конфликт может вернуть connected. Проверяем его после закрытия поля токена.
    if (
      status.error &&
      ((revision !== undefined && status.revision !== undefined && status.revision !== revision) ||
        /изменил|ревизи|revision/i.test(status.error))
    )
      throw new UserIssue(CHANGED);
    if (action === "test") {
      await h.review(
        status.error || status.state !== "connected"
          ? "Доставка не подтверждена"
          : "Тест отправлен",
        "Проверьте сообщение в личном чате бота.",
      );
      return;
    }
  }
}
