/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { EventPreview, ScheduledTask } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import {
  ChatSchedule,
  useChatSchedules,
} from "../../src/renderer/src/components/ChatSchedules.tsx";
import { withDom } from "./setup.ts";

withDom();

const daily = {
  id: "weather",
  sessionId: "chat",
  turnId: "turn",
  title: "Прогрев машины",
  text: "Проверь погоду",
  project: "Личное",
  profile: "Основной",
  access: "ask",
  revision: 7,
  state: "active",
  running: false,
  rule: { type: "repeat", days: [0, 1, 2, 3, 4, 5, 6], time: "07:00" },
  zone: "Europe/Moscow",
  nextAt: Date.UTC(2090, 0, 1, 4),
  miss: "once",
  notify: true,
} satisfies ScheduledTask;
const external: ScheduledTask = {
  ...daily,
  kind: "reminder",
  delivery: "both",
  binding: { id: "owner", version: 3, projectKey: "home" },
};
const event = {
  ...daily,
  id: "news",
  title: "Новые публикации",
  rule: {
    type: "event",
    source: { type: "web", mode: "posts", url: "https://example.com/blog" },
    intervalSeconds: 900,
    condition: { type: "semantic", text: "Вышла новая версия" },
  },
} satisfies ScheduledTask;

function fake() {
  return {
    changeSchedule: mock(async (..._args: Parameters<LunaClient["changeSchedule"]>) => {}),
    previewEvent: mock(
      async (..._args: Parameters<LunaClient["previewEvent"]>): Promise<EventPreview> => ({
        status: "empty",
        detail: "Публикаций нет",
        examples: [],
      }),
    ),
  };
}

async function click(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

test("ежедневная задача занимает одну строку, быстрая правка сохраняет параметры и возвращает фокус", async () => {
  const client = fake();
  const ui = render(<ChatSchedule task={daily} client={client} />);
  const link = ui.getByRole("button", { name: "Каждый день в 07:00" });
  expect(ui.container.textContent).toBe("Каждый день в 07:00");
  expect(link.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(link);
  expect(link.getAttribute("aria-expanded")).toBe("true");
  const time = ui.getByLabelText("Время");
  expect(document.getElementById(link.getAttribute("aria-controls") ?? "")?.contains(time)).toBe(
    true,
  );
  expect(ui.queryByLabelText("Тип задачи")).toBeNull();
  fireEvent.input(time, { target: { value: "08:35" } });
  await click(ui.getByText("Готово"));
  expect(client.changeSchedule.mock.calls).toEqual([
    [
      daily.id,
      7,
      "edit",
      {
        title: daily.title,
        text: daily.text,
        zone: daily.zone,
        miss: daily.miss,
        notify: true,
        rule: { ...daily.rule, time: "08:35" },
      },
    ],
  ]);
  expect(document.activeElement === link).toBe(true);
  expect(link.getAttribute("aria-expanded")).toBe("false");
});

test("разовое напоминание требует подтверждения, Esc отменяет правку, завершённое ведёт в историю", async () => {
  const client = fake();
  const once: ScheduledTask = {
    ...daily,
    kind: "reminder",
    rule: { type: "once", date: "2090-01-01", time: "07:00:32" },
  };
  const ui = render(
    <ChatSchedule task={{ ...once, state: "draft", draftDelayMs: 2000 }} client={client} />,
  );
  expect(ui.getByText("Через 2 с после подтверждения")).toBeTruthy();
  await click(ui.getByText("Запланировать"));
  expect(client.changeSchedule.mock.calls).toEqual([[daily.id, 7, "approve"]]);
  ui.rerender(<ChatSchedule task={{ ...once, revision: 8 }} client={client} />);
  const link = ui.getByRole("button", { name: "2090-01-01 в 07:00:32" });
  fireEvent.click(link);
  const date = ui.getByLabelText("Дата");
  date.focus();
  fireEvent.input(date, { target: { value: "2090-02-01" } });
  fireEvent.keyDown(date, { key: "Escape" });
  expect(document.activeElement === link).toBe(true);
  fireEvent.click(link);
  expect(ui.getByLabelText("Дата")).toHaveProperty("value", "2090-01-01");
  ui.rerender(<ChatSchedule task={{ ...once, state: "done", nextAt: null }} client={client} />);
  expect(ui.getByRole("button", { name: "История запуска" })).toBeTruthy();
  expect(ui.queryByLabelText("Время")).toBeNull();
  expect(client.changeSchedule).toHaveBeenCalledTimes(1);
});

test("пауза и возобновление без правок используют актуальную ревизию", async () => {
  const client = fake();
  const ui = render(<ChatSchedule task={daily} client={client} />);
  fireEvent.click(ui.getByRole("button"));
  await click(ui.getByText("На паузу"));
  ui.rerender(
    <ChatSchedule
      task={{ ...daily, revision: 8, state: "paused", nextAt: null }}
      client={client}
    />,
  );
  expect(ui.getByText("На паузе · Каждый день в 07:00")).toBeTruthy();
  expect(ui.getByLabelText("Время")).toHaveProperty("value", "07:00");
  await click(ui.getByText("Возобновить"));
  expect(client.changeSchedule.mock.calls).toEqual([
    [daily.id, 7, "pause"],
    [daily.id, 8, "resume"],
  ]);
});

test("до сохранения нового времени возобновить старое расписание нельзя", async () => {
  const client = fake();
  const paused = { ...daily, state: "paused", nextAt: null } as const;
  const ui = render(<ChatSchedule task={paused} client={client} />);
  fireEvent.click(ui.getByRole("button"));
  const time = ui.getByLabelText("Время");
  const resume = ui.getByText("Возобновить");
  fireEvent.input(time, { target: { value: "10:00" } });
  expect(resume).toHaveProperty("disabled", true);
  expect(ui.getByText(/сначала сохраните/i)).toBeTruthy();
  await click(resume);
  expect(client.changeSchedule).not.toHaveBeenCalled();
  fireEvent.input(time, { target: { value: "07:00" } });
  expect(resume).toHaveProperty("disabled", false);
  fireEvent.input(time, { target: { value: "10:00" } });
  await click(ui.getByText("Готово"));
  const rule = { ...daily.rule, time: "10:00" };
  expect(client.changeSchedule.mock.calls[0]).toEqual([
    daily.id,
    7,
    "edit",
    expect.objectContaining({ rule }),
  ]);
  ui.rerender(<ChatSchedule task={{ ...paused, rule, revision: 8 }} client={client} />);
  fireEvent.click(ui.getByRole("button", { name: /10:00/ }));
  await click(ui.getByText("Возобновить"));
  expect(client.changeSchedule.mock.calls[1]).toEqual([daily.id, 8, "resume"]);
});

test("внешний получатель виден сразу, смена ревизии и проверка привязки защищают правку", async () => {
  const client = fake();
  const card = (task: ScheduledTask, checking = false) => (
    <ChatSchedule task={task} client={client} visible recipient="@owner" checking={checking} />
  );
  const ui = render(card(external));
  expect(ui.getByText("Чат Luna и Telegram · @owner")).toBeTruthy();
  fireEvent.click(ui.getByRole("button"));
  fireEvent.input(ui.getByLabelText("Время"), { target: { value: "08:00" } });
  const paused = { ...external, state: "paused", revision: 9, nextAt: null } as const;
  ui.rerender(card(paused, true));
  expect(ui.getByLabelText("Время")).toHaveProperty("value", "08:00");
  expect(ui.getByRole("alert").textContent).toMatch(/расписание изменилось/i);
  fireEvent.click(ui.getByText("Сбросить правки"));
  expect(ui.getByLabelText("Время")).toHaveProperty("value", "07:00");
  expect(ui.getByText("Возобновить")).toHaveProperty("disabled", true);
  expect(ui.getByText("Готово")).toHaveProperty("disabled", true);
  ui.rerender(card(paused));
  fireEvent.input(ui.getByLabelText("Время"), { target: { value: "10:00" } });
  const pending = Promise.withResolvers<void>();
  client.changeSchedule.mockImplementationOnce(() => pending.promise);
  fireEvent.click(ui.getByText("Готово"));
  fireEvent.click(ui.getByText("Возобновить"));
  fireEvent.click(ui.getByText("Готово"));
  await act(async () => pending.resolve());
  expect(client.changeSchedule.mock.calls).toEqual([
    [
      daily.id,
      9,
      "edit",
      expect.objectContaining({
        delivery: "both",
        expectedBinding: "owner",
        kind: "reminder",
        notify: true,
        rule: { ...daily.rule, time: "10:00" },
      }),
    ],
  ]);
  ui.rerender(card({ ...paused, deliveryIssue: "revoked" }));
  expect(ui.getByRole("status").textContent).toContain("Доступ отозван");
  expect(ui.queryByText(/@owner/)).toBeNull();
  fireEvent.click(ui.getByRole("button"));
  expect(ui.queryByLabelText("Время")).toBeNull();
  expect(ui.getByText("Возобновить")).toHaveProperty("disabled", true);
});

test("при конфликте ввод остаётся до решения, сохранение берёт новую ревизию и данные задачи", async () => {
  const client = fake();
  const ui = render(<ChatSchedule task={daily} client={client} />);
  fireEvent.click(ui.getByRole("button"));
  fireEvent.input(ui.getByLabelText("Время"), { target: { value: "10:30" } });
  const changed = {
    ...daily,
    revision: 8,
    text: "Новый текст",
    rule: { ...daily.rule, time: "09:00" },
  };
  ui.rerender(<ChatSchedule task={changed} client={client} />);
  expect(ui.getByText("Каждый день в 09:00")).toBeTruthy();
  expect(ui.getByLabelText("Время")).toHaveProperty("value", "10:30");
  expect(ui.getByText("Готово")).toHaveProperty("disabled", true);
  await click(ui.getByText("Готово"));
  await click(ui.getByText("Оставить мои правки"));
  expect(client.changeSchedule).not.toHaveBeenCalled();
  expect(ui.queryByRole("alert")).toBeNull();
  await click(ui.getByText("Готово"));
  expect(client.changeSchedule.mock.calls[0]).toEqual([
    daily.id,
    8,
    "edit",
    expect.objectContaining({ text: changed.text, rule: { ...daily.rule, time: "10:30" } }),
  ]);
});

test("«Выбрать дни…» открывается с понедельника, при возврате сохраняются новые дни и ввод", async () => {
  const client = fake();
  const task = { ...daily, rule: { ...daily.rule, days: [1] } };
  const ui = render(<ChatSchedule task={task} client={client} />);
  const opened = mock((_id: string) => {});
  const open = (e: Event) => opened((e as CustomEvent).detail);
  window.addEventListener("luna-open-planner", open);
  try {
    fireEvent.click(ui.getByRole("button"));
    const repeat = ui.getByLabelText("Повтор") as HTMLSelectElement;
    const command = ui.getByRole("option", { name: "Выбрать дни…" }) as HTMLOptionElement;
    expect(repeat.selectedOptions[0]?.textContent).toBe("По понедельникам");
    expect(command.value).not.toBe(repeat.value);
    fireEvent.input(ui.getByLabelText("Время"), { target: { value: "08:15" } });
    fireEvent.change(repeat, { target: { value: command.value } });
    expect(opened.mock.calls).toEqual([[task.id]]);
    expect(ui.getByLabelText("Время")).toHaveProperty("value", "08:15");
    expect(client.changeSchedule).not.toHaveBeenCalled();
    const rule = { ...task.rule, days: [2, 4] };
    ui.rerender(<ChatSchedule task={{ ...task, revision: 8, rule }} client={client} />);
    fireEvent.click(ui.getByText("Оставить мои правки"));
    await click(ui.getByText("Готово"));
    expect(client.changeSchedule.mock.calls[0]?.[3]?.rule).toEqual({ ...rule, time: "08:15" });
  } finally {
    window.removeEventListener("luna-open-planner", open);
  }
});

test("смена типа черновика не обходит конфликт и не подтверждает задачу", () => {
  const client = fake();
  const task = { ...daily, state: "draft", kind: "agent" } as const;
  const ui = render(<ChatSchedule task={task} client={client} />);
  fireEvent.click(ui.getByTitle("Изменить время и повтор"));
  fireEvent.change(ui.getByLabelText("Тип задачи"), { target: { value: "reminder" } });
  ui.rerender(<ChatSchedule task={{ ...task, revision: 8 }} client={client} />);
  const kind = ui.getByLabelText("Тип задачи");
  expect(kind).toHaveProperty("value", "reminder");
  expect(kind).toHaveProperty("disabled", true);
  fireEvent.change(kind, { target: { value: "agent" } });
  expect(ui.getByText("Готово")).toHaveProperty("disabled", true);
  fireEvent.click(ui.getByText("Сбросить правки"));
  expect(kind).toHaveProperty("value", "agent");
  fireEvent.click(ui.getByText("Отмена"));
  expect(ui.getByText("Запланировать")).toBeTruthy();
  expect(client.changeSchedule).not.toHaveBeenCalled();
});

test("событие раскрывает детали и ручную пробу, запрет сети сразу виден и блокирует действия", async () => {
  const client = fake();
  const task = { ...event, state: "paused" } as const;
  const ui = render(<ChatSchedule task={event} client={client} webAvailable />);
  const link = ui.getByRole("button", { name: "По событию · Новые публикации" });
  expect(ui.queryByText("Проба")).toBeNull();
  fireEvent.click(link);
  expect(ui.getByText("Вышла новая версия")).toBeTruthy();
  expect(ui.queryByLabelText("Время")).toBeNull();
  expect(ui.getByText("На паузу")).toBeTruthy();
  ui.rerender(<ChatSchedule task={task} client={client} webAvailable />);
  const resume = ui.getByText("Возобновить");
  expect(
    document.getElementById(resume.getAttribute("aria-describedby") ?? "")?.textContent,
  ).toContain("Модель чата");
  expect(client.previewEvent).not.toHaveBeenCalled();
  await click(ui.getByText("Проба"));
  expect(client.previewEvent.mock.calls[0]?.slice(0, 2)).toEqual(["chat", task.rule]);
  expect(ui.getByText("Публикаций нет")).toBeTruthy();
  fireEvent.click(link);
  ui.rerender(<ChatSchedule task={task} client={client} />);
  expect(ui.getByRole("status").textContent).toContain("Сайты недоступны");
  fireEvent.click(link);
  expect(ui.queryByText("Проба")).toBeNull();
  expect(ui.getByText("Возобновить")).toHaveProperty("disabled", true);
  expect(client.changeSchedule).not.toHaveBeenCalled();
});

test("переход в планировщик доступен и из редактора, и без него при cron и выполнении", () => {
  const client = fake();
  const opened = mock((_id: string) => {});
  const open = (e: Event) => opened((e as CustomEvent).detail);
  window.addEventListener("luna-open-planner", open);
  try {
    const ui = render(<ChatSchedule task={daily} client={client} />);
    fireEvent.click(ui.getByRole("button"));
    fireEvent.click(ui.getByRole("button", { name: "Открыть в планировщике" }));
    expect(opened).toHaveBeenCalledWith(daily.id);
    ui.rerender(
      <ChatSchedule
        task={{ ...daily, rule: { type: "cron", cron: "0 7 * * *" } }}
        client={client}
      />,
    );
    fireEvent.click(ui.getByRole("button", { name: /Cron/ }));
    expect(ui.queryByLabelText("Время")).toBeNull();
    fireEvent.click(ui.getByText("В планировщик"));
    expect(opened).toHaveBeenCalledTimes(2);
    ui.rerender(<ChatSchedule task={{ ...daily, running: true }} client={client} />);
    expect(ui.getByText(/Выполняется/)).toBeTruthy();
    expect(ui.queryByLabelText("Время")).toBeNull();
    expect(ui.queryByText("На паузу")).toBeNull();
    expect(client.changeSchedule).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("luna-open-planner", open);
  }
});

function Cards({ client }: { client: LunaClient }) {
  const cards = useChatSchedules(client, "chat", true);
  return <>{cards?.("turn")}</>;
}

test("сбой чтения после возобновления блокирует повтор до успешного обновления", async () => {
  const paused: ScheduledTask = { ...daily, state: "paused", nextAt: null };
  const refresh = Promise.withResolvers<ScheduledTask[]>();
  const sessionSchedules = mock(async (): Promise<ScheduledTask[]> => [{ ...daily, revision: 8 }])
    .mockResolvedValueOnce([paused])
    .mockImplementationOnce(() => refresh.promise);
  const client = { ...fake(), sessionSchedules };
  const ui = render(<Cards client={client as unknown as LunaClient} />);
  fireEvent.click(await ui.findByRole("button", { name: /На паузе/ }));
  await click(ui.getByText("Возобновить"));
  expect(ui.getByText("Возобновить")).toHaveProperty("disabled", true);
  await act(async () => refresh.reject(new Error("offline")));
  expect(ui.getByRole("alert").textContent).toContain("Не удалось обновить расписание");
  expect(ui.getByText("Возобновить")).toHaveProperty("disabled", true);
  expect(ui.getByText("Готово")).toHaveProperty("disabled", true);
  await click(ui.getByText("Возобновить"));
  await click(ui.getByRole("button", { name: "Обновить" }));
  expect(ui.queryByRole("alert")).toBeNull();
  expect(ui.getByText("На паузу")).toHaveProperty("disabled", false);
  expect(client.changeSchedule.mock.calls).toEqual([[daily.id, 7, "resume"]]);
  expect(sessionSchedules).toHaveBeenCalledTimes(3);
});

test("задачи одного хода независимы, ошибка сохранения видна после сворачивания", async () => {
  const client = {
    ...fake(),
    sessionSchedules: async () => [daily, { ...daily, id: "other", title: "Кофе" }],
  };
  client.changeSchedule.mockRejectedValueOnce(new Error("conflict"));
  const ui = render(<Cards client={client as unknown as LunaClient} />);
  const first = within(await ui.findByRole("region", { name: daily.title }));
  const link = first.getByRole("button");
  fireEvent.click(link);
  expect(within(ui.getByRole("region", { name: "Кофе" })).queryByLabelText("Время")).toBeNull();
  fireEvent.input(first.getByLabelText("Время"), { target: { value: "11:30" } });
  await click(first.getByText("Готово"));
  fireEvent.click(link);
  expect(first.getByRole("alert").textContent).toContain("Не удалось");
});
