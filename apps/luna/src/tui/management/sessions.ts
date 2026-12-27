import { isAbsolute, join } from "node:path";
import { ServerError } from "@luna/client";
import { toAbsPath, userStateDir } from "@luna/core";
import type { ProjectRow, SessionStatusRow } from "@luna/protocol";
import { homeOrRoot } from "../../server/personal.ts";
import { type Host, type Option, UserIssue } from "./host.ts";

const states = {
  waiting: "Ждёт решения",
  queued: "В очереди",
  running: "В работе",
  done: "Готово",
  error: "Ошибка",
  idle: "История",
};

const active = (row: SessionStatusRow) =>
  row.status === "running" || row.status === "waiting" || row.status === "queued";

function sessionLabel(row: SessionStatusRow): string {
  const state = row.interrupted ? "Прервано" : states[row.status];
  return `${state} · ${row.title || row.id} · ${row.workdir}`;
}

const personalChanged = "Папка личных чатов изменилась. Откройте /projects заново.";
const personalUnsafe = "Укажите отдельную папку для личных чатов.";

function personalPath(h: Host, path: string | null) {
  if (!path || !isAbsolute(path)) throw new UserIssue("Проверьте папку личных чатов на сервере.");
  const real = toAbsPath(path);
  if (homeOrRoot(real, h.env)) throw new UserIssue(personalUnsafe);
  return real;
}

/** POST с personal=true сам выдаёт доверие. Сверяем путь, заданный именно на сервере. */
async function newPersonal(h: Host, rows: ProjectRow[]) {
  const settings = await h.client.getSettings();
  const real = personalPath(h, settings.personal_dir);
  const state = userStateDir(h.env);
  const managed =
    settings.personal_dir_source === "default" &&
    settings.personal_dir === join(state, "personal") &&
    real === join(toAbsPath(state), "personal");
  const trusted = rows.some((row) => row.kind === "personal" && row.workdir === real);
  if (!managed && !trusted) {
    if (
      !(await h.review(
        "Доверять папке личных чатов?",
        `${real}\nLuna сможет читать и менять файлы в этой папке.`,
        "Доверять",
      ))
    )
      return;
    if (personalPath(h, (await h.client.getSettings()).personal_dir) !== real)
      throw new UserIssue(personalChanged);
  }
  try {
    const session = await h.client.createPersonalSession({ expectedPersonalDir: real });
    if (personalPath(h, session.workdir) !== real) throw new UserIssue(personalChanged);
    h.open(session.workdir, session.id);
  } catch (err) {
    if (err instanceof ServerError) {
      if (err.code === "personal_dir_changed") throw new UserIssue(personalChanged);
      if (err.code === "personal_dir_unsafe") throw new UserIssue(personalUnsafe);
    }
    throw err;
  }
}

export async function projects(h: Host): Promise<void> {
  const rows = await h.client.listProjects();
  const options: Option[] = rows.map((row, i) => [
    String(i),
    `${row.workdir === h.workdir ? "✓ " : ""}${row.name} · ${row.workdir}${row.exists ? "" : " · нет папки"}`,
  ]);
  const selected = await h.pick("Проекты", [
    ...options,
    ["add", "Добавить папку…"],
    ["personal", "Новый личный чат"],
  ]);
  if (selected === null) return;
  if (selected === "personal") return newPersonal(h, rows);
  if (selected === "add") {
    const path = await h.input("Абсолютный путь к папке проекта");
    if (!path) return;
    if (!isAbsolute(path)) throw new UserIssue("Укажите абсолютный путь в /projects.");
    if (
      !(await h.review(
        "Доверять папке?",
        `${path}\nLuna сможет читать настройки и запускать команды этого проекта.`,
        "Доверять",
      ))
    )
      return;
    const row = await h.client.addProject(path);
    h.open(row.workdir, await h.client.createSession(row.workdir));
    return;
  }
  const row = rows[Number(selected)];
  if (!row) return;
  if (row.kind === "personal") personalPath(h, row.workdir);
  const chats = row.exists
    ? (await h.client.listAllSessions()).filter(
        (s) => s.workdir === row.workdir && s.thread?.deletedAt === undefined,
      )
    : [];
  const actions: Option[] = chats.map((s, i) => [String(i), sessionLabel(s)]);
  if (row.exists) actions.unshift(["new", "Новый чат"]);
  if (row.kind !== "personal" && row.workdir !== h.workdir)
    actions.push(["remove", "Отозвать доверие и убрать проект"]);
  if (!actions.length) throw new UserIssue("Папка недоступна. Выберите другой проект.");
  const chosen = await h.pick(row.name, actions);
  if (chosen === null) return;
  if (chosen === "remove") {
    if (
      await h.review("Отозвать доверие?", `${row.workdir}\nФайлы останутся на диске.`, "Убрать")
    ) {
      await h.client.removeProject(row.workdir);
      h.notice("Доверие отозвано.");
    }
    return;
  }
  const id =
    chosen === "new" ? await h.client.createSession(row.workdir) : chats[Number(chosen)]?.id;
  if (id) h.open(row.workdir, id);
}

export async function profiles(h: Host): Promise<void> {
  const [{ cards }, state] = await Promise.all([
    h.client.profiles(h.sessionId),
    h.client.state(h.sessionId, h.workdir),
  ]);
  const expected = state.lead_profile?.reviewId ?? null;
  const rows: Option[] = cards.map((card, i) => [
    String(i),
    `${card.reviewId === expected ? "✓ " : ""}${card.record.spec.name}${card.blocked.length || card.missing.length ? " · недоступен" : ""}`,
  ]);
  if (!rows.length) throw new UserIssue("Нет доступных профилей. Проверьте /settings.");
  const picked = await h.pick("Ведущий чата", rows);
  if (picked === null) return;
  const card = cards[Number(picked)];
  if (!card) return;
  const {
    record: { spec, ref, revision },
    reviewId,
  } = card;
  if (card.blocked.length || card.missing.length) {
    await h.review(
      "Проверьте подключения в /settings",
      [...card.blocked, ...card.missing].join("\n"),
    );
    return;
  }
  const recipients = card.recipients
    .map((r) => `${r.role} · ${r.provider} / ${r.model} · ${r.address}`)
    .join("\n");
  const review = `${spec.name}\nПрава · ${spec.capabilities.join(", ") || "нет"}\n${recipients}`;
  if (!(await h.review("Выбрать профиль?", review, "Выбрать"))) return;
  const choice = { ref, revision, reviewId };
  try {
    await h.client.applyProfile(h.sessionId, choice, expected);
  } catch (e) {
    const code = e instanceof ServerError ? e.code : undefined;
    if (code === "profile_new_chat_required") {
      if (
        await h.review("Нужен новый чат", `${review}\nИстория останется в прежнем чате.`, "Создать")
      ) {
        h.open(h.workdir, await h.client.createSession(h.workdir, { profile: choice }));
      }
      return;
    }
    if (code !== "profile_confirm_history") throw e;
    if (!(await h.review("Разрешить доступ к истории?", review, "Разрешить"))) return;
    await h.client.applyProfile(h.sessionId, choice, expected, true);
  }
  await h.refresh();
  h.notice(`Ведущий чата · ${spec.name}`);
}

/** Открываем саму сессию. Решение отдаёт штатное окно подтверждения по живому /events. */
export async function tasks(h: Host, mode: "/tasks" | "/stop" | "/approvals"): Promise<void> {
  const rows = (await h.client.listAllSessions()).filter(
    (row) =>
      row.thread?.deletedAt === undefined &&
      (mode === "/approvals"
        ? row.status === "waiting"
        : mode === "/stop"
          ? active(row)
          : row.status !== "idle" || row.interrupted),
  );
  rows.sort((a, b) => Number(active(b)) - Number(active(a)) || b.updated - a.updated);
  if (!rows.length) {
    h.notice(
      mode === "/approvals"
        ? "Нет запросов на подтверждение."
        : "Нет активных задач. История доступна в /sessions.",
    );
    return;
  }
  const selected = await h.pick(
    mode === "/approvals" ? "Ждут решения" : mode === "/stop" ? "Остановить задачу" : "Задачи",
    rows.map((r) => [r.id, sessionLabel(r)]),
  );
  const row = rows.find((r) => r.id === selected);
  if (!row) return;
  if (mode === "/approvals") return h.open(row.workdir, row.id);
  const actions: Option[] = [["open", "Открыть чат"]];
  if (active(row)) actions.push(["stop", "Остановить задачу"]);
  actions.push(["agents", "Исполнители этой задачи"]);
  const action = mode === "/stop" ? "stop" : await h.pick(row.title || row.id, actions);
  if (action === "open") h.open(row.workdir, row.id);
  if (action === "stop") {
    if (!row.activeRunId) throw new UserIssue("Нет идентификатора запуска. Обновите список задач.");
    if (!(await h.review("Остановить текущий ход?", sessionLabel(row), "Остановить"))) return;
    h.notice(
      (await h.client.cancel(row.id, row.activeRunId))
        ? "Запрошена остановка."
        : "Ход уже завершён.",
    );
  }
  if (action !== "agents") return;
  const { runs } = await h.client.agentActivity(row.id);
  if (!runs.length) return h.notice("Исполнителей нет.");
  const id = await h.pick(
    "Исполнители",
    runs.map((r) => [
      r.id,
      `${r.name} · ${r.status === "cancelled" ? "Отменено" : states[r.status]} · ${r.steps}/${r.maxSteps}`,
    ]),
  );
  const run = runs.find((r) => r.id === id);
  if (!run) return;
  const chat = await h.client.agentChat(row.id, run.id);
  const live = run.status === "queued" || run.status === "running";
  const text = chat.messages.map((m) => m.text).join("\n") || "Сообщений пока нет.";
  if ((await h.review(run.name, text, live ? "Остановить" : undefined)) && live) {
    await h.client.stopAgent(row.id, run.id);
    h.notice("Запрошена остановка исполнителя.");
  }
}
