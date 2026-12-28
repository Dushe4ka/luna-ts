/** @jsxImportSource react */
import { expect, mock, setSystemTime, spyOn, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type {
  ChannelStatus,
  EventPreview,
  EventRule,
  ScheduledTask,
  ScheduleInput,
} from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import {
  ChatSchedule,
  useChatSchedules,
} from "../../src/renderer/src/components/ChatSchedules.tsx";
import { ChannelOffline } from "../../src/renderer/src/state/channel.ts";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { agenda } from "../../src/renderer/src/views/planner/agenda.ts";
import { withDom } from "./setup.ts";

withDom();

const csv: EventRule = {
  type: "event",
  source: { type: "file", folder: "Выгрузки", pattern: "*.csv", event: "created", recursive: true },
  intervalSeconds: 10,
  condition: { type: "csv", threshold: 10.5 },
};
const web: EventRule = {
  type: "event",
  source: { type: "web", mode: "posts", url: "https://example.com/blog" },
  intervalSeconds: 900,
  condition: { type: "any", text: "Луна, обновление" },
};
const signal: EventRule = {
  type: "event",
  source: { type: "signal", name: "Сборка готова" },
  intervalSeconds: 60,
  condition: { type: "always" },
};
const task: ScheduledTask = {
  id: "rule",
  sessionId: "original",
  title: "Контроль продаж",
  text: "Проверь продажи",
  project: "Продажи",
  profile: "Аналитик",
  access: "ask",
  delivery: "local",
  kind: "agent",
  rule: csv,
  zone: "UTC",
  miss: "skip",
  notify: true,
  revision: 7,
  state: "active",
  nextAt: Date.UTC(2032, 2, 1, 15),
  running: false,
};
const match: EventPreview = {
  status: "match",
  detail: "Подходит один файл.",
  examples: ["Орел.csv · 18%"],
};

function fake(tasks: ScheduledTask[], closed = false, allowed = false) {
  return {
    baseUrl: "http://127.0.0.1:4567",
    channels: mock(
      async (): Promise<ChannelStatus> => ({ state: closed ? "closed" : "disabled", projects: [] }),
    ),
    planner: mock(async () => ({ tasks: structuredClone(tasks), history: [] })),
    listPlugins: mock(async (_id: string) => ({ mode: allowed ? "online" : "intranet" })),
    listProjects: async () => [
      { name: "Продажи", workdir: "/test", exists: true, kind: "project" },
    ],
    listAllSessions: async () =>
      ["original", "current"].map((id) => ({ id, workdir: "/test", title: id })),
    state: async () => ({ access: "ask" }),
    previewEvent: mock(
      async (..._args: Parameters<LunaClient["previewEvent"]>): Promise<EventPreview> => match,
    ),
    createSession: mock(async () => "new"),
    createSchedule: mock(async (sessionId: string, input: ScheduleInput) => {
      const created = { ...task, ...input, id: "new", sessionId };
      tasks.push(created);
      return created;
    }),
    changeSchedule: mock(async (..._args: Parameters<LunaClient["changeSchedule"]>) => {}),
  };
}

async function setup(
  tasks: ScheduledTask[] = [],
  mode: "online" | "offline" | "closed" | "restricted" = "online",
  sessionId: string | null = "current",
) {
  const client = fake(tasks, mode === "closed" || mode === "restricted", mode === "restricted");
  const view = render(
    <ChannelOffline.Provider value={mode === "offline"}>
      <Planner
        client={client as unknown as LunaClient}
        sessionId={sessionId}
        onAsk={() => {}}
        onClose={() => {}}
        onOpenChat={() => {}}
      />
    </ChannelOffline.Provider>,
  );
  await view.findByRole("navigation");
  const button = (name: string | RegExp) => view.getByRole("button", { name });
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(button(name));
    });
  };
  const input = (label: string, value: string) =>
    fireEvent.input(view.getByLabelText(label), { target: { value } });
  const select = (label: string, value: string) =>
    fireEvent.change(view.getByLabelText(label), { target: { value } });
  return { view, client, button, click, input, select };
}

test("вкладка событий включает черновики и паузу, поиск видит путь, URL и условие", () => {
  const data = {
    tasks: [
      task,
      { ...task, id: "blog", rule: web, state: "paused" as const },
      { ...task, id: "draft", rule: signal, state: "draft" as const },
      { ...task, id: "old", state: "done" as const },
    ],
    history: [],
  };
  const list = agenda(data, "event", "");
  expect(list.counts).toEqual({ all: 3, event: 3, once: 0, repeat: 0, paused: 1 });
  expect([...list.groups.keys()]).toEqual(["Ждут подтверждения", "По событию", "На паузе"]);
  expect(list.groups.get("По событию")?.[0]?.at).toBeNull();
  expect(agenda(data, "event", "выгрузки csv").total).toBe(1);
  expect(agenda(data, "event", "example.com/blog луна").total).toBe(1);
  expect(agenda(data, "event", "сборка", "journal").total).toBe(0);
});

test("дробный порог CSV отображается с запятой и находится с обоими разделителями", () => {
  const data = { tasks: [task], history: [] };
  const found = agenda(data, "event", "10,5%");
  expect(found.total).toBe(1);
  expect(found.groups.get("По событию")?.[0]?.label).toContain("10,5%");
  expect(agenda(data, "event", "10.5%").total).toBe(1);
});

test("правило CSV из вкладки событий проверяется до сохранения, уведомление передаётся без подстановок", async () => {
  const { view, client, click, input, select, button } = await setup();
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  expect(view.queryByLabelText("Время")).toBeNull();
  expect(view.queryByLabelText("Если компьютер спал")).toBeNull();
  expect(view.getByLabelText("Папка проекта")).toHaveProperty("value", ".");
  expect(view.getByLabelText("Маска имени")).toHaveProperty("value", "*");
  input("Папка проекта", "../Выгрузки");
  expect(button("Проба")).toHaveProperty("disabled", true);
  input("Папка проекта", "Выгрузки");
  input("Маска имени", "*.csv");
  fireEvent.click(view.getByLabelText("Включая вложенные папки"));
  select("Событие", "created");
  select("Условие", "csv");
  input("Отставание больше, %", "");
  expect(button("Проба")).toHaveProperty("disabled", true);
  input("Отставание больше, %", "10.5");
  for (const n of ["9", "86401", "10.5"]) {
    input("Интервал проверки, с", n);
    expect(button("Проба")).toHaveProperty("disabled", true);
  }
  input("Интервал проверки, с", "10");
  expect(client.previewEvent).not.toHaveBeenCalled();
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.slice(0, 2)).toEqual(["current", csv]);
  expect(view.getByText("Орел.csv · 18%")).toBeTruthy();
  expect(client.createSchedule).not.toHaveBeenCalled();
  select("Событие", "deleted");
  expect(view.queryByText(match.detail)).toBeNull();
  expect(button("Проба")).toHaveProperty("disabled", true);
  select("Событие", "created");
  input("Название", task.title);
  select("Тип задачи", "reminder");
  input("Текст уведомления", "Проверьте план");
  expect(view.getByText(/сводку события без обращения к модели/)).toBeTruthy();
  fireEvent.click(view.getByLabelText("Показать уведомление"));
  await click("Включить правило");
  expect(client.createSchedule.mock.calls[0]?.[1]).toMatchObject({
    title: task.title,
    text: "Проверьте план",
    kind: "reminder",
    rule: csv,
    delivery: "local",
    notify: false,
  });
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

test("сайт принимает публичный HTTPS без секретов, смена источника сохраняет введённые поля", async () => {
  const { view, client, click, input, select, button } = await setup();
  await click("Новая задача");
  await click("Вручную");
  select("Повтор", "event");
  await click("Сайт");
  expect(view.getByPlaceholderText("https://example.com/blog")).toBeTruthy();
  input("Название", "Новости");
  input("Что сделать", "Составь обзор");
  for (const url of [
    "http://example.com",
    "https://login:pass@example.com",
    "https://example.com/?token=demo",
  ]) {
    input("Адрес сайта", url);
    expect(button("Проба")).toHaveProperty("disabled", true);
    expect(button("Включить правило")).toHaveProperty("disabled", true);
  }
  input("Адрес сайта", "https://example.com/blog");
  select("Условие", "any");
  input("Слова через запятую", "Луна,,релиз");
  expect(button("Проба")).toHaveProperty("disabled", true);
  input("Слова через запятую", "Луна, обновление");
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.[1]).toEqual(web);
  await click("Файл");
  expect(view.getByLabelText("Интервал проверки, с")).toHaveProperty("value", "60");
  await click("Сайт");
  select("Событие", "change");
  select("Условие", "all");
  for (const n of ["59", "604801"]) {
    input("Интервал проверки, с", n);
    expect(button("Проба")).toHaveProperty("disabled", true);
  }
  input("Интервал проверки, с", "604800");
  await click("Включить правило");
  expect(client.createSchedule.mock.calls[0]?.[1]).toMatchObject({
    kind: "agent",
    text: "Составь обзор",
    rule: {
      type: "event",
      source: { type: "web", mode: "change", url: "https://example.com/blog" },
      condition: { type: "all", text: "Луна, обновление" },
      intervalSeconds: 604800,
    },
  });
});

test("нет автоматической пробы или создания чата, устаревшие ответы отбрасываются", async () => {
  const { view, client, click, input, select } = await setup();
  await click("Новая задача");
  await click("Вручную");
  select("Повтор", "event");
  select("Чат", "");
  expect(view.queryByRole("button", { name: "Проба" })).toBeNull();
  expect(client.createSession).not.toHaveBeenCalled();
  select("Чат", "original");
  await view.findByRole("button", { name: "Проба" });
  const pending = Promise.withResolvers<EventPreview>();
  client.previewEvent.mockImplementationOnce(() => pending.promise);
  expect(client.previewEvent).not.toHaveBeenCalled();
  await click("Проба");
  const call = client.previewEvent.mock.calls[0];
  expect(call?.[0]).toBe("original");
  expect(view.getByText("Проверяю…")).toHaveProperty("disabled", true);
  input("Маска имени", "*.pdf");
  expect(call?.[2]?.aborted).toBe(true);
  client.previewEvent.mockResolvedValueOnce({
    status: "skip",
    detail: "Нет совпадений.",
    examples: [],
  });
  await click("Проба");
  await act(async () => pending.resolve(match));
  expect(view.getByText("Нет совпадений.")).toBeTruthy();
  expect(view.queryByText(match.detail)).toBeNull();
  select("Чат", "current");
  await view.findByRole("button", { name: "Проба" });
  expect(view.queryByText("Нет совпадений.")).toBeNull();
  expect(client.previewEvent).toHaveBeenCalledTimes(2);
  expect(client.createSchedule).not.toHaveBeenCalled();
});

test("проба не переходит на другое поручение с тем же правилом в том же чате", async () => {
  const { client, click, view } = await setup([
    task,
    { ...task, id: "other", title: "Второе", text: "Другая задача" },
  ]);
  await click(/Подробнее · Контроль/);
  await click("Проба");
  expect(view.getByText(match.detail)).toBeTruthy();
  await click("Подробнее · Второе");
  expect(view.queryByText(match.detail)).toBeNull();
  const pending = Promise.withResolvers<EventPreview>();
  client.previewEvent.mockImplementationOnce(() => pending.promise);
  await click("Проба");
  await click(/Подробнее · Контроль/);
  expect(client.previewEvent.mock.calls[1]?.[2]?.aborted).toBe(true);
  await act(async () => pending.resolve(match));
  expect(view.queryByText(match.detail)).toBeNull();
  expect(client.previewEvent).toHaveBeenCalledTimes(2);
});

test("после тихих проверок остаётся интервал без прошедшего срока и опроса списка", async () => {
  const timer = spyOn(window, "setInterval");
  try {
    const start = Date.now();
    setSystemTime(start);
    const { view, click, client } = await setup([{ ...task, nextAt: start + 10_000 }]);
    await click(/Подробнее · Контроль/);
    expect(view.getByText(/Следующая проверка/)).toBeTruthy();
    const tick = timer.mock.calls.find(([, ms]) => ms === 30_000)?.[0];
    if (typeof tick !== "function") throw Error("Нет локального таймера");
    setSystemTime(start + 30_000);
    await act(async () => {
      tick();
    });
    expect(view.queryByText(/Следующая проверка/)).toBeNull();
    expect(view.getByText(/интервал 10 с/)).toBeTruthy();
    expect(client.planner).toHaveBeenCalledTimes(1);
  } finally {
    timer.mockRestore();
    setSystemTime();
  }
});

test("сигнал с nextAt=null ожидает точное имя, проба показывает инструкцию", async () => {
  const { client, view, click, select, input } = await setup([
    { ...task, rule: signal, nextAt: null },
  ]);
  expect(view.getByText("Ожидает сигнала")).toBeTruthy();
  await click(/Подробнее · Контроль/);
  expect(view.queryByText("Без даты")).toBeNull();
  expect(view.queryByText(/Следующая проверка|Запустить сейчас|Проверить сейчас|UTC/)).toBeNull();
  client.previewEvent.mockResolvedValueOnce({
    status: "empty",
    detail: "Нужен сигнал из API.",
    examples: [],
  });
  await click("Проба");
  expect(view.getByText("Нужен сигнал из API.")).toBeTruthy();
  expect(client.changeSchedule).not.toHaveBeenCalled();
  await click(/^Когда/);
  expect(view.queryByLabelText(/Интервал проверки/)).toBeNull();
  input("Имя сигнала", "Готово EN");
  select("Условие", "contains");
  input("Фраза", "проверено");
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.[3]?.rule).toEqual({
    type: "event",
    source: { type: "signal", name: "Готово EN" },
    intervalSeconds: 60,
    condition: { type: "contains", text: "проверено" },
  });
});

test("ручная проверка новых изменений и проба текущих данных — разные операции", async () => {
  const { view, client, click } = await setup([task]);
  await click(/Подробнее · Контроль/);
  expect(view.getByText(/Следующая проверка/)).toBeTruthy();
  expect(client.previewEvent).not.toHaveBeenCalled();
  client.previewEvent.mockResolvedValueOnce({
    status: "error",
    detail: "Проверьте столбец «Факт».",
    examples: [],
  });
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.slice(0, 2)).toEqual(["original", csv]);
  expect(client.changeSchedule).not.toHaveBeenCalled();
  expect(view.getByText("Проверьте столбец «Факт».")).toBeTruthy();
  await click("Проверить сейчас");
  expect(client.changeSchedule.mock.calls).toEqual([["rule", 7, "run"]]);
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

test("видна выбранная подпапка и единственное пояснение для уведомления", async () => {
  const { view, click } = await setup([
    {
      ...task,
      kind: "reminder",
      rule: {
        ...csv,
        source: {
          type: "file",
          folder: "Выгрузки/Январь",
          pattern: "*.csv",
          event: "created",
          recursive: false,
        },
      },
    },
  ]);
  const list = within(view.getByRole("region", { name: "Расписание" }));
  expect(list.getByText(/Выгрузки\/Январь\/\*\.csv/)).toBeTruthy();
  await click(/Подробнее · Контроль/);
  const details = view.getByRole("complementary");
  expect(details.textContent?.match(/без обращения к модели/gi)).toHaveLength(1);
  expect(details.textContent).not.toContain("· Куда ·");
});

test("режим online с разрешёнными адресами не требует открытого Telegram", async () => {
  const { client, click, button, view } = await setup([{ ...task, rule: web }], "restricted");
  await click(/Подробнее · Контроль/);
  expect(button("Проба")).toHaveProperty("disabled", false);
  expect(view.container.textContent).not.toContain("Telegram");
  expect(client.previewEvent).not.toHaveBeenCalled();
});

test("при списке разрешённых адресов новый чат создаётся только при сохранении веб-правила", async () => {
  const { client, click, select, input, button, view } = await setup([], "restricted");
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  await click("Сайт");
  input("Название", "Новости");
  input("Что сделать", "Подготовь обзор");
  input("Адрес сайта", "https://example.com/blog");
  await act(async () => {
    select("Чат", "");
  });
  expect(button("Сайт")).toHaveProperty("disabled", false);
  expect(view.queryByRole("button", { name: "Проба" })).toBeNull();
  expect(client.createSession).not.toHaveBeenCalled();
  expect(client.previewEvent).not.toHaveBeenCalled();
  await click("Включить правило");
  expect(client.createSession).toHaveBeenCalledTimes(1);
  expect(client.createSchedule.mock.calls[0]?.[0]).toBe("new");
  expect(client.createSchedule.mock.calls[0]?.[1].rule).toMatchObject({ source: web.source });
});

test("новый чат без открытой сессии требует подтверждения online через локальный каталог", async () => {
  const { client, click, select, button } = await setup([], "restricted", null);
  const mode = Promise.withResolvers<{ mode: string }>();
  client.listPlugins.mockImplementation(() => mode.promise);
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  select("Проект", "/test");
  expect(button("Сайт")).toHaveProperty("disabled", true);
  await act(async () => mode.resolve({ mode: "online" }));
  expect(button("Сайт")).toHaveProperty("disabled", false);
  expect(client.listPlugins.mock.calls.at(-1)?.[0]).toBe("original");
  expect(client.createSession).not.toHaveBeenCalled();
  expect(client.previewEvent).not.toHaveBeenCalled();
});

test("при закрытом канале без доступных чатов нельзя подтвердить online или создать чат для проверки", async () => {
  const { client, click, button } = await setup([], "restricted", null);
  client.listAllSessions = async () => [];
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  expect(button("Сайт")).toHaveProperty("disabled", true);
  expect(client.listPlugins).not.toHaveBeenCalled();
  expect(client.createSession).not.toHaveBeenCalled();
  expect(client.previewEvent).not.toHaveBeenCalled();
});

test("повторная проверка режима сохраняет пробу при focus и SSE, отзыв доступа её убирает", async () => {
  const { client, click, button, view } = await setup([{ ...task, rule: web }], "restricted");
  await click(/Подробнее · Контроль/);
  const pending = Promise.withResolvers<EventPreview>();
  client.previewEvent.mockImplementationOnce(() => pending.promise);
  await click("Проба");
  await act(async () => {
    window.dispatchEvent(new Event("luna-planner-change"));
  });
  expect(client.previewEvent.mock.calls[0]?.[2]?.aborted).toBe(false);
  await act(async () => pending.resolve(match));
  const mode = Promise.withResolvers<{ mode: string }>();
  client.listPlugins.mockImplementationOnce(() => mode.promise);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(button("Проба")).toHaveProperty("disabled", true);
  expect(button("Проверить сейчас")).toHaveProperty("disabled", true);
  await act(async () => mode.resolve({ mode: "online" }));
  expect(view.getByText(match.detail)).toBeTruthy();
  expect(button("Проба")).toHaveProperty("disabled", false);
  client.listPlugins.mockResolvedValueOnce({ mode: "intranet" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(view.queryByText(match.detail)).toBeNull();
  expect(view.queryByText("Проба")).toBeNull();
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

test("переход «Когда» ставит фокус на «Сайт» после разрешения сети ровно один раз", async () => {
  const { client, view, click, button } = await setup([{ ...task, rule: web }], "restricted");
  await click(/Подробнее · Контроль/);
  const mode = Promise.withResolvers<{ mode: string }>();
  client.listPlugins.mockImplementationOnce(() => mode.promise);
  await click(/^Когда/);
  expect(button("Сайт")).toHaveProperty("disabled", true);
  await act(async () => mode.resolve({ mode: "online" }));
  expect(document.activeElement === button("Сайт")).toBe(true);
  const url = view.getByLabelText("Адрес сайта");
  url.focus();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(document.activeElement === url).toBe(true);
});

test("поздний ответ о сети не отнимает фокус у пользователя", async () => {
  const { client, view, click } = await setup([{ ...task, rule: web }], "restricted");
  await click(/Подробнее · Контроль/);
  const mode = Promise.withResolvers<{ mode: string }>();
  client.listPlugins.mockImplementationOnce(() => mode.promise);
  await click(/^Когда/);
  const text = view.getByLabelText("Что сделать");
  text.focus();
  await act(async () => mode.resolve({ mode: "online" }));
  expect(document.activeElement === text).toBe(true);
});

function Cards({ client }: { client: LunaClient }) {
  const cards = useChatSchedules(client, task.sessionId, true);
  return <>{cards?.("turn")}</>;
}

test("чат сохраняет пробу при обновлении доступа и блокирует веб при сбое каталога", async () => {
  const client = {
    ...fake([], true, true),
    sessionSchedules: async () => [{ ...task, state: "draft", rule: web, turnId: "turn" }],
  };
  const view = render(<Cards client={client as unknown as LunaClient} />);
  const probe = await view.findByRole("button", { name: "Проба" });
  await act(async () => {
    fireEvent.click(probe);
  });
  const mode = Promise.withResolvers<{ mode: string }>();
  client.listPlugins.mockImplementationOnce(() => mode.promise);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(view.getByText("Включить правило")).toHaveProperty("disabled", true);
  await act(async () => mode.resolve({ mode: "online" }));
  expect(view.getByText(match.detail)).toBeTruthy();
  expect(view.getByText("Включить правило")).toHaveProperty("disabled", false);
  client.listPlugins.mockRejectedValueOnce(new Error("Сбой каталога"));
  await act(async () => {
    window.dispatchEvent(new Event("luna-planner-change"));
  });
  expect(view.queryByText("Проба")).toBeNull();
  expect(view.queryByText(match.detail)).toBeNull();
  expect(view.getByText("Включить правило")).toHaveProperty("disabled", true);
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

for (const mode of ["offline", "closed"] as const) {
  test(`${mode} · веб недоступен в списке, деталях и редакторе`, async () => {
    const { client, view, click, button } = await setup(
      [{ ...task, rule: web, state: "paused" }],
      mode,
    );
    expect(button(/Возобновить · Контроль/)).toHaveProperty("disabled", true);
    await click(/Подробнее · Контроль/);
    expect(view.queryByText("Проверить сейчас")).toBeNull();
    expect(view.queryByText("Проба")).toBeNull();
    await click("Изменить поручение");
    expect(button("Сайт")).toHaveProperty("disabled", true);
    expect(button("Сохранить")).toHaveProperty("disabled", true);
    await click("Сигнал");
    expect(view.getByLabelText("Имя сигнала")).toBeTruthy();
    expect(client.previewEvent).not.toHaveBeenCalled();
    if (mode === "offline") expect(client.channels).not.toHaveBeenCalled();
  });
}

test("чат показывает правило, пробу, переход к условию и отдельное подтверждение черновика", async () => {
  const client = fake([]);
  const view = render(
    <ChatSchedule
      task={{ ...task, kind: "reminder", state: "draft", nextAt: null }}
      client={client}
    />,
  );
  const card = within(view.getByRole("region", { name: task.title }));
  expect(card.getByText("Напоминание · Чат Luna")).toBeTruthy();
  expect(card.getAllByText(/без обращения к модели/i)).toHaveLength(1);
  expect(card.getByText("Когда")).toBeTruthy();
  expect(card.getByText("Тогда")).toBeTruthy();
  expect(card.getByText(/больше 10,5%/)).toBeTruthy();
  expect(card.queryByText(/UTC|после пробуждения/)).toBeNull();
  expect(client.previewEvent).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(card.getByText("Проба"));
  });
  expect(card.getByText(match.detail)).toBeTruthy();
  const opened = mock((_detail: unknown) => {});
  const open = (event: Event) => opened((event as CustomEvent).detail);
  window.addEventListener("luna-open-planner", open);
  try {
    fireEvent.click(card.getByText("Если"));
    expect(opened).toHaveBeenCalledWith({ id: task.id, field: "condition" });
  } finally {
    window.removeEventListener("luna-open-planner", open);
  }
  expect(client.changeSchedule).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(card.getByText("Включить правило"));
  });
  expect(client.changeSchedule.mock.calls).toEqual([["rule", 7, "approve"]]);
});

const criterion = "Вышла новая модель OpenAI, исключи слухи";
const semantic = { type: "semantic", text: criterion } as const;

function description(control: HTMLElement) {
  return control
    .getAttribute("aria-describedby")
    ?.split(" ")
    .map((id) => document.getElementById(id)?.textContent)
    .join(" ");
}

test("смена повтора сохраняет оба условия, при перепроверке сети сайт ожидает решения", async () => {
  const { view, client, click, input, select, button } = await setup();
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  input("Название", "Старт продаж");
  select("Тип задачи", "reminder");
  input("Текст уведомления", "Новый выпуск");
  await click("Сайт");
  input("Адрес сайта", web.source.type === "web" ? web.source.url : "");
  select("Условие", "any");
  input("Слова через запятую", "Луна, запуск");
  fireEvent.click(view.getByRole("radio", { name: "По смыслу" }));
  input("Что считать совпадением", criterion);
  fireEvent.click(view.getByRole("radio", { name: "По правилам" }));
  select("Повтор", "repeat");
  select("Повтор", "event");
  expect(view.getByLabelText("Слова через запятую")).toHaveProperty("value", "Луна, запуск");
  fireEvent.click(view.getByRole("radio", { name: "По смыслу" }));
  expect(view.getByLabelText("Что считать совпадением")).toHaveProperty("value", criterion);
  expect(button("Включить правило")).toHaveProperty("disabled", false);
  const mode = Promise.withResolvers<ChannelStatus>();
  client.channels.mockImplementationOnce(() => mode.promise);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(button("Проба")).toHaveProperty("disabled", true);
  expect(button("Включить правило")).toHaveProperty("disabled", true);
  await act(async () => mode.resolve({ state: "closed", projects: [] }));
  expect(view.queryByText("Проба")).toBeNull();
  expect(client.previewEvent).not.toHaveBeenCalled();
});

test("«Если» хранит два черновика и передаёт в пробу и напоминание только выбранное условие", async () => {
  const { view, client, click, input, select, button } = await setup();
  await click(/События/);
  await click("Новая задача");
  await click("Вручную");
  select("Тип задачи", "reminder");
  input("Название", "Релиз");
  input("Текст уведомления", "Подробности релиза");
  await click("Сайт");
  input("Адрес сайта", "https://example.com/blog");
  select("Условие", "any");
  input("Слова через запятую", "Луна, обновление");
  const group = within(view.getByRole("group", { name: "Если" }));
  const rules = group.getByRole("radio", { name: "По правилам", checked: true });
  const meaning = group.getByRole("radio", { name: "По смыслу", checked: false });
  fireEvent.click(meaning);
  expect(group.queryByLabelText("Слова через запятую")).toBeNull();
  const field = group.getByRole("textbox", { name: "Что считать совпадением" });
  expect(description(field)).toContain("0 из 512");
  expect(button("Проба")).toHaveProperty("disabled", true);
  expect(field).toHaveProperty("maxLength", 512);
  expect(field).toHaveProperty("value", "");
  expect(field).toHaveProperty("placeholder", criterion);
  expect(view.queryByText(/без обращения к модели/i)).toBeNull();
  expect(description(button("Включить правило"))).toContain("без второго запроса");
  expect(description(button("Проба"))).toContain("без доступа к истории и инструментам");
  expect(description(button("Проба"))).toContain("только если есть данные");
  expect(description(button("Проба"))).toContain("токены");
  for (const value of ["   ", "я".repeat(513)]) {
    fireEvent.input(field, { target: { value } });
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(description(field)).toContain("512");
    expect(button("Проба")).toHaveProperty("disabled", true);
    expect(button("Включить правило")).toHaveProperty("disabled", true);
  }
  fireEvent.input(field, { target: { value: "я".repeat(512) } });
  expect(button("Проба")).toHaveProperty("disabled", false);
  fireEvent.input(field, { target: { value: criterion.replace(", ", ",\n") } });
  expect(client.previewEvent).not.toHaveBeenCalled();
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.slice(0, 2)).toEqual([
    "current",
    { ...web, condition: semantic },
  ]);
  expect(client.createSchedule).not.toHaveBeenCalled();
  expect(view.getByText(match.detail)).toBeTruthy();
  fireEvent.click(rules);
  expect(view.queryByText(match.detail)).toBeNull();
  expect(group.getByLabelText("Слова через запятую")).toHaveProperty("value", "Луна, обновление");
  expect(description(button("Проба"))).toContain("без модели");
  fireEvent.click(meaning);
  expect(group.getByRole("textbox")).toHaveProperty("value", criterion);
  select("Событие", "change");
  await click("Включить правило");
  expect(client.createSchedule.mock.calls[0]?.[1]).toMatchObject({
    kind: "reminder",
    text: "Подробности релиза",
    rule: { source: { type: "web", mode: "change" }, condition: semantic },
  });
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

test("смысловая проверка файла в закрытой сети сохраняет порог CSV и отменяет старую пробу", async () => {
  const { view, client, click, button } = await setup([task], "closed");
  await click(/Подробнее · Контроль/);
  await click(/^Если/);
  fireEvent.click(view.getByRole("radio", { name: "По смыслу" }));
  const field = view.getByRole("textbox", { name: "Что считать совпадением" });
  fireEvent.input(field, { target: { value: " Есть риск задержки " } });
  expect(button("Сайт")).toHaveProperty("disabled", true);
  expect(description(button("Сохранить"))).toContain("Только при совпадении");
  const pending = Promise.withResolvers<EventPreview>();
  client.previewEvent.mockImplementationOnce(() => pending.promise);
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.[1]).toEqual({
    ...csv,
    condition: { type: "semantic", text: "Есть риск задержки" },
  });
  fireEvent.click(view.getByRole("radio", { name: "По правилам" }));
  expect(client.previewEvent.mock.calls[0]?.[2]?.aborted).toBe(true);
  await act(async () => pending.resolve(match));
  expect(view.queryByText(match.detail)).toBeNull();
  expect(view.getByLabelText("Отставание больше, %")).toHaveProperty("value", "10.5");
  expect(client.changeSchedule).not.toHaveBeenCalled();
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});

test("сигнал по смыслу открывает критерий по «Если», проба показывает только пример API", async () => {
  const rule = { ...signal, condition: semantic };
  const { view, client, click, button } = await setup(
    [{ ...task, rule, state: "paused" }],
    "offline",
  );
  expect(description(button(/Возобновить · Контроль/))).toContain("Модель чата");
  await click(/Подробнее · Контроль/);
  expect(button(/^Если/).textContent).toContain(criterion);
  expect(description(button("Проба"))).toContain("Без отправки сигнала и вызова модели");
  client.previewEvent.mockResolvedValueOnce({
    status: "empty",
    detail: "Пример запроса",
    examples: ["luna emit --session original"],
  });
  await click("Проба");
  expect(client.previewEvent.mock.calls[0]?.[1]).toEqual(rule);
  expect(view.getByText("Как передать сигнал")).toBeTruthy();
  expect(view.getByText("luna emit --session original")).toBeTruthy();
  expect(client.changeSchedule).not.toHaveBeenCalled();
  await click(/^Если/);
  const field = view.getByRole("textbox", { name: "Что считать совпадением" });
  expect(document.activeElement === field).toBe(true);
  expect(field).toHaveProperty("value", criterion);
  expect(view.getByRole("radio", { name: "По смыслу", checked: true })).toBeTruthy();
  fireEvent.input(field, { target: { value: "Сборка завершилась с предупреждениями" } });
  await click("Сохранить");
  expect(client.changeSchedule.mock.calls[0]?.[3]?.rule).toEqual({
    ...rule,
    condition: { type: "semantic", text: "Сборка завершилась с предупреждениями" },
  });
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
  expect(client.channels).not.toHaveBeenCalled();
});

test("чат до пробы и включения объясняет доступ модели, при запрете сети веб остаётся закрыт", async () => {
  const client = fake([]);
  const rule = { ...web, condition: semantic };
  const draft = { ...task, rule, kind: "reminder", state: "draft" } as const;
  const view = render(<ChatSchedule task={draft} client={client} />);
  const enable = () => view.getByRole("button", { name: "Включить правило" });
  expect(enable()).toHaveProperty("disabled", true);
  expect(view.queryByText("Проба")).toBeNull();
  view.rerender(<ChatSchedule task={draft} client={client} webAvailable />);
  expect(view.getByText("По смыслу")).toBeTruthy();
  expect(view.getByText(criterion)).toBeTruthy();
  expect(view.queryByText(/без обращения к модели/i)).toBeNull();
  expect(description(enable())).toContain("сводка совпадения");
  expect(description(enable())).toContain("Модель чата");
  expect(client.previewEvent).not.toHaveBeenCalled();
  client.previewEvent.mockResolvedValueOnce({
    status: "empty",
    detail: "Нет публикаций",
    examples: [],
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Проба" }));
  });
  expect(view.getByText("Нет данных для пробы")).toBeTruthy();
  expect(client.previewEvent.mock.calls[0]?.slice(0, 2)).toEqual(["original", rule]);
  expect(client.changeSchedule).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(enable());
  });
  expect(client.changeSchedule.mock.calls).toEqual([["rule", 7, "approve"]]);
  expect(client.previewEvent).toHaveBeenCalledTimes(1);
});
