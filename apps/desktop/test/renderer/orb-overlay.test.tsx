/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { act, fireEvent, render, within } from "@testing-library/react";
import { Overlay } from "../../src/renderer/src/orb/Overlay.tsx";
import { DEFAULT_ORB, type OrbCommand, type OrbEvent, orbPrefs } from "../../src/shared/orb.ts";
import { withDom, withLunaMock } from "./setup.ts";

withDom();
withLunaMock();

function setup() {
  const commands: OrbCommand[] = [];
  let notify: (event: OrbEvent) => void = () => {};
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: {
      onOrb(cb: typeof notify) {
        notify = cb;
        return () => {};
      },
      orbCommand(command: OrbCommand) {
        commands.push(command);
      },
    },
  });
  const ui = render(<Overlay surface="panel" />);
  const receive = (event: OrbEvent) => act(() => notify(event));
  const field = ui.getByRole("textbox") as HTMLTextAreaElement;
  const change = (value: string) => {
    field.focus();
    fireEvent.change(field, { target: { value } });
    fireEvent.keyUp(field, { key: "Unidentified" });
  };
  const drop = (name: string) =>
    receive({ type: "drop", attachments: [{ name, bytes: new ArrayBuffer(2) }] });
  const send = () => {
    fireEvent.click(ui.getByRole("button", { name: "Отправить" }));
    const msg = commands.at(-1);
    if (msg?.type !== "send") throw Error("Нет сообщения");
    return msg.id;
  };
  return { ui, field, receive, change, drop, send, commands };
}
test("мини ждёт режима отправки для занятого чата", () => {
  const { ui, commands, field, change, receive } = setup();
  receive({ type: "queueState", view: { queue: null, error: null, pending: false } });
  receive({
    type: "snapshot",
    data: {
      status: "working",
      prefs: DEFAULT_ORB,
      answer: "",
      visible: false,
      paused: false,
      view: "input",
      ticket: 0,
      paste: "",
    },
  });
  change("черновик");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(ui.queryByText(/попадёт в очередь/)).toBeNull();
  expect(ui.queryByRole("button", { name: "Отправить сейчас" })).toBeNull();
  expect(field.value).toBe("черновик");
  expect(commands.some((c) => c.type === "send")).toBe(false);
});

test("мини сохраняет режим кнопки до чтения вложения и отправки через IPC", async () => {
  const { ui, commands, change, receive } = setup();
  const mode = (mode: "queue" | "interrupt") =>
    receive({
      type: "queueState",
      view: {
        queue: { sessionId: "mini", mode, paused: false, items: [] },
        pending: false,
        error: null,
      },
    });
  receive({
    type: "snapshot",
    data: {
      status: "working",
      prefs: DEFAULT_ORB,
      answer: "",
      visible: false,
      paused: false,
      view: "input",
      ticket: 0,
      paste: "",
    },
  });
  mode("queue");
  change("   ");
  expect(ui.container.querySelector(".mq, .mq-strip, .mq-count, .mq-now")).toBeNull();
  expect(ui.queryByRole("button", { name: "Отправить сейчас" })).toBeNull();
  change("не прерывай");
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const file = new File(["a"], "note.txt");
  Object.defineProperty(file, "arrayBuffer", { value: () => bytes.promise });
  const picker = ui.container.querySelector('input[type="file"]');
  if (!picker) throw Error("Нет поля вложений");
  fireEvent.change(picker, { target: { files: [file] } });
  fireEvent.click(ui.getByRole("button", { name: "В очередь" }));
  expect(commands.some((c) => c.type === "send")).toBe(false);
  mode("interrupt");
  await act(async () => bytes.resolve(new ArrayBuffer(1)));
  expect(commands.find((c) => c.type === "send")).toMatchObject({
    sessionId: "mini",
    expectedMode: "queue",
    text: "не прерывай",
    attachments: [{ name: "note.txt" }],
  });
});

test("мини передаёт действия очереди с привязкой к сессии и оставляет текст как есть", () => {
  const { ui, commands, change, receive } = setup();
  const queue = {
    sessionId: "mini",
    mode: "queue" as const,
    paused: true,
    items: [{ id: 7, content: "из чата", source: "desktop" as const, attachments: 1, now: false }],
  };
  receive({ type: "queueState", view: { queue, pending: false, error: null } });
  const paused = ui.getByRole("button", { name: "На паузе · 1", expanded: false });
  expect(ui.container.querySelector(".mq-strip .mq-count")).toBe(paused);
  expect(ui.queryByRole("button", { name: "Возобновить" })).toBeNull();
  expect(ui.queryByRole("button", { name: "Очистить" })).toBeNull();
  expect(ui.queryByRole("list", { name: "Сообщения в очереди" })).toBeNull();
  paused.focus();
  fireEvent.click(paused, { detail: 0 });
  expect(ui.getByRole("button", { name: "На паузе · 1", expanded: true })).toBeTruthy();
  const panel = ui.getByRole("region", { name: "Очередь сообщений" });
  expect(panel.matches("section.mq")).toBe(true);
  expect(panel.getAttribute("tabindex")).toBe("-1");
  expect(document.activeElement === panel).toBe(true);
  fireEvent.keyDown(panel, { key: "Escape" });
  expect(panel.hidden).toBe(true);
  expect(paused.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement === paused).toBe(true);
  expect(commands.some((c) => c.type === "close")).toBe(false);
  fireEvent.click(paused, { detail: 0 });
  expect(document.activeElement === panel).toBe(true);
  fireEvent.click(ui.getByRole("button", { name: "Возобновить" }));
  expect(commands.at(-1)).toEqual({
    type: "queueAction",
    sessionId: "mini",
    action: { action: "resume" },
  });
  receive({
    type: "queueState",
    view: { queue: { ...queue, paused: false }, pending: false, error: null },
  });
  expect(ui.getByRole("button", { name: "В очереди · 1", expanded: true })).toBeTruthy();
  expect(ui.getByRole("button", { name: "Пауза" })).toBeTruthy();
  expect(ui.getByRole("button", { name: "Очистить" })).toBeTruthy();
  fireEvent.click(ui.getByRole("button", { name: "Отправить сейчас" }));
  expect(commands.at(-1)).toEqual({
    type: "queueAction",
    sessionId: "mini",
    action: { action: "now", id: 7 },
  });
  change("  Напиши как есть  ");
  fireEvent.keyDown(ui.getByRole("textbox"), { key: "Enter" });
  expect(commands.at(-1)).toMatchObject({
    type: "send",
    sessionId: "mini",
    text: "  Напиши как есть  ",
  });
  expect(commands.at(-1)).not.toHaveProperty("now");
});

test("мини разделяет отправку элемента очереди и текущего черновика", () => {
  const { ui, commands, field, change, receive } = setup();
  receive({
    type: "queueState",
    view: {
      queue: {
        sessionId: "mini",
        mode: "queue",
        paused: false,
        items: [
          { id: 4, content: "Первое", source: "desktop", attachments: 0, now: false },
          { id: 9, content: "Второе", source: "orb", attachments: 1, now: false },
        ],
      },
      pending: false,
      error: null,
    },
  });
  const toggle = (expanded: boolean) => ui.getByRole("button", { name: "В очереди · 2", expanded });
  expect(ui.container.querySelector(".mq-strip .mq-count")).toBe(toggle(false));
  expect(ui.container.querySelector(".mq")).toBeNull();
  expect(ui.queryByRole("button", { name: "Пауза" })).toBeNull();
  expect(ui.queryByRole("button", { name: "Очистить" })).toBeNull();
  expect(ui.queryByRole("button", { name: "Отправить черновик сейчас" })).toBeNull();
  const draft = "  Вопрос\nс продолжением  ";
  change(draft);
  expect(ui.queryByRole("button", { name: "Отправить сейчас" })).toBeNull();
  expect(ui.getByRole("button", { name: "Отправить черновик сейчас" })).toBeTruthy();
  fireEvent.click(toggle(false));
  const panel = ui.getByRole("region", { name: "Очередь сообщений" });
  const list = within(panel).getByRole("list", { name: "Сообщения в очереди" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  expect(within(list).getAllByRole("button", { name: "Отправить сейчас" })).toHaveLength(2);
  const second = within(list).getByText("Второе").closest("li");
  if (!second) throw Error("Нет второго элемента очереди");
  fireEvent.click(within(second).getByRole("button", { name: "Отправить сейчас" }));
  expect(commands.at(-1)).toEqual({
    type: "queueAction",
    sessionId: "mini",
    action: { action: "now", id: 9 },
  });
  expect(field.value).toBe(draft);
  fireEvent.click(within(second).getByRole("button", { name: "Изменить" }));
  const editor = ui.getByRole("textbox", { name: "Текст сообщения в очереди" });
  editor.focus();
  fireEvent.change(editor, { target: { value: "  Не сохранено  " } });
  fireEvent.keyUp(editor, { key: "Unidentified" });
  fireEvent.click(toggle(true));
  expect(ui.container.querySelector(".mq-strip .mq-count")).toBe(toggle(false));
  expect(ui.container.querySelector(".mq[hidden]")).toBe(panel);
  expect(ui.queryByRole("region", { name: "Очередь сообщений" })).toBeNull();
  expect(ui.queryByRole("button", { name: "Сохранить" })).toBeNull();
  fireEvent.click(toggle(false));
  expect(ui.getByRole("textbox", { name: "Текст сообщения в очереди" })).toHaveProperty(
    "value",
    "  Не сохранено  ",
  );
  expect(commands.filter((c) => c.type === "queueAction")).toHaveLength(1);
  fireEvent.click(toggle(true));
  fireEvent.click(ui.getByRole("button", { name: "Отправить черновик сейчас" }));
  expect(commands.filter((c) => c.type === "send")).toMatchObject([
    { sessionId: "mini", expectedMode: "queue", now: true, text: draft },
  ]);
  expect(field.value).toBe("");
});

test("Enter сразу очищает текст, отказ восстанавливает сообщение", () => {
  const { field, commands, change, receive } = setup();
  change("первое");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe("");
  const sent = commands.at(-1);
  if (sent?.type !== "send") throw Error("Нет сообщения");
  expect(sent.text).toBe("первое");
  receive({ type: "accepted", id: sent.id, ok: false });
  expect(field.value).toBe("первое");
});
test("поздний отказ не перезаписывает следующий черновик", () => {
  const { ui, field, change, send, receive } = setup();
  change("первое");
  const id = send();
  expect(field.value).toBe("");
  change("следующее");
  receive({ type: "accepted", id, ok: false });
  expect(field.value).toBe("следующее");
  fireEvent.click(ui.getByRole("button", { name: "Поменять местами" }));
  expect(field.value).toBe("первое");
  expect(ui.getByText("следующее")).toBeTruthy();
});
test("подтверждение освобождает только отправленный черновик", async () => {
  const { ui, change, drop, receive, commands, field } = setup();
  async function send() {
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Отправить" }));
    });
    const message = commands.at(-1);
    if (message?.type !== "send") throw Error("Нет отправки");
    return message.id;
  }
  change("первое");
  drop("один.txt");
  const first = await send();
  expect(field.value).toBe("");
  change("второе");
  drop("два.txt");
  receive({ type: "accepted", id: first, ok: true });
  expect(field.value).toBe("второе");
  expect(ui.getByText("два.txt")).toBeDefined();
  const second = await send();
  expect(field.value).toBe("");
  change("второе");
  receive({ type: "accepted", id: first, ok: true });
  expect(field.value).toBe("второе");
  receive({ type: "accepted", id: second, ok: true });
  expect(field.value).toBe("второе");
  expect(ui.queryByText("два.txt")).toBeNull();
});
test("ошибка другого файла не возвращает уже отправленный текст", () => {
  const { field, change, receive, send } = setup();
  change("запрос");
  const id = send();
  receive({ type: "fileError", message: "Ошибка файла" });
  expect(field.value).toBe("");
  receive({ type: "accepted", id, ok: true });
  expect(field.value).toBe("");
});
test("перезагрузка мастерской оставляет возможность повторной отправки", () => {
  const { field, ui, change, receive, send } = setup();
  change("черновик");
  send();
  receive({ type: "problem", message: "Нет связи" });
  expect(ui.getByText("Нет связи")).toBeDefined();
  expect(field.value).toBe("черновик");
  const id = send();
  receive({ type: "accepted", id, ok: true });
  expect(field.value).toBe("");
});
test("ошибки в сохранённом оформлении не активируют значок и не ломают геометрию", () => {
  expect(orbPrefs(null)).toEqual(DEFAULT_ORB);
  expect(
    orbPrefs({ size: 1000, rows: -1, width: NaN, height: 0, style: "wrong", enabled: "true" }),
  ).toEqual({ ...DEFAULT_ORB, size: 112, rows: 1, height: 280 });
});

test("гарнитура и запрет микрофона обновляют кнопку без запуска записи", async () => {
  let connected = false;
  let starts = 0;
  class Speech {
    get processLocally() {
      return true;
    }
    static async available() {
      return "available";
    }
    start() {
      starts++;
    }
  }
  const media = Object.assign(new EventTarget(), {
    enumerateDevices: async () => (connected ? [{ kind: "audioinput" }] : []),
  });
  const permission = Object.assign(new EventTarget(), { state: "prompt" });
  const original = [
    Object.getOwnPropertyDescriptor(navigator, "mediaDevices"),
    Object.getOwnPropertyDescriptor(navigator, "permissions"),
  ];
  Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Speech });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: media });
  Object.defineProperty(navigator, "permissions", {
    configurable: true,
    value: { query: async () => permission },
  });
  try {
    const { ui } = setup();
    const mic = () => ui.queryByRole("button", { name: "Начать диктовку" });
    expect(mic()).toBeNull();
    connected = true;
    await act(async () => {
      media.dispatchEvent(new Event("devicechange"));
    });
    expect(mic()).not.toBeNull();
    connected = false;
    await act(async () => {
      media.dispatchEvent(new Event("devicechange"));
    });
    expect(mic()).toBeNull();
    connected = true;
    permission.state = "denied";
    await act(async () => {
      permission.dispatchEvent(new Event("change"));
    });
    expect(mic()).toBeNull();
    expect(starts).toBe(0);
    ui.unmount();
  } finally {
    Reflect.deleteProperty(window, "SpeechRecognition");
    for (const [index, name] of ["mediaDevices", "permissions"].entries()) {
      const descriptor = original[index];
      if (descriptor) Object.defineProperty(navigator, name, descriptor);
      else Reflect.deleteProperty(navigator, name);
    }
  }
});

test("вставка из items не меняет подпись, текст остаётся нативным, удаление раздельное", () => {
  const { field, ui, change } = setup();
  change("сравни");
  expect(fireEvent.paste(field, { clipboardData: { files: [], items: [] } })).toBe(true);
  const files = ["раз.txt", "два.csv"].map((name) => new File(["данные"], name));
  expect(
    fireEvent.paste(field, {
      clipboardData: { files: [], items: files.map((f) => ({ kind: "file", getAsFile: () => f })) },
    }),
  ).toBe(false);
  expect(field.value).toBe("сравни");
  const toggle = ui.getByRole("button", { name: /^Вложения.*2 файла/ });
  expect(ui.queryByRole("list", { name: "Вложения" })).toBeNull();
  fireEvent.click(toggle);
  expect(ui.getAllByRole("listitem")).toHaveLength(2);
  fireEvent.click(ui.getByRole("button", { name: "Убрать файл раз.txt" }));
  expect(document.activeElement).toBe(ui.getByRole("button", { name: "Убрать файл два.csv" }));
  fireEvent.click(toggle);
  expect(ui.queryByRole("list", { name: "Вложения" })).toBeNull();
  expect(ui.getByText("два.csv")).toBeTruthy();
  expect(ui.queryByText("раз.txt")).toBeNull();
});
test("слишком много файлов не заменяют уже добавленные", () => {
  const { field, ui, drop } = setup();
  drop("первый.txt");
  fireEvent.paste(field, {
    clipboardData: { files: Array.from({ length: 10 }, (_, i) => new File(["a"], `${i}.md`)) },
  });
  expect(ui.getByText("первый.txt")).toBeTruthy();
  expect(ui.getByText(/до 10 файлов/)).toBeTruthy();
});

test("одноимённые вложения сохраняют свои строки и удаляются по отдельности", () => {
  const { field, ui, change, drop } = setup();
  drop("image.png");
  drop("image.png");
  drop("image.png");
  fireEvent.click(ui.getByRole("button", { name: /^Вложения.*3 файла/ }));
  const [first, , last] = ui.getAllByRole("listitem");
  function removeButton(index: number) {
    const button = ui.getAllByRole("button", { name: "Убрать файл image.png" })[index];
    if (!button) throw Error("Нет кнопки удаления");
    return button;
  }
  change("Сравни");
  fireEvent.click(removeButton(1));
  const remaining = ui.getAllByRole("listitem");
  expect(remaining).toHaveLength(2);
  expect(remaining[0]).toBe(first);
  expect(remaining[1]).toBe(last);
  expect(document.activeElement).toBe(removeButton(1));
  fireEvent.click(removeButton(1));
  expect(document.activeElement).toBe(removeButton(0));
  fireEvent.click(removeButton(0));
  expect(ui.queryByRole("button", { name: /^Вложения/ })).toBeNull();
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("Сравни");
});
