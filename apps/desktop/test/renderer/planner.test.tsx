/** @jsxImportSource react */
import { expect, mock, spyOn, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import type { PlannerData, ScheduledTask, ScheduleInput, ScheduleRun } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { ChatSchedule } from "../../src/renderer/src/components/ChatSchedules.tsx";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { agenda, dayLabel } from "../../src/renderer/src/views/planner/agenda.ts";
import { preview } from "../../src/renderer/src/views/planner/SchedulePreview.tsx";
import { withDom } from "./setup.ts";

withDom();

const task: ScheduledTask = {
  id: "a",
  sessionId: "chat",
  title: "Отчёт",
  text: "Проверь выгрузку",
  project: "Продажи",
  profile: "Аналитик",
  state: "active",
  nextAt: Date.UTC(2032, 0, 1, 9),
  rule: { type: "repeat", time: "09:00", days: [1, 2, 3, 4, 5] },
  zone: "UTC",
  miss: "skip",
  notify: true,
  access: "ask",
  revision: 4,
  running: false,
};
const record: ScheduleRun = {
  id: "record",
  taskId: "a",
  sessionId: "chat",
  title: task.title,
  project: task.project,
  profile: task.profile,
  at: Date.UTC(2031, 0, 1, 9),
  status: "ok",
  detail: "Готов новый отчёт",
};
const tick = () => window.dispatchEvent(new Event("luna-planner-change"));

async function setup(
  tasks: ScheduledTask[] = [task],
  initialTaskId?: string,
  history: ScheduleRun[] = [],
) {
  const data: PlannerData = { tasks, history };
  const planner = mock(async () => structuredClone(data));
  const changeSchedule = mock(
    async (_id: string, _revision: number, _action: string, _input?: ScheduleInput) => {},
  );
  const createSchedule = mock(async (sessionId: string, input: ScheduleInput) => {
    const created = { ...task, ...input, id: "made", sessionId };
    data.tasks.push(created);
    return created;
  });
  const createPersonalSession = mock(async () => ({ id: "personal", workdir: "/personal" }));
  const createSession = mock(async () => "created");
  const state = mock(async () => ({
    access: "edits",
    lead_profile: { name: "Аналитик", status: "ready" },
  }));
  const client = {
    planner,
    changeSchedule,
    createSchedule,
    createSession,
    createPersonalSession,
    state,
    listProjects: async () => [
      { name: "Продажи", kind: "project", workdir: "/demo", exists: true },
    ],
    listAllSessions: async () => [{ id: "chat", workdir: "/demo", title: "Недельная выгрузка" }],
  };
  const onOpenChat = mock((_id: string) => {});
  const onAsk = mock(() => {});
  const onClose = mock(() => {});
  const view = render(
    <Planner
      client={client as unknown as LunaClient}
      sessionId="chat"
      initialTaskId={initialTaskId}
      onOpenChat={onOpenChat}
      onAsk={onAsk}
      onClose={onClose}
    />,
  );
  await view.findByRole("navigation");
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name }));
    });
  };
  const input = (label: string | RegExp, value: string) =>
    fireEvent.input(view.getByLabelText(label), { target: { value } });
  const select = (label: string, value: string) =>
    fireEvent.change(view.getByLabelText(label), { target: { value } });
  return { view, data, client, click, input, select, onOpenChat, onAsk, onClose };
}

test("группировка и поиск по словам учитывают ё, профиль, текст и время", () => {
  const data: PlannerData = {
    tasks: [
      task,
      { ...task, id: "b", state: "paused" },
      { ...task, id: "c", state: "done" },
      { ...task, id: "d", state: "draft" },
      { ...task, id: "e", nextAt: 1, rule: { type: "once", date: "2032-01-01", time: "09:00" } },
    ],
    history: [],
  };
  const list = agenda(data, "all", "АНАЛИТИК отчет 09:00 выгрузку");
  expect(list.counts).toEqual({ all: 4, event: 0, repeat: 1, once: 1, paused: 1 });
  expect([...list.groups.values()].flat().map((row) => row.item.id)).toEqual(["d", "e", "a", "b"]);
  expect(agenda(data, "repeat", "продажи").total).toBe(1);
  expect(agenda(data, "once", "").total).toBe(1);
  expect(agenda(data, "paused", "").total).toBe(1);
});

test("предпросмотр использует пояс и календарный день даже на границе лет", () => {
  const now = Date.UTC(2031, 11, 31, 19);
  const first = Date.UTC(2031, 11, 31, 21);
  expect(dayLabel(first, now, "Europe/Moscow").name).toBe("Завтра");
  expect(
    preview({ type: "once", date: "2032-01-01", time: "00:00" }, "Europe/Moscow", now),
  ).toEqual([first]);
  expect(preview({ type: "cron", cron: "0 0 * * *" }, "Europe/Moscow", now)).toEqual([
    first,
    first + 86400000,
    first + 172800000,
  ]);
  expect(preview({ type: "repeat", days: [], time: "01:00" }, "UTC", now)).toContain("день недели");
});

test("поиск с клавиатуры, сброс, переход из истории удалённой задачи в чат", async () => {
  const { view, click, onOpenChat, onClose, onAsk } = await setup([task], undefined, [
    {
      ...record,
      taskId: "removed",
      sessionId: "past",
      status: "skipped",
      detail: "Компьютер спал",
    },
  ]);
  fireEvent.keyDown(document, { ctrlKey: true, code: "KeyK", key: "л" });
  const field = view.getByRole("searchbox");
  expect(document.activeElement === field).toBe(true);
  fireEvent.input(field, { target: { value: "спал" } });
  expect(view.getByText(/Совпадений нет/)).toBeTruthy();
  await click("История запусков");
  await click(/Отчёт Продажи · Пропущено/);
  expect(view.getByText("Компьютер спал")).toBeTruthy();
  await click("Перейти в чат");
  expect(onOpenChat).toHaveBeenCalledWith("past");
  fireEvent.keyDown(field, { key: "Escape" });
  expect((field as HTMLInputElement).value).toBe("");
  await click("К чату");
  await click("Создать задачу в чате");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onAsk).toHaveBeenCalledTimes(1);
});

test("прямой вход, подтверждение, смена ревизии, пауза, возобновление и удаление с проверкой", async () => {
  const { client, data, click, view } = await setup([{ ...task, state: "draft" }], "a");
  client.changeSchedule.mockImplementation(async (_, revision, action) => {
    data.tasks =
      action === "delete"
        ? []
        : [{ ...task, revision: revision + 1, state: action === "pause" ? "paused" : "active" }];
  });
  await click("Подтвердить");
  await click("На паузу");
  await click("Возобновить");
  await click("Удалить расписание");
  await click("Отмена");
  expect(client.changeSchedule).toHaveBeenCalledTimes(3);
  await click("Удалить расписание");
  await click("Удалить расписание");
  expect(client.changeSchedule.mock.calls).toEqual([
    ["a", 4, "approve"],
    ["a", 5, "pause"],
    ["a", 6, "resume"],
    ["a", 7, "delete"],
  ]);
  expect(view.queryByRole("complementary")).toBeNull();
  expect(view.getByText(/пока нет задач/)).toBeTruthy();
});

for (const state of ["active", "paused"] as const) {
  test(`Запустить сейчас · ${state} · короткий результат из SSE не теряется`, async () => {
    const { client, data, click, view } = await setup([{ ...task, state }], "a", [
      { ...record, id: "old", detail: "Старый результат" },
    ]);
    await click("Запустить сейчас");
    expect(client.changeSchedule.mock.calls).toEqual([["a", 4, "run"]]);
    expect(view.getByText(/Задача запущена/)).toBeTruthy();
    expect(view.queryByText("Старый результат")).toBeNull();
    data.history.unshift(record);
    await act(async () => {
      tick();
    });
    expect(within(view.getByRole("complementary")).getByRole("status").textContent).toContain(
      record.detail,
    );
    await click("История запусков");
    expect(view.getAllByText(task.title)).toHaveLength(2);
  });
}

test("во время запуска действия отключены, результат может прийти до ответа на run", async () => {
  const { client, data, click, view } = await setup([{ ...task, running: true }], "a");
  for (const name of ["Выполняю…", "Изменить поручение", "На паузу", "Удалить расписание"]) {
    expect((view.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  data.tasks = [task];
  await act(async () => {
    tick();
  });
  client.changeSchedule.mockImplementation(async () => {
    data.history = [{ ...record, status: "error", detail: "Нет доступа" }];
    tick();
  });
  await click("Запустить сейчас");
  expect(view.getByText(/Нет доступа/)).toBeTruthy();
});

test("ручная задача сохраняется в существующем чате с его профилем, поясом и пропусками", async () => {
  const { client, view, click, input, select } = await setup();
  await click("Новая задача");
  await click("Вручную");
  expect(client.state).toHaveBeenCalledWith("chat", "/demo");
  expect(view.getByText(/Аналитик · Автоправки \(старый режим\)/)).toBeTruthy();
  input("Название", "  Напоминание ");
  input("Что сделать", "Напомни про звонок");
  select("Повтор", "once");
  select("Часовой пояс", "UTC");
  input("Дата", "2000-01-01");
  expect((view.getByRole("button", { name: "Запланировать" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  input("Дата", "2090-01-01");
  input("Время", "16:30");
  expect((view.getByLabelText("Если компьютер спал") as HTMLSelectElement).value).toBe("once");
  fireEvent.click(view.getByLabelText("Уведомить о результате"));
  expect(view.getByText(/Ближайший запуск · UTC/)).toBeTruthy();
  await click("Запланировать");
  expect(client.createSchedule.mock.calls).toEqual([
    [
      "chat",
      {
        title: "Напоминание",
        text: "Напомни про звонок",
        zone: "UTC",
        miss: "once",
        notify: false,
        rule: { type: "once", date: "2090-01-01", time: "16:30" },
      },
    ],
  ]);
  expect(client.createSession).not.toHaveBeenCalled();
  expect(client.createPersonalSession).not.toHaveBeenCalled();
});

test("сбой записи не теряет форму и не создаёт второй личный чат", async () => {
  const { client, view, click, input, select } = await setup();
  client.createSchedule.mockRejectedValueOnce(
    new ServerError("409", { detail: "Проверьте время." }),
  );
  await click("Новая задача");
  await click("Вручную");
  select("Проект", "");
  input("Название", "Напомнить");
  input("Что сделать", "Сводка");
  select("Если компьютер спал", "skip");
  await click("Вс");
  await click("Запланировать");
  expect(view.getByRole("alert").textContent).toContain("Проверьте время");
  await click("Запланировать");
  expect(client.createPersonalSession).toHaveBeenCalledTimes(1);
  expect(client.createSchedule.mock.calls[1]?.[0]).toBe("personal");
  expect(client.createSchedule.mock.calls[1]?.[1].miss).toBe("skip");
  expect(client.createSchedule.mock.calls[1]?.[1].rule).toEqual({
    type: "repeat",
    time: "09:00",
    days: [1, 2, 3, 4, 5, 0],
  });
});

test("редактор не подменяет исходную ревизию при событии из другого окна", async () => {
  const { client, data, click, input, select, view } = await setup([task], "a");
  await click("Изменить поручение");
  select("Повтор", "cron");
  input(/^Cron/, "bad");
  expect((view.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  input(/^Cron/, "0 10 * * 1-5");
  data.tasks = [{ ...task, revision: 9, title: "Другая версия" }];
  await act(async () => {
    tick();
  });
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.slice(0, 3)).toEqual(["a", 4, "edit"]);
  expect(client.changeSchedule.mock.calls[0]?.[3]?.rule).toEqual({
    type: "cron",
    cron: "0 10 * * 1-5",
  });
});

test("повтор завершённого поручения создаёт новое расписание в исходном чате", async () => {
  const { client, click } = await setup(
    [{ ...task, state: "done", sessionId: "original", nextAt: null }],
    "a",
  );
  await click("Запланировать снова");
  await click("Запланировать");
  expect(client.changeSchedule).not.toHaveBeenCalled();
  expect(client.createSchedule.mock.calls[0]?.[0]).toBe("original");
});

test("локальный таймер не запрашивает данные, focus и SSE обновляют список, старый ответ игнорируется", async () => {
  const schedule = spyOn(window, "setInterval");
  try {
    const { client, data, view } = await setup();
    const timer = schedule.mock.calls.find(([, ms]) => ms === 30000)?.[0];
    if (typeof timer !== "function") throw Error("Нет локального таймера");
    await act(async () => {
      timer();
    });
    expect(client.planner).toHaveBeenCalledTimes(1);
    const stale = Promise.withResolvers<PlannerData>();
    client.planner.mockImplementationOnce(() => stale.promise);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    data.tasks = [];
    await act(async () => {
      tick();
    });
    await act(async () => {
      stale.resolve({ tasks: [task], history: [] });
    });
    expect(client.planner).toHaveBeenCalledTimes(3);
    expect(view.queryByText(task.title)).toBeNull();
    view.unmount();
    tick();
    expect(client.planner).toHaveBeenCalledTimes(3);
  } finally {
    schedule.mockRestore();
  }
});

test("новый чат проекта создаётся только при сохранении, с режимом «Запрашивать разрешение»", async () => {
  const { client, click, input, select, view } = await setup();
  await click("Новая задача");
  await click("Вручную");
  select("Чат", "");
  input("Название", "Итоги");
  input("Что сделать", "Подготовь сводку.");
  expect(client.createSession).not.toHaveBeenCalled();
  await click("Запланировать");
  expect(client.createSession).toHaveBeenCalledWith("/demo", { access: "ask" });
  expect(client.createPersonalSession).not.toHaveBeenCalled();
  expect(client.createSchedule.mock.calls[0]?.[0]).toBe("created");
  expect(within(view.getByRole("complementary")).getByText("Итоги")).toBeTruthy();
});

test("отказ в запуске не выдаётся за успех и не оповещает другие окна", async () => {
  const { client, view, click } = await setup([task], "a");
  const notify = mock(() => {});
  window.addEventListener("luna-planner-change", notify);
  try {
    client.changeSchedule.mockRejectedValueOnce(
      new ServerError("409", { code: "schedule_conflict", detail: "Чат занят." }),
    );
    await click("Запустить сейчас");
    expect(view.getByRole("alert").textContent).toBe("Чат занят.");
    expect(view.queryByText(/Задача запущена/)).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    await click("Запустить сейчас");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(view.queryByRole("alert")).toBeNull();
  } finally {
    window.removeEventListener("luna-planner-change", notify);
  }
});

const exact = Date.UTC(2090, 0, 1, 9, 15, 37, 456);
const reminder: ScheduledTask = {
  ...task,
  kind: "reminder",
  title: "Звонок",
  text: "Позвони в офис",
  rule: { type: "once", date: "2090-01-01", time: "09:15", atMs: exact },
  nextAt: exact,
};

test("старое поручение открывается как агент, новое напоминание передаёт текст напрямую", async () => {
  const { view, client, click, input, select } = await setup([task], "a");
  expect(view.getByText(/Поручение агенту/)).toBeTruthy();
  await click("Изменить поручение");
  expect((view.getByLabelText("Тип задачи") as HTMLSelectElement).value).toBe("agent");
  await click("Закрыть панель");
  await click("Новая задача");
  await click("Вручную");
  select("Тип задачи", "reminder");
  input("Название", reminder.title);
  input("Текст напоминания", reminder.text);
  expect(view.getByText(/без обращения к модели/)).toBeTruthy();
  await click("Запланировать");
  expect(client.createSchedule.mock.calls[0]?.[1]).toMatchObject({
    kind: "reminder",
    title: reminder.title,
    text: reminder.text,
  });
});

test("правка текста напоминания сохраняет тип и срок до миллисекунды", async () => {
  const { view, client, click, input } = await setup([reminder], "a");
  expect(view.getByText(/Напоминание · По расписанию/)).toBeTruthy();
  expect(view.getAllByText(/09:15:37/).length).toBeGreaterThanOrEqual(2);
  await click("Изменить поручение");
  expect((view.getByLabelText("Тип задачи") as HTMLSelectElement).value).toBe("reminder");
  input("Текст напоминания", "Позвони в отдел продаж");
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.[3]).toMatchObject({
    kind: "reminder",
    text: "Позвони в отдел продаж",
    miss: "skip",
    rule: reminder.rule,
  });
});

test("при смене напоминания на поручение передаётся явный agent с исходным сроком", async () => {
  const { client, click, select, view } = await setup([reminder], "a");
  await click("Изменить поручение");
  select("Тип задачи", "agent");
  expect((view.getByLabelText("Что сделать") as HTMLTextAreaElement).value).toBe(reminder.text);
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.[3]).toMatchObject({
    kind: "agent",
    rule: reminder.rule,
  });
});

for (const [label, value] of [
  ["Дата", "2090-01-02"],
  ["Время", "10:05:07"],
  ["Часовой пояс", "Europe/Moscow"],
] as const) {
  test(`редактор сбрасывает atMs при изменении поля «${label}»`, async () => {
    const { client, click, input, select } = await setup([reminder], "a");
    await click("Изменить поручение");
    if (label === "Часовой пояс") select(label, value);
    else input(label, value);
    await click("Сохранить");
    const saved = client.changeSchedule.mock.calls[0]?.[3];
    expect(saved?.kind).toBe("reminder");
    expect(saved?.zone).toBe(label === "Часовой пояс" ? value : "UTC");
    expect(saved?.rule).toStrictEqual({
      type: "once",
      date: label === "Дата" ? value : "2090-01-01",
      time: label === "Время" ? value : "09:15:37",
    });
  });
}

function quickEditor() {
  const changeSchedule = mock(async (..._args: Parameters<LunaClient["changeSchedule"]>) => {});
  const view = render(
    <ChatSchedule task={{ ...reminder, state: "draft" }} client={{ changeSchedule }} />,
  );
  expect(view.getByText(/Напоминание · Без обращения к модели/)).toBeTruthy();
  fireEvent.click(view.getByTitle("Изменить время и повтор"));
  const save = async () => {
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Готово" }));
    });
    return changeSchedule.mock.calls[0]?.[3];
  };
  return { view, save };
}

test("карточка чата меняет только тип и сохраняет точный срок", async () => {
  const { view, save } = quickEditor();
  const kind = view.getByLabelText("Тип задачи") as HTMLSelectElement;
  expect(kind.value).toBe("reminder");
  fireEvent.change(kind, { target: { value: "agent" } });
  expect(await save()).toMatchObject({ kind: "agent", rule: reminder.rule });
});

for (const [label, value] of [
  ["Дата", "2090-01-02"],
  ["Время", "10:05:07"],
] as const) {
  test(`карточка чата сохраняет напоминание без atMs при переносе через «${label}»`, async () => {
    const { view, save } = quickEditor();
    fireEvent.input(view.getByLabelText(label), { target: { value } });
    const saved = await save();
    expect(saved?.kind).toBe("reminder");
    expect(saved?.rule).toStrictEqual({
      type: "once",
      date: label === "Дата" ? value : "2090-01-01",
      time: label === "Время" ? value : "09:15:37",
    });
  });
}

test("быстрое сохранение без правок не округляет секунды напоминания", async () => {
  const { save } = quickEditor();
  expect(await save()).toMatchObject({ kind: "reminder", rule: reminder.rule });
});

test("повтор завершённого напоминания сохраняет тип, но получает новый срок", async () => {
  const { client, click, input } = await setup([{ ...reminder, state: "done", nextAt: null }], "a");
  await click("Запланировать снова");
  input("Дата", "2090-01-03");
  await click("Запланировать");
  const created = client.createSchedule.mock.calls[0]?.[1];
  expect(created?.kind).toBe("reminder");
  expect(created?.rule).toStrictEqual({ type: "once", date: "2090-01-03", time: "09:15:37" });
});
