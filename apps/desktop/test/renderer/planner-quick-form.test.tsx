/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { ChannelStatus, ScheduleInput } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ChannelOffline } from "../../src/renderer/src/state/channel.ts";
import { Editor } from "../../src/renderer/src/views/planner/Editor.tsx";
import { withDom } from "./setup.ts";

withDom();

const connected: ChannelStatus = {
  state: "connected",
  account: "@first",
  binding: "first",
  projects: [{ path: "/project", access: "read" }],
};
const phrase = "В конце недели подведи итоги, если были изменения";
const suggestion: ScheduleInput = {
  kind: "agent",
  title: "Итоги недели",
  text: "Подведи итоги при наличии изменений.",
  rule: { type: "repeat", days: [5], time: "17:30" },
  zone: "UTC",
  miss: "once",
  notify: true,
  delivery: "local",
};

async function setup() {
  const suggest = mock(async (..._args: Parameters<LunaClient["suggestSchedule"]>) => suggestion);
  const client = {
    channels: async () => connected,
    listProjects: async () => [
      { name: "Проект", workdir: "/project", exists: true, kind: "project" },
    ],
    listAllSessions: async () =>
      ["current", "other"].map((id) => ({ id, title: id, workdir: "/project" })),
    state: async () => ({ access: "ask" }),
    suggestSchedule: suggest,
  };
  const save = mock((..._args: Parameters<ComponentProps<typeof Editor>["save"]>) => {});
  const now = Date.now();
  function editor({ channel = connected, checking = false, offline = false } = {}) {
    return (
      <ChannelOffline.Provider value={offline}>
        <Editor
          client={client as unknown as LunaClient}
          sessionId="current"
          task={null}
          startWithEvent={false}
          channel={channel}
          checking={checking}
          now={now}
          busy={false}
          error=""
          cancel={() => {}}
          save={save}
        />
      </ChannelOffline.Provider>
    );
  }
  const view = render(editor());
  await view.findByText(/Профиль и доступ · Основной/);
  const button = (name: string | RegExp) => view.getByRole("button", { name });
  const click = (name: string | RegExp) => fireEvent.click(button(name));
  const input = (label: string, value: string) =>
    fireEvent.input(view.getByLabelText(label), { target: { value } });
  const select = (label: string, value: string) =>
    fireEvent.change(view.getByLabelText(label), { target: { value } });
  const chooseChat = async (id: string) => {
    fireEvent.click(view.getByText("Чат", { selector: "summary span" }));
    await act(async () => {
      select("Чат", id);
    });
  };
  const update = (props: Parameters<typeof editor>[0]) => view.rerender(editor(props));
  return { view, button, click, input, select, chooseChat, update, suggest, save };
}

test("локальная фраза и смена чата не вызывают модель, сохранение только после проверки", async () => {
  const { view, input, chooseChat, click, suggest, save } = await setup();
  input("Что запланировать?", "По будням в 9:00 собери сводку");
  await chooseChat("other");
  click("Проверить");
  expect(view.getByRole("heading", { name: "Проверьте задачу" })).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  click("Запланировать");
  expect(suggest).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledTimes(1);
  const call = save.mock.calls[0];
  expect(call?.[0]).toMatchObject({
    kind: "agent",
    text: "Собери сводку",
    rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "09:00" },
    delivery: "local",
  });
  expect(await call?.[1]()).toBe("other");
  expect(call?.[2]).toBeUndefined();
});

test("таймер передаёт задержку от подтверждения третьим аргументом save", async () => {
  const { view, input, click, save, suggest } = await setup();
  input("Что запланировать?", "Напомни через 2 минуты выключить плиту");
  click("Проверить");
  expect(view.getByText("Через 2 мин после подтверждения", { selector: "strong" })).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  click("Запланировать");
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    kind: "reminder",
    text: "Выключить плиту",
    rule: { type: "once" },
  });
  expect(save.mock.calls[0]?.[2]).toBe(120_000);
  expect(suggest).not.toHaveBeenCalled();
});

test("отмена разбора оставляет исходную фразу даже после позднего ответа", async () => {
  const { view, input, click, suggest, save } = await setup();
  const late = Promise.withResolvers<ScheduleInput>();
  suggest.mockReturnValueOnce(late.promise);
  input("Что запланировать?", phrase);
  expect(suggest).not.toHaveBeenCalled();
  click("Разобрать с Луной");
  expect(suggest).toHaveBeenCalledTimes(1);
  click("Отменить разбор");
  expect(suggest.mock.calls[0]?.[3]?.aborted).toBe(true);
  await act(async () => late.resolve(suggestion));
  expect(view.getByLabelText("Что запланировать?")).toHaveProperty("value", phrase);
  expect(view.queryByText("Вернуться к черновику")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

test("ошибка разбора оставляет фразу для явной повторной попытки", async () => {
  const { view, chooseChat, input, click, suggest, save } = await setup();
  suggest.mockRejectedValueOnce(new Error("Сбой"));
  input("Что запланировать?", phrase);
  await chooseChat("other");
  expect(suggest).not.toHaveBeenCalled();
  click("Разобрать с Луной");
  expect((await view.findByRole("alert")).textContent).toContain("Не удалось разобрать фразу");
  expect(view.getByLabelText("Что запланировать?")).toHaveProperty("value", phrase);
  expect(suggest).toHaveBeenCalledTimes(1);
  click("Разобрать с Луной");
  await view.findByText("Проверьте задачу");
  expect(suggest).toHaveBeenCalledTimes(2);
  expect(view.queryByRole("alert")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

test("ответ прежнего чата не заменяет черновик нового чата", async () => {
  const { view, input, chooseChat, click, suggest, save } = await setup();
  const late = Promise.withResolvers<ScheduleInput>();
  suggest.mockReturnValueOnce(late.promise);
  input("Что запланировать?", phrase);
  click("Разобрать с Луной");
  await chooseChat("other");
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(suggest.mock.calls[0]?.[3]?.aborted).toBe(true);
  click("Разобрать с Луной");
  await view.findByText("Проверьте задачу");
  expect(suggest.mock.calls.map(([id, value]) => [id, value])).toEqual([
    ["current", phrase],
    ["other", phrase],
  ]);
  await act(async () => late.resolve({ ...suggestion, title: "Чужой отчёт" }));
  expect(save).not.toHaveBeenCalled();
  click("Запланировать");
  expect(save.mock.calls[0]?.[0]).toEqual(suggestion);
  expect(await save.mock.calls[0]?.[1]()).toBe("other");
});

test("краткая перепроверка канала не прерывает разбор в том же чате", async () => {
  const { input, click, update, suggest, save } = await setup();
  const pending = Promise.withResolvers<ScheduleInput>();
  suggest.mockReturnValueOnce(pending.promise);
  input("Что запланировать?", phrase);
  click("Разобрать с Луной");
  update({ checking: true });
  update({ checking: false });
  expect(suggest.mock.calls[0]?.[3]?.aborted).toBe(false);
  await act(async () => pending.resolve(suggestion));
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  click("Запланировать");
  expect(save.mock.calls[0]?.[0]).toEqual(suggestion);
});

test("офлайн скрыты оба веб-шаблона, для договоров сохраняется условие по смыслу", async () => {
  const { view, button, click, update, suggest, save } = await setup();
  const web = [/Прогрев машины/, /Новые модели OpenAI/];
  for (const name of web) expect(button(name)).toBeTruthy();
  update({ offline: true });
  for (const name of web) expect(view.queryByRole("button", { name })).toBeNull();
  click(/Новые договоры/);
  fireEvent.click(view.getByText("Когда"));
  expect(view.getByLabelText("По смыслу")).toHaveProperty("checked", true);
  expect(save).not.toHaveBeenCalled();
  click("Включить правило");
  expect(suggest).not.toHaveBeenCalled();
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    kind: "agent",
    rule: {
      type: "event",
      source: { type: "file", folder: "Входящие", pattern: "*.pdf", event: "created" },
      condition: { type: "semantic", text: "В документе есть договор со сроком оплаты." },
    },
  });
});

test("мастер сохраняет папку, условие и действие при переходах назад и вперёд", async () => {
  const { view, button, click, input, select, save, suggest } = await setup();
  click("Событие по шагам");
  expect(view.getByRole("heading", { name: /1 из 3 · Источник/ })).toBeTruthy();
  input("Папка проекта", "../Архив");
  expect(button("Далее")).toHaveProperty("disabled", true);
  input("Папка проекта", "Выгрузки");
  click("Далее");
  expect(view.getByRole("heading", { name: /2 из 3 · Условие/ })).toBeTruthy();
  select("Условие", "contains");
  expect(button("Далее")).toHaveProperty("disabled", true);
  input("Фраза", "Просрочено");
  click("Далее");
  expect(view.getByRole("heading", { name: /3 из 3 · Действие/ })).toBeTruthy();
  input("Название", "Проверка счетов");
  input("Что сделать", "Собери список счетов");
  click("К условию");
  expect(view.getByLabelText("Фраза")).toHaveProperty("value", "Просрочено");
  click("К источнику");
  expect(view.getByLabelText("Папка проекта")).toHaveProperty("value", "Выгрузки");
  click("Далее");
  click("Далее");
  expect(save).not.toHaveBeenCalled();
  click("Включить правило");
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    title: "Проверка счетов",
    text: "Собери список счетов",
    rule: {
      type: "event",
      source: { type: "file", folder: "Выгрузки" },
      condition: { type: "contains", text: "Просрочено" },
    },
  });
  expect(suggest).not.toHaveBeenCalled();
});

test("выход из мастера к шаблонам сохраняет расписание и ручные правки сводки", async () => {
  const { view, click, input, save, suggest } = await setup();
  click(/Сводка по проекту/);
  click("Вручную");
  input("Название", "Вечерняя сводка");
  input("Время", "19:15");
  click("Фраза и шаблоны");
  click("Событие по шагам");
  click("К шаблонам");
  click("Вернуться к черновику");
  expect(view.getByLabelText("Повтор")).toHaveProperty("value", "repeat");
  expect(save).not.toHaveBeenCalled();
  click("Запланировать");
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    title: "Вечерняя сводка",
    rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "19:15" },
  });
  expect(suggest).not.toHaveBeenCalled();
});

test("подсказка Telegram требует выбора получателя и повторного выбора после смены аккаунта", async () => {
  const { view, button, input, select, click, suggest, update, save } = await setup();
  suggest.mockResolvedValueOnce({ ...suggestion, delivery: "telegram", notify: false });
  input("Что запланировать?", "Подведи итоги недели и пришли в Telegram");
  click("Разобрать с Луной");
  await view.findByText("Проверьте задачу");
  expect(view.getByRole("alert").textContent).toContain("Выберите получателя");
  expect(view.getByLabelText("Куда")).toHaveProperty("value", "");
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  select("Куда", "telegram");
  expect(view.getByText(/Получатель · @first/)).toBeTruthy();
  expect(button("Запланировать")).toHaveProperty("disabled", false);
  update({ checking: true });
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  update({ channel: { ...connected, account: "@second", binding: "second" } });
  expect(view.getByLabelText("Куда")).toHaveProperty("value", "");
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  expect(save).not.toHaveBeenCalled();
  select("Куда", "telegram");
  expect(view.getByText(/Получатель · @second/)).toBeTruthy();
  click("Запланировать");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    delivery: "telegram",
    expectedBinding: "second",
  });
});

test("правки в сводке не сворачивают секцию, другой шаблон допускает возврат", async () => {
  const { view, click, input, save } = await setup();
  click(/Сводка по проекту/);
  const title = view.getByLabelText("Название");
  const group = title.closest("details");
  if (!group) throw new Error("Не найдена секция действия");
  group.open = true;
  input("Название", "");
  input("Название", "С");
  expect(group.open).toBe(true);
  input("Название", "Сводка с правками");
  click("Фраза и шаблоны");
  click(/Прогрев машины/);
  click("Вернуться к черновику");
  click("Запланировать");
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    title: "Сводка с правками",
    rule: { type: "repeat", time: "18:00" },
  });
});

test("шаблон погоды недоступен в закрытой сети, своё локальное поручение можно сохранить", async () => {
  const { view, button, click, update, input, suggest, save } = await setup();
  click(/Прогрев машины/);
  update({ offline: true });
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  click("Фраза и шаблоны");
  expect(view.queryByRole("button", { name: /Прогрев машины|Новые модели/ })).toBeNull();
  expect(button("Проверить")).toHaveProperty("disabled", true);
  click("Вернуться к черновику");
  const text = view.getByLabelText("Что сделать") as HTMLTextAreaElement;
  input("Что сделать", `${text.value} `);
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  input("Что сделать", "Составь сводку проекта");
  click("Запланировать");
  expect(save.mock.calls[0]?.[0].text).toBe("Составь сводку проекта");
  expect(suggest).not.toHaveBeenCalled();
});

test("мастер помнит разные источники и при возврате с последнего шага", async () => {
  const { view, click, input } = await setup();
  click("Событие по шагам");
  input("Папка проекта", "Архив");
  input("Маска имени", "*.csv");
  click("Сигнал");
  input("Имя сигнала", "сборка");
  click("Далее");
  click("Далее");
  click("К условию");
  click("К источнику");
  click("Файл");
  expect(view.getByLabelText("Папка проекта")).toHaveProperty("value", "Архив");
  expect(view.getByLabelText("Маска имени")).toHaveProperty("value", "*.csv");
});

test("сохраняем выбранный чат вместе с адресом, продолжение второго шаблона не подменяет черновик", async () => {
  const { click, select, view, input, chooseChat, save } = await setup();
  click(/Сводка по проекту/);
  select("Куда", "telegram");
  click("Фраза и шаблоны");
  await chooseChat("other");
  click(/Перерыв на кофе/);
  input("Название", "Мой перерыв");
  click("Фраза и шаблоны");
  click("Вернуться к черновику");
  expect(view.getByLabelText("Название")).toHaveProperty("value", "Мой перерыв");
  expect(view.getByLabelText("Чат")).toHaveProperty("value", "other");
  expect(view.getByLabelText("Куда")).toHaveProperty("value", "local");
  await act(async () => {
    click("Вернуться к черновику");
  });
  expect(view.getByLabelText("Чат")).toHaveProperty("value", "current");
  expect(view.getByLabelText("Куда")).toHaveProperty("value", "telegram");
  click("Запланировать");
  const call = save.mock.calls[0];
  expect(call?.[0]).toMatchObject({ delivery: "telegram", expectedBinding: "first" });
  expect(await call?.[1]()).toBe("current");
});

test("для доставки в другой чат нужно заново выбрать получателя", async () => {
  const { click, select, view, button, chooseChat } = await setup();
  click(/Сводка по проекту/);
  select("Куда", "telegram");
  await chooseChat("other");
  expect(button("Запланировать")).toHaveProperty("disabled", true);
  expect(view.getByLabelText("Куда")).toHaveProperty("value", "");
});
