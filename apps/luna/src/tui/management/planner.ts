import { parseAccess } from "@luna/core";
import {
  type ChannelStatus,
  nextSchedule,
  type ScheduleChange,
  type ScheduleDelivery,
  type ScheduledTask,
  ScheduleInput,
  type ScheduleRule,
  type ScheduleRun,
  scheduleTime,
} from "@luna/protocol";
import { ACCESS_LABELS } from "../../access.ts";
import { eventDetails, semanticNotice } from "../../extensions/schedule-event.ts";
import { automationMenu } from "./automations.ts";
import { type Host, type Option, UserIssue } from "./host.ts";
import {
  editCondition,
  eventHint,
  eventInput,
  previewEvent,
  previewLabel,
} from "./planner-event.ts";

type PlannerHost = Host & { withoutModel?: boolean };

const deliveryNames = {
  local: "В чат Luna",
  telegram: "В Telegram",
  both: "Luna и Telegram",
  journal: "Только в журнал",
};
const stateNames = { active: "Включено", paused: "Пауза", draft: "Черновик", done: "Завершено" };
const operations = {
  approve: "Подтвердить",
  resume: "Возобновить",
  pause: "Приостановить",
  delete: "Удалить",
  run: "Запустить сейчас",
  edit: "Изменить",
};
const outcomes = { running: "В работе", ok: "Выполнено", skipped: "Пропущено", error: "Ошибка" };
const deliveryStatus = {
  pending: "в очереди",
  sending: "отправка",
  sent: "доставлено",
  failed: "ошибка",
  unknown: "доставка не подтверждена",
  revoked: "доступ отозван",
  skipped: "пропущено",
};
const days = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const external = (route?: ScheduleDelivery) => route === "telegram" || route === "both";

function routeName(h: Host, route: ScheduleDelivery = "local", account?: string) {
  if (!external(route)) return deliveryNames[route];
  if (h.closed || h.offline) return "Внешняя доставка недоступна";
  return account ? `${deliveryNames[route]} · ${account}` : deliveryNames[route];
}

function when({ rule, zone }: ScheduleInput): string {
  if (rule.type === "event") return eventDetails(rule);
  if (rule.type === "cron") return `cron · ${rule.cron} · ${zone}`;
  const date = rule.type === "once" ? rule.date : rule.days.map((day) => days[day]).join(", ");
  return `${date} ${scheduleTime(rule, zone)} · ${zone}`;
}

function summary(h: Host, task: ScheduleInput, account?: string): string {
  const notice = semanticNotice(task);
  const reminder = task.kind === "reminder";
  const action = reminder
    ? task.rule.type === "event"
      ? "Напоминание со сводкой события"
      : "Напоминание"
    : "Задача агенту";
  return [
    task.title,
    ...(notice ? [notice] : []),
    when(task),
    `Куда · ${routeName(h, task.delivery, account)}`,
    ...(task.rule.type === "event"
      ? []
      : [
          task.miss === "once" ? "При пропуске выполнить один раз" : "Пропустить опоздавший запуск",
        ]),
    notice ? action : action + (reminder ? " без модели" : " · возможна плата за запуск"),
    "",
    task.text,
  ].join("\n");
}

async function ruleInput(h: Host, previous?: ScheduleRule): Promise<ScheduleRule | null> {
  const type = await h.pick(
    "Когда запускать",
    [
      ["once", "Один раз"],
      ["repeat", "По дням недели"],
      ["cron", "Выражение cron"],
      ["event", "По событию"],
    ],
    previous?.type,
  );
  if (!type) return null;
  if (type === "event") return eventInput(h, previous?.type === type ? previous : undefined);
  if (type === "cron") {
    const cron = await h.input(
      "Расписание cron",
      previous?.type === "cron" ? previous.cron : "",
      "Например 0 9 * * 1-5",
    );
    return cron ? { type, cron } : null;
  }
  const old =
    previous?.type === type && (previous.type === "once" || previous.type === "repeat")
      ? previous
      : undefined;
  const date =
    type === "once"
      ? await h.input("Дата · ГГГГ-ММ-ДД", old?.type === "once" ? old.date : "")
      : await h.input(
          "Дни недели",
          old?.type === "repeat" ? old.days.map((d) => d || 7).join(",") : "1,2,3,4,5",
          "От 1 (пн) до 7 (вс) через запятую",
        );
  if (!date) return null;
  const time = await h.input("Время · ЧЧ:ММ", old?.time ?? "");
  if (!time) return null;
  if (type === "once") return { type, date, time };
  return {
    type: "repeat",
    days: [...new Set(date.split(",").map((d) => (/^[1-7]$/.test(d.trim()) ? Number(d) % 7 : -1)))],
    time,
  };
}

async function recipient(h: Host, task?: ScheduledTask) {
  if (h.closed || h.offline) return null;
  const status = await h.client.channels().catch(() => null);
  if (status?.state !== "connected" || !status.binding || !status.account) return null;
  let path = h.workdir;
  if (task && task.sessionId !== h.sessionId) {
    const row = (await h.client.listAllSessions()).find((s) => s.id === task.sessionId);
    if (!row) return null;
    path = row.workdir;
  }
  if (!status.projects.some((p) => p.path === path)) {
    const rows = await h.client.listProjects();
    if (!rows.some((p) => p.kind === "personal" && p.workdir === path)) return null;
  }
  return status;
}

async function setRoute(
  h: Host,
  draft: ScheduleInput,
  task?: ScheduledTask,
): Promise<ChannelStatus | null> {
  const options: Option[] = [["local", deliveryNames.local]];
  if (draft.kind !== "reminder") options.push(["journal", deliveryNames.journal]);
  const target = await recipient(h, task);
  if (target)
    options.push(
      ["telegram", `В Telegram · ${target.account}`],
      ["both", `Luna и Telegram · ${target.account}`],
    );
  const title =
    target || h.closed || h.offline
      ? "Куда доставлять"
      : "Для внешней доставки разрешите проект в /channels";
  const route = await h.pick(title, options, draft.delivery);
  if (route === "telegram" || route === "both" || route === "journal" || route === "local") {
    draft.delivery = route;
    draft.notify = route === "local" || route === "both";
    return external(route) ? target : null;
  }
  return null;
}

/** Только входные поля. Правка времени не меняет адрес, notify или точный срок других задач. */
async function edit(h: PlannerHost, task?: ScheduledTask) {
  let draft: ScheduleInput;
  if (task) {
    const { title, text, rule, zone, miss, notify, delivery, kind } = task;
    draft = { title, text, rule, zone, miss, notify, delivery, kind };
  } else {
    const kind = await h.pick("Создать в текущем чате", [
      ["reminder", "Напоминание"],
      ...(h.withoutModel ? [] : [["agent", "Задача агенту"] as const]),
    ]);
    if (h.withoutModel && kind === "agent") return;
    if (kind !== "agent" && kind !== "reminder") return;
    const title = await h.input("Название · до 100 символов");
    if (!title) return;
    const text = await h.input(kind === "reminder" ? "Текст напоминания" : "Задание агенту");
    if (!text) return;
    const rule = await ruleInput(h);
    if (!rule) return;
    draft = {
      kind,
      title,
      text,
      rule,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      miss: "skip",
      notify: true,
      delivery: "local",
    };
  }
  let shown: ChannelStatus | null = null;
  for (;;) {
    const event = draft.rule.type === "event" ? draft.rule : undefined;
    const options: Option[] = [
      ["save", event ? "Сохранить расписание" : "Проверить и сохранить"],
      ["when", event ? "Изменить событие или расписание" : `Когда · ${when(draft)}`],
    ];
    const blockedWeb = event?.source.type === "web" && (h.closed || h.offline);
    if (event) {
      if (!blockedWeb && !(h.withoutModel && event.condition.type === "semantic")) {
        options.push(["preview", previewLabel(event)], ["condition", "Изменить условие"]);
      }
    } else options.push(["zone", `Часовой пояс · ${draft.zone}`]);
    options.push(["delivery", `Куда · ${routeName(h, draft.delivery, shown?.account)}`]);
    if (!event)
      options.push([
        "miss",
        draft.miss === "skip" ? "При опоздании пропустить" : "При опоздании выполнить один раз",
      ]);
    const heading = `Расписание · ${draft.title}`;
    const title = event
      ? [heading, blockedWeb ? "Доступ к сайтам отключён." : eventHint(event), eventDetails(event)]
          .filter(Boolean)
          .join("\n")
      : heading;
    const action = await h.pick(title, [
      ...options,
      ["title", "Изменить название"],
      ["text", "Изменить текст"],
    ]);
    if (!action) return;
    if (action === "preview" && event) await previewEvent(h, task?.sessionId ?? h.sessionId, event);
    if (action === "condition" && event)
      draft.rule = (await editCondition(h, event, event.condition)) ?? event;
    if (action === "when") draft.rule = (await ruleInput(h, draft.rule)) ?? draft.rule;
    if (action === "zone")
      draft.zone =
        (await h.input("Часовой пояс IANA", draft.zone, "Например Europe/Moscow")) ?? draft.zone;
    if (action === "miss") draft.miss = draft.miss === "skip" ? "once" : "skip";
    if (action === "title" || action === "text")
      draft[action] =
        (await h.input(action === "title" ? "Название" : "Текст", draft[action])) ?? draft[action];
    if (action === "delivery") shown = (await setRoute(h, draft, task)) ?? shown;
    if (action !== "save") continue;
    const parsed = ScheduleInput.safeParse(draft);
    if (!parsed.success) {
      await h.review(
        "Проверьте поля",
        event
          ? "Проверьте название, текст и получателя уведомления."
          : "Укажите название, текст, день и время. Для напоминания выберите получателя.",
      );
      continue;
    }
    const input = parsed.data;
    try {
      nextSchedule(input.rule, input.zone, Date.now());
    } catch {
      await h.review(
        "Не удалось определить следующий запуск",
        "Проверьте дату, время и часовой пояс. Выберите будущее время.",
      );
      continue;
    }
    if (external(input.delivery)) {
      const target = await recipient(h, task);
      const binding = shown?.binding ?? task?.binding?.id;
      if (!target?.binding || target.binding !== binding) {
        await h.review(
          "Выберите получателя",
          "Привязка или доступ изменились. Проверьте поле «Куда».",
        );
        continue;
      }
      shown = target;
      input.expectedBinding = target.binding;
    }
    const body = summary(h, input, external(input.delivery) ? shown?.account : undefined);
    if (
      !(await h.review(
        "Сохранить расписание?",
        `${task?.project ?? h.workdir}\n${body}`,
        "Сохранить",
      ))
    )
      continue;
    if (task) await h.client.changeSchedule(task.id, task.revision, "edit", input);
    else await h.client.createSchedule(h.sessionId, input);
    h.notice("Расписание сохранено.");
    return;
  }
}

async function openChat(h: Host, sessionId: string) {
  const row = (await h.client.listAllSessions()).find((r) => r.id === sessionId);
  if (!row) throw new UserIssue("Чат недоступен. Проверьте доверие к проекту.");
  h.open(row.workdir, row.id);
}

async function history(h: PlannerHost, rows: ScheduleRun[]) {
  if (!rows.length) return h.notice("В журнале пока нет запусков.");
  const id = await h.pick(
    "Журнал запусков",
    rows.map((r) => [
      r.id,
      `${outcomes[r.status]} · ${r.title} · ${r.project} · ${new Date(r.at).toLocaleString("ru")}`,
    ]),
  );
  const run = rows.find((r) => r.id === id);
  if (!run) return;
  const d = run.deliveries;
  const lines = [`Выполнение · ${outcomes[run.status]}`];
  if (d?.local) lines.push(`Luna · ${deliveryStatus[d.local]}`);
  if (d?.journal) lines.push(`Журнал · ${deliveryStatus[d.journal]}`);
  if (d?.telegram && !h.closed && !h.offline)
    lines.push(`Telegram · ${deliveryStatus[d.telegram]}`);
  const actions: Option[] = [
    ...(h.withoutModel ? [] : [["open", "Открыть чат"] as const]),
    ["detail", "Подробнее"],
  ];
  if (
    !h.closed &&
    !h.offline &&
    d?.attempt &&
    (d.telegram === "unknown" || d.telegram === "failed")
  )
    actions.push(["retry", "Повторить только доставку"]);
  const action = await h.pick([run.title, ...lines].join("\n"), actions);
  if (action === "open") return openChat(h, run.sessionId);
  if (action === "detail") await h.review(run.title, [...lines, run.detail].join("\n"));
  if (
    action === "retry" &&
    d?.attempt &&
    (await h.review(
      "Повторить доставку?",
      `${run.title}\nСообщение могло дойти, возможен дубль. Сама задача повторно не запустится.`,
      "Отправить",
    ))
  ) {
    await h.client.retryDelivery(run.id, d.attempt);
    h.notice("Проверьте статус доставки в журнале.");
  }
}

/** Текущий владелец канала не обязательно получатель сохранённого расписания. */
async function boundAccount(h: Host, task: ScheduledTask) {
  if (!external(task.delivery) || !task.binding || task.deliveryIssue) return;
  const target = await recipient(h, task).catch(() => null);
  if (target?.binding === task.binding.id) return target.account;
}

async function manageTask(h: PlannerHost, task: ScheduledTask) {
  const account = await boundAccount(h, task);
  const available = !external(task.delivery) || !!account;
  const recipientLabel = available ? account : "получатель недоступен";
  const actions: Option[] = [
    ...(h.withoutModel ? [] : [["open", "Открыть чат"] as const]),
    ["view", "Показать задание и получателя"],
  ];
  if (!task.running) {
    if (task.state !== "done" && !(h.withoutModel && task.kind === "agent"))
      actions.push(["edit", operations.edit]);
    if (task.state === "active") actions.push(["pause", operations.pause]);
    if (available && !(h.withoutModel && task.kind === "agent")) {
      if (task.state === "draft") actions.push(["approve", operations.approve]);
      if (task.state === "paused") actions.push(["resume", operations.resume]);
      if (task.state === "active") actions.push(["run", operations.run]);
    }
    actions.push(["delete", operations.delete]);
  }
  const action = await h.pick(
    `${task.title} · ${task.project}\n${when(task)}\nКуда · ${routeName(h, task.delivery, recipientLabel)}`,
    actions,
  );
  if (!action) return;
  if (action === "open") return openChat(h, task.sessionId);
  if (action === "edit") return edit(h, task);
  const access = parseAccess(task.access);
  const body = [
    task.project,
    `${task.profile} · ${access ? ACCESS_LABELS[access] : task.access}`,
    summary(h, task, recipientLabel),
  ].join("\n");
  if (action === "view") {
    await h.review("Расписание", body);
    return;
  }
  if (
    action !== "pause" &&
    action !== "approve" &&
    action !== "delete" &&
    action !== "run" &&
    action !== "resume"
  )
    return;
  const change: ScheduleChange["action"] = action;
  if (await h.review(`${operations[change]}?`, body, "Подтвердить")) {
    if (
      external(task.delivery) &&
      change !== "delete" &&
      change !== "pause" &&
      (!account || (await boundAccount(h, task)) !== account)
    )
      throw new UserIssue("Получатель изменился. Откройте /planner и проверьте поле «Куда».");
    await h.client.changeSchedule(task.id, task.revision, change);
    h.notice("Планировщик обновлён.");
  }
}

export async function planner(h: PlannerHost) {
  // Доступность определяет запущенная служба. Список сценариев пока не нужен.
  const data = await h.client.planner({ features: true });
  const enabled = data.automationsV1 === true;
  let filter = "all";
  for (;;) {
    const tasks = data.tasks.filter((t) => filter === "all" || (t.delivery ?? "local") === filter);
    const rows: Option[] = tasks.map((task, i) => [
      String(i),
      [
        task.deliveryIssue
          ? "Выберите получателя"
          : task.running
            ? "В работе"
            : stateNames[task.state],
        task.title,
        ...(task.rule.type === "event" && task.rule.condition.type === "semantic"
          ? ["По смыслу"]
          : []),
        routeName(h, task.delivery),
        task.project,
      ].join(" · "),
    ]);
    const chosen = await h.pick(`Планировщик · ${tasks.length}`, [
      ["new", "Создать в этом чате"],
      ["history", "Журнал запусков"],
      ["filter", "Фильтр по получателю"],
      ...rows,
      ...(enabled ? [["automations", "Сценарии"] as const] : []),
    ]);
    if (chosen === null) return;
    if (enabled && chosen === "automations") return automationMenu(h, h.sessionId);
    if (chosen === "history") return history(h, data.history);
    if (chosen === "new") return edit(h);
    if (chosen === "filter") {
      const options: Option[] = [
        ["all", "Все"],
        ["local", deliveryNames.local],
        ["journal", deliveryNames.journal],
      ];
      if (!h.closed && !h.offline)
        options.push(["telegram", deliveryNames.telegram], ["both", deliveryNames.both]);
      filter = (await h.pick("Получатель", options, filter)) ?? filter;
      continue;
    }
    const task = tasks[Number(chosen)];
    if (task) await manageTask(h, task);
    return;
  }
}
