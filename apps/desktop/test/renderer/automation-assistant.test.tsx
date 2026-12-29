/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type {
  AutomationAssistRequest,
  AutomationAssistResult,
  AutomationCard,
} from "@luna/protocol";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { sameScheme } from "../../src/renderer/src/views/automation/AssistantDialogue.tsx";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { withDom } from "./setup.ts";

withDom();

const cards: AutomationCard[] = [
  {
    type: "manual",
    title: "Вручную",
    version: 1,
    category: "События и время",
    trigger: true,
    ports: ["out"],
    requires: [],
  },
  {
    type: "log",
    title: "В журнал",
    version: 1,
    category: "Данные",
    trigger: false,
    ports: ["out"],
    requires: [],
  },
];

const proposed: AutomationAssistResult = {
  reply: "Предлагаю два шага.",
  proposal: {
    title: "Моя сводка",
    changes: ["Добавить запись в журнал"],
    content: {
      schemaVersion: 1,
      settings: {},
      permissions: [],
      dependencies: [],
      graph: {
        nodes: [
          { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
          {
            nodeId: "end",
            type: "log",
            version: 1,
            label: "Итог",
            config: { text: "Готово" },
            inputs: {},
          },
        ],
        edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } }],
      },
    },
  },
};

async function fixture(
  respond: (
    request: AutomationAssistRequest,
    signal?: AbortSignal | null,
  ) => Promise<Response> = async () => Response.json(proposed),
  sessionId = "area",
) {
  const sent: AutomationAssistRequest[] = [];
  const writes: string[] = [];
  let events: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unavailable = false;
  const disconnect = (long = false) => {
    unavailable = long;
    events?.close();
  };
  const restore = () => {
    unavailable = false;
  };
  const reset = () => {
    unavailable = true;
    events?.enqueue(
      new TextEncoder().encode(
        'event: automation\ndata: {"seq":1,"automationId":"all","kind":"reset"}\n\n',
      ),
    );
  };
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/automation-scopes")
        return Response.json({
          kind: "personal",
          sessionId,
          workdir: "/personal",
          legacy: [],
        });
      if (path.endsWith("/events"))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              events = controller;
            },
          }),
        );
      if (path === `/sessions/${sessionId}/automations/recipients`)
        return Response.json({
          items: [{ title: "Работа", recipient: { kind: "recipient", ref: "chat_100_work" } }],
        });
      if (path === `/sessions/${sessionId}/automations` && unavailable)
        return new Response(null, { status: 503 });
      if (path === `/sessions/${sessionId}/automations`)
        return Response.json({ seq: 1, items: [] });
      if (path.endsWith("/catalog")) return Response.json({ items: cards });
      if (path === `/sessions/${sessionId}/automations/assist/access` && init.method === "GET")
        return Response.json({ sessionId, revision: accessRevision });
      if (path === `/sessions/${sessionId}/automations/assist`) {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        return respond(body, init.signal);
      }
      writes.push(path);
      return new Response(null, { status: 500 });
    },
  });
  const ui = render(
    <Planner
      client={client}
      sessionId={null}
      automations={{ key: "personal", create: false, projects: [], select: () => {} }}
      onClose={() => {}}
      onOpenChat={() => {}}
      onAsk={() => {}}
    />,
  );
  const button = (name: string) => ui.getByRole("button", { name });
  const click = (name: string) => fireEvent.click(button(name));
  const panel = () => within(ui.getByRole("complementary", { name: "С Луной" }));
  await ui.findByText(/Здесь пока нет сценариев/);
  click("Собрать с Луной");
  const input = await ui.findByLabelText("Сообщение Луне");
  const title = ui.getByLabelText("Название сценария") as HTMLInputElement;
  const send = (message: string) => {
    const field = panel().getByLabelText(/^(Сообщение Луне|Свой ответ)$/);
    fireEvent.input(field, { target: { value: message } });
    fireEvent.keyDown(field, { key: "Enter" });
  };
  function example(name: string) {
    click("Действия и примеры");
    click(name);
    click("Отправить");
  }
  return {
    ui,
    button,
    click,
    panel,
    input,
    title,
    send,
    sent,
    writes,
    example,
    disconnect,
    restore,
    reset,
  };
}

test("из личной области без чата открывается помощник, обычное создание остаётся ручным", async () => {
  const { ui, click, button, input, sent, writes } = await fixture();
  expect(document.activeElement).toBe(input);
  expect(sent).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(ui.queryByLabelText("Сообщение Луне")).toBeNull();
  click("К автоматизациям");
  expect(document.activeElement).toBe(button("Собрать с Луной"));
  click("Новый сценарий");
  await ui.findByRole("button", { name: "Выбрать событие" });
  expect(ui.queryByLabelText("Сообщение Луне")).toBeNull();
  expect(writes).toEqual([]);
});

test("предложение видно до применения, отмена и проверка не сохраняют и не запускают сценарий", async () => {
  const { ui, click, panel, title, send, sent, writes } = await fixture();
  send("Собери сводку");
  await ui.findByText("Добавить на холст");
  expect(panel().getByLabelText("Предпросмотр схемы").textContent).toContain("Итог");
  expect(title.value).toBe("Новый сценарий");
  expect(ui.queryByLabelText("Настроить Итог")).toBeNull();
  expect(sent[0]?.content.graph.nodes).toEqual([]);
  click("Добавить на холст");
  expect(title.value).toBe("Моя сводка");
  expect(ui.getByLabelText("Настроить Итог")).toBeTruthy();
  expect(panel().getByText("Применено к черновику")).toBeTruthy();
  click("Отменить изменения Луны");
  expect(title.value).toBe("Новый сценарий");
  expect(panel().getByText("Изменения отменены")).toBeTruthy();
  click("Повторить");
  click("Проверить черновик");
  expect(ui.getByRole("complementary", { name: "Проверка на примере" })).toBeTruthy();
  expect(writes).toEqual([]);
});

test("сравнение схем учитывает порядок шагов и значения, но игнорирует порядок полей", () => {
  const scheme = proposed.proposal;
  if (!scheme) throw new Error("Нет схемы");
  const copy = structuredClone(scheme);
  const step = copy.content.graph.nodes[1];
  if (!step) throw new Error("Нет шага");
  step.config = { text: "Готово", extra: [1, 2] };
  const saved = structuredClone(copy);
  step.config = { extra: [1, 2], text: "Готово" };
  expect(sameScheme(copy, saved)).toBe(true);
  step.config.extra = [2, 1];
  expect(sameScheme(copy, saved)).toBe(false);
  step.config.extra = [1, 2];
  saved.content.graph.nodes.reverse();
  expect(sameScheme(copy, saved)).toBe(false);
});

test("уточнение учитывает несколько вариантов, свободный ответ и историю", async () => {
  const { ui, click, send, sent, writes } = await fixture(async ({ message }) =>
    Response.json(
      message === "Создай отчёт"
        ? {
            reply: "Уточню детали.",
            question: {
              question: "Какие разделы?",
              options: ["Расходы", "Доходы"],
              multiple: true,
            },
          }
        : proposed,
    ),
  );
  send("Создай отчёт");
  const custom = await ui.findByLabelText("Свой ответ");
  click("Расходы");
  click("Доходы");
  fireEvent.input(custom, { target: { value: "Налоги" } });
  click("Отправить");
  await ui.findByText("Добавить на холст");
  expect(sent[1]?.message).toBe("Расходы, Доходы, Налоги");
  expect(sent[1]?.history?.[0]).toEqual({ role: "user", text: "Создай отчёт" });
  expect(sent[1]?.history?.[1]?.text).toContain("Какие разделы?");
  click("Отклонить");
  expect(ui.queryByText("Добавить на холст")).toBeNull();
  expect(ui.getByText("Отклонено")).toBeTruthy();
  expect(writes).toEqual([]);
});

test("Луна получает выбранный шаг и видит собственный ответ вместо одиночного выбора", async () => {
  const { ui, click, sent, writes, example } = await fixture(async ({ message, content }) =>
    Response.json(
      message === "Объясни выбранный шаг"
        ? {
            reply: "Шаг начинает сценарий.",
            question: {
              question: "Как назвать шаг?",
              options: ["Начало", "Пуск"],
              multiple: false,
            },
          }
        : {
            ...proposed,
            proposal: {
              ...proposed.proposal,
              content: {
                ...content,
                graph: {
                  ...content.graph,
                  nodes: content.graph.nodes.map((n) => ({ ...n, label: message })),
                },
              },
            },
          },
    ),
  );
  click("Закрыть панель");
  fireEvent.click(await ui.findByRole("button", { name: "Вручную" }));
  click("С Луной");
  example("Объясни выбранный шаг");
  const custom = await ui.findByLabelText("Свой ответ");
  expect(sent[0]?.selectedNodeId).toBe(sent[0]?.content.graph.nodes[0]?.nodeId);

  fireEvent.input(custom, { target: { value: "Старт" } });
  click("Отправить");
  await ui.findByText("Применить");
  expect(sent[1]?.message).toBe("Старт");
  click("Применить");
  expect(ui.getByLabelText("Настроить Старт")).toBeTruthy();
  expect(writes).toEqual([]);
});

test("история шага, всей схемы и другого шага не смешивается", async () => {
  const { ui, click, send, sent, example } = await fixture(async ({ message }) =>
    Response.json(message === "Собери" ? proposed : { reply: `Ответ на ${message}` }),
  );
  send("Собери");
  await ui.findByText("Добавить на холст");
  click("Добавить на холст");
  click("Настроить Итог");
  click("С Луной");
  const context = ui.getByRole("combobox", { name: "Контекст" });
  expect(ui.queryByRole("button", { name: "Объясни схему" })).toBeNull();
  example("Объясни выбранный шаг");
  await ui.findByText("Ответ на Объясни выбранный шаг");
  expect(sent[1]).toMatchObject({ selectedNodeId: "end", history: [] });
  fireEvent.change(context, { target: { value: "all" } });
  expect(ui.queryByText("Добавь обработку ошибки для выбранного шага")).toBeNull();
  example("Объясни схему");
  await ui.findByText("Ответ на Объясни схему");
  expect(sent[2]).not.toHaveProperty("selectedNodeId");
  expect(JSON.stringify(sent[2]?.history)).not.toContain("выбранный шаг");
  fireEvent.change(context, { target: { value: "step" } });
  send("Уточни");
  await ui.findByText("Ответ на Уточни");
  expect(sent[3]?.selectedNodeId).toBe("end");
  expect(sent[3]?.history?.map((m) => m.text)).toEqual([
    "Объясни выбранный шаг",
    "Ответ на Объясни выбранный шаг",
  ]);
  click("Настроить Вручную");
  click("С Луной");
  send("Поясни");
  await ui.findByText("Ответ на Поясни");
  expect(sent[4]).toMatchObject({ selectedNodeId: "start", history: [] });
});

const clarification = {
  reply: "Уточню.",
  question: { question: "Как назвать шаг?", options: ["Старт", "Пуск"], multiple: false },
};

test("после смены шага ответ на прежний вопрос заблокирован и не попадает в новый запрос", async () => {
  const { ui, click, send, sent, button } = await fixture(async ({ message }) =>
    Response.json(message === "Собери" ? proposed : clarification),
  );
  send("Собери");
  await ui.findByText("Добавить на холст");
  click("Добавить на холст");
  click("Настроить Вручную");
  click("С Луной");
  send("Переименуй");
  await ui.findByLabelText("Свой ответ");
  click("Настроить Итог");
  click("С Луной");
  expect(ui.getByText(/Вопрос устарел/)).toBeTruthy();
  expect(ui.queryByRole("button", { name: "Старт" })).toBeNull();
  expect(button("Отправить").hasAttribute("disabled")).toBe(true);
  send("Пуск");
  expect(sent).toHaveLength(2);
  click("Новый запрос");
  send("Что делает шаг?");
  await ui.findByRole("button", { name: "Пуск" });
  expect(sent[2]).toMatchObject({ selectedNodeId: "end", history: [] });
});

test("смена контекста блокирует уже выбранный ответ", async () => {
  const { ui, click, send, sent, button } = await fixture(async () =>
    Response.json({ ...clarification, question: { ...clarification.question, multiple: true } }),
  );
  click("Закрыть панель");
  fireEvent.click(await ui.findByRole("button", { name: "Вручную" }));
  click("С Луной");
  send("Переименуй");
  await ui.findByLabelText("Свой ответ");
  click("Старт");
  fireEvent.change(ui.getByLabelText("Контекст"), { target: { value: "all" } });
  expect(button("Отправить").hasAttribute("disabled")).toBe(true);
  expect(ui.getByText(/Вопрос устарел/)).toBeTruthy();
  click("Новый запрос");
  expect(button("Отправить").hasAttribute("disabled")).toBe(true);
  expect(sent).toHaveLength(1);
});

for (const length of [300, 8000]) {
  test(`длинная пара с ответом на ${length} символов сохраняет вопрос и варианты в 16 КиБ`, async () => {
    const { ui, click, send, sent } = await fixture(async ({ message }) =>
      Response.json(
        message === "Старт" ? proposed : { ...clarification, reply: "ю".repeat(length) },
      ),
    );
    send("я".repeat(8000));
    await ui.findByLabelText("Свой ответ");
    click("Старт");
    await ui.findByText("Добавить на холст");
    const history = sent[1]?.history;
    expect(sent[1]?.message).toBe("Старт");
    expect(history?.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(history?.[1]?.text).toContain("Как назвать шаг?");
    expect(history?.[1]?.text).toContain("Старт, Пуск");
    expect(new TextEncoder().encode(JSON.stringify(history)).length).toBeLessThanOrEqual(16 * 1024);
  });
}

test("правка во время запроса делает ответ устаревшим, повтор получает свежий снимок", async () => {
  let finish: (value: Response) => void = () => {};
  const waiting = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { ui, click, title, send, sent, writes } = await fixture(async () =>
    (await waiting).clone(),
  );
  send("Предложи шаги");
  fireEvent.input(title, { target: { value: "Ручная правка" } });
  finish(Response.json(proposed));
  await ui.findByText("Пересобрать");
  expect(ui.queryByText("Добавить на холст")).toBeNull();
  click("Пересобрать");
  await ui.findByText("Добавить на холст");
  expect(sent[1]?.title).toBe("Ручная правка");
  expect(sent[1]?.history).toEqual([]);
  fireEvent.input(title, { target: { value: "Другая правка" } });
  expect(ui.queryByText("Добавить на холст")).toBeNull();
  click("Пересобрать");
  await ui.findByText("Добавить на холст");
  expect(sent[2]?.history).toEqual([]);
  expect(writes).toEqual([]);
});

test("остановка и закрытие отменяют чтение, поздний ответ не возвращается", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  let finish: (value: Response) => void = () => {};
  const waiting = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { ui, click, send, writes } = await fixture((_, signal) => {
    signals.push(signal);
    return waiting;
  });
  send("Собери");
  click("Остановить запрос");
  expect(signals[0]?.aborted).toBe(true);
  click("Повторить запрос");
  click("Закрыть панель");
  expect(signals[1]?.aborted).toBe(true);
  await act(async () => finish(Response.json(proposed)));
  click("С Луной");
  expect(ui.queryByText("Добавить на холст")).toBeNull();
  expect(ui.getByLabelText("Повторить запрос")).toBeTruthy();
  expect(writes).toEqual([]);
});

test("после восстановления соединения остаются и выбранные варианты, и введённый ответ", async () => {
  const { ui, click, disconnect, send, sent, panel } = await fixture(async () =>
    Response.json({ ...clarification, question: { ...clarification.question, multiple: true } }),
  );
  send("Предложи варианты");
  await ui.findByLabelText("Свой ответ");
  click("Пуск");
  const input = panel().getByLabelText("Свой ответ");
  input.focus();
  fireEvent.input(input, { target: { value: "Важный текст" } });
  await act(async () => disconnect());
  expect(document.activeElement === input).toBe(true);
  expect(panel().getByText("Пуск").hasAttribute("disabled")).toBe(false);
  expect(ui.queryByRole("button", { name: "Восстановить связь" })).toBeNull();
  expect(ui.queryByText(/Связь с сервером Luna прервалась/)).toBeNull();
  expect((ui.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(
    () =>
      expect(ui.getByRole("button", { name: "Отправить" }).hasAttribute("disabled")).toBe(false),
    { timeout: 3000 },
  );
  const restored = await ui.findByLabelText("Свой ответ");
  expect(restored === input && document.activeElement === input).toBe(true);
  expect((restored as HTMLTextAreaElement).value).toBe("Важный текст");
  expect(panel().getByText("Пуск").getAttribute("aria-pressed")).toBe("true");
  expect(sent).toHaveLength(1);
});

test("явный reset скрывает локальную схему и диалог до подтверждения прав даже при 503", async () => {
  const { ui, input, title, reset, restore, click, sent } = await fixture();
  fireEvent.input(input, { target: { value: "Личный вопрос" } });
  await act(async () => reset());
  expect(input.isConnected || title.isConnected).toBe(false);
  expect(ui.queryByText("Личный вопрос")).toBeNull();
  restore();
  click("Восстановить связь");
  const restored = await ui.findByLabelText("Сообщение Луне");
  expect((restored as HTMLTextAreaElement).value).toBe("Личный вопрос");
  expect(sent).toEqual([]);
});

test("долгий обрыв показывает один индикатор в шапке, развёрнутый диалог остаётся на месте", async () => {
  const { ui, click, disconnect, restore, input, sent } = await fixture();
  click("Развернуть диалог");
  input.focus();
  fireEvent.input(input, { target: { value: "Мой текст" } });
  await act(async () => disconnect(true));
  expect(ui.queryByRole("button", { name: "Восстановить связь" })).toBeNull();
  const retry = await ui.findByRole("button", { name: "Восстановить связь" }, { timeout: 4000 });
  expect(retry.closest("header") !== null).toBe(true);
  expect(document.activeElement === input).toBe(true);
  expect(ui.queryByText(/Не удалось обновить автоматизации/)).toBeNull();
  expect(ui.getByRole("button", { name: "К схеме" })).toBeTruthy();
  restore();
  fireEvent.click(retry);
  await waitFor(() => expect(retry.isConnected).toBe(false));
  expect(input.isConnected).toBe(true);
  expect((input as HTMLTextAreaElement).value).toBe("Мой текст");
  expect(sent).toEqual([]);
});

test("оборванный запрос можно повторить вручную, следующий ввод не теряется", async () => {
  const pending = Promise.withResolvers<Response>();
  const { ui, disconnect, send, sent, panel, input } = await fixture(() => pending.promise);
  send("Покажи шаги");
  fireEvent.input(input, { target: { value: "Следующий запрос" } });
  await act(async () => disconnect());
  await waitFor(
    () => expect(ui.getByLabelText("Повторить запрос").hasAttribute("disabled")).toBe(false),
    { timeout: 3000 },
  );
  expect((panel().getByRole("textbox") as HTMLTextAreaElement).value).toBe("Следующий запрос");
  await act(async () => pending.resolve(Response.json(proposed)));
  expect(sent).toHaveLength(1);
  expect(panel().queryByText("Добавить на холст")).toBeNull();
});

test("каталог фильтруется локально, Escape очищает запрос и возвращает фокус", async () => {
  const { ui, button, click, sent, writes } = await fixture();
  click("Закрыть панель");
  const opener = button("С Луной");
  opener.focus();
  fireEvent.click(opener);
  click("Действия и примеры");
  fireEvent.click(ui.getByText("Доступные блоки"));
  const blocks = within(ui.getByLabelText("Блоки каталога"));
  await blocks.findByText("В журнал");
  const search = ui.getByLabelText("Поиск доступных блоков");
  fireEvent.input(search, { target: { value: "данные" } });
  expect(blocks.queryByText("Вручную")).toBeNull();
  expect(blocks.getByText("В журнал")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(blocks.getByText("Вручную")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(document.activeElement).toBe(ui.getByLabelText("Сообщение Луне"));
  fireEvent.keyDown(ui.getByLabelText("Сообщение Луне"), { key: "Escape" });
  expect(document.activeElement).toBe(opener);
  expect(sent).toEqual([]);
  expect(writes).toEqual([]);
});

test("некорректный ответ не меняет схему, запрос можно исправить и повторить", async () => {
  const { ui, click, send, input, sent, writes } = await fixture(async ({ message }) =>
    Response.json(
      message === "Первый запрос"
        ? { reply: "Сырой ответ", proposal: { content: {} } }
        : { reply: "Нужен таймер." },
    ),
  );
  send("Первый запрос");
  await ui.findByRole("alert");
  expect(ui.queryByText("Сырой ответ")).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("");
  click("Вернуть текст");
  expect((input as HTMLTextAreaElement).value).toBe("Первый запрос");
  send("Второй запрос");
  await ui.findByText("Нужен таймер.");
  expect(sent[1]?.history).toEqual([]);
  expect(writes).toEqual([]);
});

test("при переходе к шагу история сохраняется, предложение к старой схеме применить нельзя", async () => {
  const { ui, click, send, writes } = await fixture();
  send("Покажи вариант");
  await ui.findByText("Добавить на холст");
  click("Закрыть панель");
  fireEvent.click(await ui.findByRole("button", { name: "Вручную" }));
  click("С Луной");
  expect(ui.getByText("Покажи вариант")).toBeTruthy();
  expect(ui.getByText("Пересобрать")).toBeTruthy();
  expect(ui.getByRole("button", { name: "Пересобрать" }).hasAttribute("disabled")).toBe(true);
  expect(ui.queryByText("Применить")).toBeNull();
  expect(writes).toEqual([]);
});

test("новый получатель выбирается локально перед применением и не попадает в запрос модели", async () => {
  const notify = structuredClone(proposed);
  const node = notify.proposal?.content.graph.nodes[1];
  if (!node) throw Error("нет шага");
  node.type = "notify";
  const { panel, send, click, sent, title, writes } = await fixture(
    async () => Response.json(notify),
    "auto_local",
  );
  send("Покажи уведомление по кнопке");
  const target = (await panel().findByLabelText(
    "Куда отправлять уведомление",
  )) as HTMLSelectElement;
  fireEvent.change(target, { target: { value: "chat_100_work" } });
  expect(target.value).toBe("chat_100_work");
  expect(JSON.stringify(sent)).not.toContain("chat_100_work");
  click("Добавить на холст");
  expect(title.value).toBe("Моя сводка");
  expect(writes).toEqual([]);
});

const accessRevision = "a".repeat(64);
function full(result: object) {
  return Response.json(
    { ...result, draftAccessRevision: accessRevision },
    { headers: { "X-Luna-Draft-Access": "full" } },
  );
}

test("уточнение до применения получает предложенные шаги, локальный выбор получателя остаётся на устройстве", async () => {
  const notify = structuredClone(proposed);
  const proposal = notify.proposal;
  const node = proposal?.content.graph.nodes[1];
  if (!node || !proposal) throw Error("нет шага");
  node.type = "notify";
  const { panel, send, sent, title, writes, click } = await fixture(
    async ({ message }) => Response.json(message === "Переименуй шаг" ? clarification : notify),
    "auto_local",
  );
  send("Добавь уведомление");
  const target = await panel().findByLabelText("Куда отправлять уведомление");
  fireEvent.change(target, { target: { value: "chat_100_work" } });
  send("Переименуй шаг");
  await panel().findByLabelText("Свой ответ");
  click("Старт");
  await panel().findByText("Добавить на холст");
  for (const request of sent.slice(1)) {
    expect(request.content).toEqual(proposal.content);
    expect(request.title).toBe(proposal.title);
  }
  expect(JSON.stringify(sent)).not.toContain("chat_100_work");
  expect(title.value).toBe("Новый сценарий");
  click("Отклонить");
  send("Начни с чистого листа");
  await panel().findByText("Добавить на холст");
  expect(sent[3]?.content.graph.nodes).toEqual([]);
  expect(writes).toEqual([]);
});

test("слово в пояснении не обрезается, если его окончание совпало с вопросом", async () => {
  const { panel, send } = await fixture(async () =>
    Response.json({ reply: "Когда?", question: { question: "да?", options: [], multiple: false } }),
  );
  send("Собери");
  await panel().findByLabelText("Свой ответ");
  expect(panel().getByText("Когда?")).toBeTruthy();
});

test("при полном доступе не выбирает адресата самостоятельно и объясняет, что осталось сделать", async () => {
  const notify = structuredClone(proposed);
  const node = notify.proposal?.content.graph.nodes[1];
  if (!node) throw Error("нет шага");
  node.type = "notify";
  const { panel, send, writes, click } = await fixture(async () => full(notify), "auto_local");
  send("Добавь уведомление");
  await panel().findByText("Применено к черновику");
  expect(panel().getByText(/Перед включением выберите получателя/)).toBeTruthy();
  click("Отменить изменения Луны");
  expect(panel().queryByText(/Перед включением выберите получателя/)).toBeNull();
  expect(writes).toEqual([]);
});

test("полный доступ меняет только локальный черновик с отменой и повтором", async () => {
  const { panel, click, send, title, writes, sent } = await fixture(
    async () => full(proposed),
    "auto_local",
  );
  send("Собери");
  await panel().findByText("Применено к черновику");
  expect(title.value).toBe("Моя сводка");
  expect(panel().queryByText("Добавить на холст")).toBeNull();
  click("Отменить изменения Луны");
  expect(title.value).toBe("Новый сценарий");
  click("Повторить");
  expect(title.value).toBe("Моя сводка");
  expect(sent).toHaveLength(1);
  expect(writes).toEqual([]);
});

test("в полном доступе поздний ответ не затирает правку заголовка и следующий ввод", async () => {
  const pending = Promise.withResolvers<Response>();
  const { ui, input, send, title, writes, sent, click } = await fixture(() => pending.promise);
  send("Собери");
  expect((input as HTMLTextAreaElement).value).toBe("");
  expect((input as HTMLTextAreaElement).readOnly).toBe(false);
  fireEvent.input(title, { target: { value: "Свежий заголовок" } });
  fireEvent.input(input, { target: { value: "Следом" } });
  fireEvent.keyDown(input, { key: "Enter" });
  click("Развернуть диалог");
  pending.resolve(full(proposed));
  await ui.findByText("Пересобрать");
  click("К схеме");
  expect(title.value).toBe("Свежий заголовок");
  expect((input as HTMLTextAreaElement).value).toBe("Следом");
  expect(sent).toHaveLength(1);
  expect(writes).toEqual([]);
});

test("разворот сохраняет поле и область фокуса, Escape сначала возвращает к схеме", async () => {
  const { ui, panel, input, click, sent } = await fixture();
  fireEvent.input(input, { target: { value: "Проверь" } });
  const workspace = ui.getByLabelText("Редактор автоматизации");
  click("Развернуть диалог");
  expect(workspace.querySelector(".ae-stage")?.hasAttribute("inert")).toBe(true);
  expect(panel().getByRole("textbox")).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.keyDown(input, { key: "Escape", repeat: true });
  expect(ui.getByLabelText("Развернуть диалог")).toBeTruthy();
  expect(workspace.querySelector(".ae-stage")?.hasAttribute("inert")).toBe(false);
  click("Действия и примеры");
  click("Локальные инструменты");
  click("К диалогу");
  expect(document.activeElement).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("Проверь");
  expect(sent).toEqual([]);
});

test("ответ при полном доступе не стирает повтор после ручной отмены", async () => {
  const pending = Promise.withResolvers<Response>();
  const { ui, click, send, title, panel } = await fixture(() => pending.promise);
  send("Собери");
  fireEvent.input(title, { target: { value: "Мой заголовок" } });
  click("Отменить");
  pending.resolve(full(proposed));
  await panel().findByText("Добавить на холст");
  expect(title.value).toBe("Новый сценарий");
  click("Повторить");
  expect(title.value).toBe("Мой заголовок");
  expect(ui.getByText("Пересобрать")).toBeTruthy();
});

test("ручное переименование после отмены не выдаётся за изменение Луны", async () => {
  const { click, send, title, panel } = await fixture(async ({ content }) =>
    full({ ...proposed, proposal: { ...proposed.proposal, content } }),
  );
  send("Переименуй");
  await panel().findByText("Применено к черновику");
  click("Отменить изменения Луны");
  fireEvent.input(title, { target: { value: "Моя сводка" } });
  expect(panel().queryByLabelText("Отменить изменения Луны")).toBeNull();
});

test("новый ввод остаётся при автозамене всей схемы со снятием выделения шага", async () => {
  const waiting = Promise.withResolvers<Response>();
  const { ui, click, panel, send, sent } = await fixture(() => waiting.promise);
  click("Закрыть панель");
  fireEvent.click(await ui.findByRole("button", { name: "Вручную" }));
  click("С Луной");
  fireEvent.change(panel().getByLabelText("Контекст"), { target: { value: "all" } });
  send("Замени всю схему");
  fireEvent.input(panel().getByLabelText("Сообщение Луне"), {
    target: { value: "И добавь ещё шаг" },
  });
  waiting.resolve(full(proposed));
  await ui.findByText("Применено к черновику");
  expect(panel().queryByLabelText("Контекст")).toBeNull();
  expect(panel().queryByLabelText("Повторить запрос")).toBeNull();
  expect((panel().getByLabelText("Сообщение Луне") as HTMLTextAreaElement).value).toBe(
    "И добавь ещё шаг",
  );
  expect(sent).toHaveLength(1);
});

test("готовый ответ отправляется сразу, свой текст остаётся, вопрос показывается один раз", async () => {
  const { ui, send, click, sent, input } = await fixture(async ({ message }) =>
    message === "Собери"
      ? Response.json({ ...clarification, reply: "Уточню. Как назвать шаг?" })
      : full(proposed),
  );
  send("Собери");
  const field = await ui.findByLabelText("Свой ответ");
  expect(ui.getAllByText(/Как назвать шаг/)).toHaveLength(1);
  fireEvent.input(field, { target: { value: "Свой черновик" } });
  click("Старт");
  await ui.findByText("Применено к черновику");
  expect(sent.map((s) => s.message)).toEqual(["Собери", "Старт"]);
  expect((input as HTMLTextAreaElement).value).toBe("Свой черновик");
  expect(ui.getAllByText(/Как назвать шаг/)).toHaveLength(1);
});

test("пропуск не создаёт реплику, при ошибке можно дополнить набранный текст", async () => {
  const pending = Promise.withResolvers<Response>();
  const { ui, send, input, click, sent } = await fixture(async ({ message }) =>
    message === "Первый" ? Response.json(clarification) : pending.promise,
  );
  send("Первый");
  await ui.findByLabelText("Свой ответ");
  click("Пропустить");
  expect(sent).toHaveLength(1);
  expect(ui.queryByLabelText("Свой ответ")).toBeNull();
  send("Уточнение");
  expect(sent[1]?.history).toEqual([]);
  fireEvent.input(input, { target: { value: "Следующий" } });
  pending.resolve(new Response(null, { status: 500 }));
  await ui.findByRole("alert");
  click("Дополнить текст");
  expect((input as HTMLTextAreaElement).value).toBe("Следующий\nУточнение");
});
