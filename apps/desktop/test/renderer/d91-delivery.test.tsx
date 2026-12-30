/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { ChannelStatus, ScheduledTask, ScheduleInput, ScheduleRun } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import {
  ChatSchedule,
  useChatSchedules,
} from "../../src/renderer/src/components/ChatSchedules.tsx";
import { ChannelOffline } from "../../src/renderer/src/state/channel.ts";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { agenda } from "../../src/renderer/src/views/planner/agenda.ts";
import { recipientLabel, runDelivery } from "../../src/renderer/src/views/planner/delivery.ts";
import { withDom } from "./setup.ts";

withDom();

const local: ScheduledTask = {
  id: "local",
  sessionId: "chat",
  title: "Старый отчёт",
  text: "Подготовь сводку",
  project: "Магазин",
  profile: "Основной",
  access: "ask",
  revision: 3,
  running: false,
  state: "active",
  nextAt: Date.UTC(2090, 0, 1, 9),
  zone: "UTC",
  miss: "skip",
  notify: false,
  rule: { type: "repeat", days: [1], time: "09:00" },
};
const binding = { id: "owner", version: "grant", projectKey: "shop" };
const both: ScheduledTask = {
  ...local,
  id: "both",
  title: "В оба места",
  delivery: "both",
  binding,
};
const telegram: ScheduledTask = { ...both, id: "phone", title: "На телефон", delivery: "telegram" };
const journal: ScheduledTask = { ...local, id: "log", title: "Сводка", delivery: "journal" };
const run: ScheduleRun = {
  id: "run",
  taskId: both.id,
  sessionId: local.sessionId,
  title: "Утренний отчёт",
  project: local.project,
  profile: local.profile,
  at: Date.UTC(2025, 0, 1, 9),
  status: "ok",
  detail: "Всё готово",
  deliveries: { local: "sent", telegram: "unknown", attempt: 2 },
};
test("утраченный маршрут не попадает в историю чата, старая D9 остаётся локальной", () => {
  const { deliveries, ...legacy } = run;
  const restored = { ...legacy, deliveries: {} };
  const data = { tasks: [], history: [restored] };
  expect(agenda(data, "history", "", "all").total).toBe(1);
  for (const filter of ["local", "journal", "both", "telegram"] as const)
    expect(agenda(data, "history", "", filter).total).toBe(0);
  expect(recipientLabel(runDelivery(restored), false)).toBe("Получатель неизвестен");
  expect(recipientLabel(runDelivery(legacy), false)).toBe("Чат Luna");
});

const connected: ChannelStatus = {
  state: "connected",
  bot: "DemoBot",
  account: "@owner",
  binding: binding.id,
  projects: [{ path: "/shop", access: "read" }],
};

async function setup(
  status = connected,
  offline = false,
  tasks = [local, both, telegram, journal],
) {
  const data = { tasks, history: [run] };
  const channels = mock(async (): Promise<ChannelStatus> => status);
  const createSchedule = mock(async (sessionId: string, input: ScheduleInput) => ({
    ...local,
    ...input,
    id: "new",
    sessionId,
  }));
  const changeSchedule = mock(async (..._args: Parameters<LunaClient["changeSchedule"]>) => {});
  const retryDelivery = mock(async (_id: string, _attempt: number) => {});
  const client = {
    baseUrl: "http://127.0.0.1:4444",
    channels,
    createSchedule,
    changeSchedule,
    retryDelivery,
    planner: mock(async () => structuredClone(data)),
    listProjects: async () => [
      { name: "Личное", kind: "personal", workdir: "/personal", exists: true },
      { name: "Магазин", kind: "project", workdir: "/shop", exists: true },
      { name: "Магазин", kind: "project", workdir: "/other/shop", exists: true },
    ],
    listAllSessions: async () => [
      { id: "chat", title: "Мой чат", workdir: "/shop" },
      { id: "other", title: "Другой чат", workdir: "/other/shop" },
      { id: "private", title: "Личный чат", workdir: "/personal" },
    ],
    state: async () => ({ access: "ask" }),
    createSession: mock(async () => "another-chat"),
  };
  const ui = render(
    <ChannelOffline.Provider value={offline}>
      <Planner
        client={client as unknown as LunaClient}
        sessionId="chat"
        onOpenChat={() => {}}
        onAsk={() => {}}
        onClose={() => {}}
      />
    </ChannelOffline.Provider>,
  );
  await ui.findByRole("navigation");
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name }));
    });
  };
  const select = (label: string, value: string) =>
    fireEvent.change(ui.getByLabelText(label), { target: { value } });
  async function create() {
    await click("Новая задача");
    await click("Вручную");
    fireEvent.input(ui.getByLabelText("Название"), { target: { value: "Ежедневный отчёт" } });
    fireEvent.input(ui.getByLabelText("Что сделать"), { target: { value: "Подготовь отчёт" } });
  }
  return { ui, click, select, create, client, data };
}

test("фильтр по адресату учитывает оба канала и фактический маршрут запуска", async () => {
  const { ui, select, data, client } = await setup();
  expect(agenda(data, "all", "", "local").total).toBe(2);
  expect(agenda(data, "all", "", "both").total).toBe(1);
  expect(agenda(data, "all", "старый", "telegram").total).toBe(0);
  expect(agenda({ tasks: [], history: [run] }, "history", "", "telegram").total).toBe(1);
  select("Получатель", "telegram");
  expect(ui.queryByText(local.title) === null).toBe(true);
  expect(ui.getByText(both.title)).toBeTruthy();
  expect(ui.getByText(telegram.title)).toBeTruthy();
  select("Получатель", "journal");
  expect(ui.getByText(journal.title)).toBeTruthy();
  expect(ui.queryByText(telegram.title) === null).toBe(true);
  expect(client.planner).toHaveBeenCalledTimes(1);
});

for (const delivery of ["local", "telegram", "both", "journal"] as const) {
  test(`новая задача · ${delivery} · получатель и локальное уведомление`, async () => {
    const { ui, click, create, select, client } = await setup();
    await create();
    expect(ui.getByLabelText("Куда")).toHaveProperty("value", "local");
    if (delivery !== "local") select("Куда", delivery);
    const external = delivery === "telegram" || delivery === "both";
    const notice = delivery === "local" || delivery === "both";
    expect(!!ui.queryByLabelText("Уведомить о результате")).toBe(notice);
    if (external) expect(ui.getByText(/@owner/)).toBeTruthy();
    await click("Запланировать");
    const input = client.createSchedule.mock.calls[0]?.[1];
    expect(input).toMatchObject({ delivery, notify: notice });
    expect(input?.expectedBinding).toBe(external ? binding.id : undefined);
    expect(client.channels).toHaveBeenCalledTimes(2);
  });
}

test("новый получатель и проект с тем же именем не наследуют согласие владельца", async () => {
  const { ui, click, create, select, client } = await setup();
  await create();
  select("Куда", "telegram");
  select("Проект", "/other/shop");
  expect(ui.getByText(/Разрешите доступ/)).toBeTruthy();
  expect(ui.getByRole("button", { name: "Запланировать" })).toHaveProperty("disabled", true);
  select("Проект", "/shop");
  client.channels.mockResolvedValueOnce({ ...connected, account: "@another", binding: "B" });
  await act(async () => {
    window.dispatchEvent(new Event("luna-channel-change"));
  });
  expect(ui.getByLabelText("Куда")).toHaveProperty("value", "");
  expect(ui.getByRole("button", { name: "Запланировать" })).toHaveProperty("disabled", true);
  expect(client.createSchedule).not.toHaveBeenCalled();
  select("Куда", "both");
  await click("Запланировать");
  expect(client.createSchedule.mock.calls[0]?.[1].expectedBinding).toBe("B");
});

test("журнал недоступен для напоминания, смена вида не подменяет адресата", async () => {
  const { ui, create, select } = await setup();
  await create();
  select("Куда", "journal");
  select("Тип задачи", "reminder");
  expect(within(ui.getByLabelText("Куда")).queryByText("Только журнал") === null).toBe(true);
  expect(ui.getByRole("alert").textContent).toContain("нужен получатель");
  expect(ui.getByRole("button", { name: "Запланировать" })).toHaveProperty("disabled", true);
  select("Куда", "local");
  expect(ui.getByRole("button", { name: "Запланировать" })).toHaveProperty("disabled", false);
});

test("старое расписание и быстрое изменение времени сохраняют адресата и notify", async () => {
  const { ui, click, client } = await setup();
  await click(/Подробнее · Старый отчёт/);
  await click("Изменить поручение");
  await click("Сохранить");
  const old = client.changeSchedule.mock.calls[0]?.[3];
  expect(old?.notify).toBe(false);
  expect(old?.delivery).toBeUndefined();
  expect(old?.expectedBinding).toBeUndefined();
  await click(/Подробнее · В оба места/);
  await click("Изменить поручение");
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[1]?.[3]).toMatchObject({
    delivery: "both",
    expectedBinding: binding.id,
  });
  ui.unmount();
  const quick = render(
    <ChatSchedule
      task={{ ...telegram, state: "draft" }}
      client={client}
      visible
      recipient={connected.account}
    />,
  );
  fireEvent.click(quick.getByTitle("Изменить время и повтор"));
  fireEvent.input(quick.getByLabelText("Время"), { target: { value: "11:43" } });
  await act(async () => {
    fireEvent.click(quick.getByText("Готово"));
  });
  expect(client.changeSchedule.mock.calls[2]?.[3]).toMatchObject({
    delivery: "telegram",
    expectedBinding: binding.id,
    rule: { time: "11:43" },
  });
});

test("закрытый режим скрывает Telegram и блокирует молчаливую замену адресата", async () => {
  for (const offline of [true, false]) {
    const { ui, click, client, select } = await setup({ state: "closed", projects: [] }, offline);
    expect(client.channels).toHaveBeenCalledTimes(offline ? 0 : 1);
    await click(/Подробнее · На телефон/);
    await click("Изменить поручение");
    expect(ui.container.textContent).not.toContain("Telegram");
    expect(ui.getByRole("button", { name: "Сохранить" })).toHaveProperty("disabled", true);
    select("Куда", "local");
    await click("Сохранить");
    expect(client.changeSchedule.mock.calls[0]?.[3]?.delivery).toBe("local");
    expect(client.changeSchedule.mock.calls[0]?.[3]?.expectedBinding).toBeUndefined();
    ui.unmount();
  }
});

test("повтор отправки требует подтверждения и не повторяет саму задачу", async () => {
  const { ui, click, client, data } = await setup();
  await click("История запусков");
  await click(/Подробнее · Утренний отчёт/);
  const panel = within(ui.getByRole("complementary"));
  expect(panel.getByText("Выполнено")).toBeTruthy();
  expect(
    panel.getByText(/Чат Luna · отправлено.*Telegram · доставка не подтверждена/),
  ).toBeTruthy();
  await click("Повторить доставку в Telegram");
  expect(ui.getByRole("alertdialog").textContent).toContain("дубликат");
  expect(ui.getByRole("alertdialog").textContent).toContain("@owner");
  await click("Отмена");
  expect(client.retryDelivery).not.toHaveBeenCalled();
  await click("Повторить доставку в Telegram");
  data.history = [{ ...run, deliveries: { local: "sent", telegram: "sent", attempt: 3 } }];
  await click("Отправить ещё раз");
  expect(client.retryDelivery.mock.calls).toEqual([[run.id, 2]]);
  expect(client.changeSchedule).not.toHaveBeenCalled();
  expect(client.createSchedule).not.toHaveBeenCalled();
  expect(panel.getByText(/Telegram · отправлено/)).toBeTruthy();
  expect(ui.queryByText("Повторить доставку в Telegram") === null).toBe(true);
});

test("история другой привязки недоступна для повторной отправки", async () => {
  const { ui, click } = await setup({ ...connected, binding: "another" });
  await click("История запусков");
  await click(/Подробнее · Утренний отчёт/);
  expect(ui.queryByText("Повторить доставку в Telegram") === null).toBe(true);
});

test("отозванный адрес нельзя восстановить быстрой правкой времени", async () => {
  const changeSchedule = mock(async (..._args: Parameters<LunaClient["changeSchedule"]>) => {});
  const open = mock(() => {});
  window.addEventListener("luna-open-planner", open);
  try {
    const ui = render(
      <ChatSchedule
        task={{ ...telegram, state: "draft", deliveryIssue: "revoked" }}
        client={{ changeSchedule }}
        recipient={connected.account}
        visible
      />,
    );
    expect(ui.getByText("Запланировать")).toHaveProperty("disabled", true);
    fireEvent.click(ui.getByTitle(/Открыть планировщик/));
    expect(open).toHaveBeenCalledTimes(1);
    expect(changeSchedule).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("luna-open-planner", open);
  }
});

test("обновление номера попытки закрывает старое подтверждение повтора", async () => {
  const { ui, click, client, data } = await setup();
  await click("История запусков");
  await click(/Подробнее · Утренний отчёт/);
  await click("Повторить доставку в Telegram");
  data.history = [{ ...run, deliveries: { local: "sent", telegram: "failed", attempt: 3 } }];
  await act(async () => {
    window.dispatchEvent(new Event("luna-planner-change"));
  });
  expect(ui.queryByRole("alertdialog") === null).toBe(true);
  expect(client.retryDelivery).not.toHaveBeenCalled();
  await click("Повторить доставку в Telegram");
  await click("Отправить ещё раз");
  expect(client.retryDelivery.mock.calls).toEqual([[run.id, 3]]);
});

for (const [id, status] of [
  ["chat", { ...connected, projects: [] }],
  ["other", connected],
  ["unknown", connected],
] satisfies [string, ChannelStatus][]) {
  test(`правка расписания сверяет точный путь исходного чата · ${id}`, async () => {
    const { ui, click, client } = await setup(status, false, [{ ...local, sessionId: id }]);
    await click(/Подробнее · Старый отчёт/);
    await click("Изменить поручение");
    const options = within(ui.getByLabelText("Куда"));
    for (const value of ["Telegram", "Чат Luna и Telegram"])
      expect(options.getByText(value)).toHaveProperty("disabled", true);
    expect(client.changeSchedule).not.toHaveBeenCalled();
    await click("Сохранить");
    expect(client.changeSchedule).toHaveBeenCalledTimes(1);
  });
}

test("личная сессия допускает Telegram без выдачи прав проектам", async () => {
  const { ui, click, select, client } = await setup({ ...connected, projects: [] }, false, [
    { ...local, sessionId: "private", project: "Личное" },
  ]);
  await click(/Подробнее · Старый отчёт/);
  await click("Изменить поручение");
  expect(within(ui.getByLabelText("Куда")).getByText("Telegram")).toHaveProperty("disabled", false);
  select("Куда", "telegram");
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.[3]).toMatchObject({
    delivery: "telegram",
    expectedBinding: binding.id,
  });
});

for (const event of ["focus", "luna-planner-change"]) {
  test(`смена аккаунта в CLI требует повторного выбора · ${event}`, async () => {
    const { ui, select, create, click, client } = await setup();
    await create();
    select("Куда", "telegram");
    const late = Promise.withResolvers<ChannelStatus>();
    client.channels.mockImplementationOnce(() => late.promise);
    await act(async () => {
      window.dispatchEvent(new Event(event));
    });
    expect(ui.getByText("Запланировать")).toHaveProperty("disabled", true);
    await act(async () => late.resolve({ ...connected, binding: "new", account: "@new" }));
    expect(ui.getByLabelText("Куда")).toHaveProperty("value", "");
    expect(ui.queryByText(/@owner/) === null).toBe(true);
    expect(client.createSchedule).not.toHaveBeenCalled();
    select("Куда", "both");
    expect(ui.getByText(/@new/)).toBeTruthy();
    await click("Запланировать");
    expect(client.createSchedule.mock.calls[0]?.[1].expectedBinding).toBe("new");
  });
}

test("отозванное напоминание нельзя запустить и возобновить из карточки, списка и чата", async () => {
  const paused: ScheduledTask = {
    ...telegram,
    kind: "reminder",
    deliveryIssue: "revoked",
    state: "paused",
    nextAt: null,
  };
  const { ui, click, client } = await setup(connected, false, [paused]);
  await click(/Подробнее · На телефон/);
  for (const name of ["Запустить сейчас", "Возобновить", "Возобновить · На телефон"]) {
    const button = ui.getByRole("button", { name });
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(button);
  }
  expect(ui.getByLabelText("Изменить поручение")).toHaveProperty("disabled", false);
  ui.unmount();
  const chat = render(
    <ChatSchedule task={paused} client={client} visible recipient={connected.account} />,
  );
  fireEvent.click(chat.getByRole("button", { name: /На паузе/ }));
  expect(chat.getByText("Возобновить")).toHaveProperty("disabled", true);
  expect(client.changeSchedule).not.toHaveBeenCalled();
});

test("отзыв Telegram сохраняет ручной запуск локальной задачи с двумя адресатами", async () => {
  const { ui, click } = await setup(connected, false, [{ ...both, deliveryIssue: "revoked" }]);
  await click(/Подробнее · В оба места/);
  expect(ui.getByText("Запустить сейчас")).toHaveProperty("disabled", false);
  expect(ui.getByText("На паузу")).toHaveProperty("disabled", false);
});

function Cards({ client }: { client: LunaClient }) {
  const cards = useChatSchedules(client, "chat", true);
  return <>{cards?.("turn")}</>;
}

test("черновик в чате показывает только привязанный аккаунт и блокирует чужое подтверждение", async () => {
  const channels = mock(async () => connected);
  const client = {
    baseUrl: "http://127.0.0.1:4444",
    channels,
    sessionSchedules: async () => [{ ...both, state: "draft", turnId: "turn" }],
    changeSchedule: mock(async () => {}),
  };
  const ui = render(<Cards client={client as unknown as LunaClient} />);
  await act(async () => {});
  expect(ui.getByText(/@owner/)).toBeTruthy();
  expect(ui.getByText("Запланировать")).toHaveProperty("disabled", false);
  channels.mockResolvedValueOnce({ ...connected, binding: "new", account: "@new" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(ui.queryByText(/@owner|@new/) === null).toBe(true);
  expect(ui.getByText("Запланировать")).toHaveProperty("disabled", true);
});

test("закрытый контур скрывает служебные профиль и права канала в карточке, редакторе, истории и чате", async () => {
  const remote: ScheduledTask = {
    ...telegram,
    origin: "telegram",
    profile: "Telegram",
    access: "telegram",
  };
  const { ui, click, client, data } = await setup(connected, true, [remote]);
  data.history = [{ ...run, profile: "Telegram" }];
  await act(async () => {
    window.dispatchEvent(new Event("luna-planner-change"));
  });
  await click(/Подробнее · На телефон/);
  expect(ui.container.textContent).not.toMatch(/telegram/i);
  await click("Изменить поручение");
  expect(ui.container.textContent).not.toMatch(/telegram/i);
  await click("Отмена");
  await click("История запусков");
  await click(/Подробнее · Утренний отчёт/);
  expect(ui.container.textContent).not.toMatch(/telegram/i);
  expect(client.channels).not.toHaveBeenCalled();
  ui.unmount();
  const chat = render(<ChatSchedule task={{ ...remote, state: "draft" }} client={client} />);
  expect(chat.container.textContent).not.toMatch(/telegram/i);
});

test("смена привязки при открытом повторе закрывает подтверждение", async () => {
  const { ui, click, client } = await setup();
  await click("История запусков");
  await click(/Подробнее · Утренний отчёт/);
  await click("Повторить доставку в Telegram");
  expect(ui.getByRole("alertdialog").textContent).toContain("@owner");
  client.channels.mockResolvedValueOnce({ ...connected, binding: "B", account: "@other" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(ui.queryByRole("alertdialog") === null).toBe(true);
  expect(ui.queryByText("Повторить доставку в Telegram") === null).toBe(true);
  expect(client.retryDelivery).not.toHaveBeenCalled();
});
