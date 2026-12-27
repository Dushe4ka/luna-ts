/** @jsxImportSource react */
import { expect, mock, spyOn, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { DEFAULT_APPEARANCE } from "../../src/renderer/src/state/appearance.ts";
import { defaultMakeClient } from "../../src/renderer/src/state/connection.ts";
import { settingsChanged } from "../../src/renderer/src/state/settings.ts";
import { Settings, type SettingsSection } from "../../src/renderer/src/views/Settings.tsx";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const off: ChannelStatus = { state: "off", projects: [] };
const account = "@owner · 42";
const connected: ChannelStatus = {
  state: "connected",
  account,
  bot: "LunaDemoBot",
  binding: "A",
  projects: [],
};
const pairing: ChannelStatus = {
  state: "pairing",
  bot: connected.bot,
  link: "https://t.me/LunaDemoBot?start=demo-code",
  projects: [],
};
const confirm: ChannelStatus = { ...pairing, state: "confirm", account, revision: "pending" };
const all: ChannelStatus = {
  ...connected,
  projectMode: "all",
  revision: "all",
  projects: [
    { path: "/shop", access: "edit", chats: true },
    { path: "/blog", access: "edit", chats: true },
    { path: "/gone", access: "edit", chats: true },
  ],
};
const selected: ChannelStatus = { ...connected, projectMode: "selected", revision: "selected" };
const allLabel = "Все проекты и чаты";
const selectedLabel = "Выбранные проекты";
const shopChats = "Чаты проекта · Магазин · /shop";
const blogChats = "Чаты проекта · Блог · /blog";
const projects = [
  { name: "Личное", kind: "personal", workdir: "/personal", exists: true },
  { name: "Удалён", kind: "project", workdir: "/gone", exists: false },
  { name: "Магазин", kind: "project", workdir: "/shop", exists: true },
  { name: "Блог", kind: "project", workdir: "/blog", exists: true },
];

function Harness({ client, bridge }: { client: LunaClient; bridge: LunaBridge }) {
  const [section, onSection] = useState<SettingsSection>("offline");
  return (
    <Settings
      client={client}
      bridge={bridge}
      task={null}
      section={section}
      onSection={onSection}
      onClose={() => {}}
      theme={{ mode: "system", setMode: () => {} }}
      appearance={{ appearance: DEFAULT_APPEARANCE, setAppearance: () => {} }}
    />
  );
}

async function setup(initial = off, offline = false, baseUrl = "http://127.0.0.1:4000") {
  const config = { offline };
  const channels = mock(async (): Promise<ChannelStatus> => initial);
  const channel = mock(async (_change: ChannelChange): Promise<ChannelStatus> => initial);
  const listProjects = mock(async () => projects);
  const openExternal = mock(async (_url: string) => "opened");
  const client = {
    baseUrl,
    channel,
    channels,
    getSettings: async () => ({ ...config }),
    listProjects,
  };
  const ui = render(
    <Harness
      client={client as unknown as LunaClient}
      bridge={{ openExternal } as unknown as LunaBridge}
    />,
  );
  await act(async () => {});
  const click = async (name: string) => {
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name }));
    });
  };
  const mode = (name: string) => ui.getByRole("radio", { name }) as HTMLInputElement;
  const choose = async (name: string) => {
    await act(async () => {
      fireEvent.click(mode(name));
    });
  };
  return { ui, click, mode, choose, channels, channel, listProjects, openExternal, config };
}

test("управление включается отдельно от проектов только после подтверждения на компьютере", async () => {
  const { ui, click, choose, mode, channel, channels } = await setup({
    ...all,
    control: "limited",
  });
  await click("Telegram");
  await click("Изменить режим");
  expect(mode("Ограниченный").checked).toBe(true);
  const dialog = ui.getByRole("alertdialog");
  expect(dialog.querySelectorAll("input[type=radio]")).toHaveLength(2);
  expect(dialog.textContent).toContain("/access");
  expect(dialog.textContent).toContain("с телефона");
  expect(dialog.textContent).toContain("без подтверждения");
  expect(dialog.textContent).toContain(account);
  expect(dialog.textContent).toContain("только на компьютере");
  expect(dialog.textContent).toContain("ограничения проектов");
  expect(dialog.textContent).toContain("Темы отвяжутся от чатов");
  expect((ui.getByRole("button", { name: "Сохранить режим" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  await choose("Как в Luna");
  await click("Отмена");
  expect(channel).not.toHaveBeenCalled();
  await click("Изменить режим");
  expect(mode("Ограниченный").checked).toBe(true);
  await choose("Как в Luna");
  channel.mockResolvedValueOnce({ ...all, control: "session", revision: "changed" });
  await click("Сохранить режим");
  expect(channel).toHaveBeenCalledWith({
    action: "control",
    control: "session",
    binding: all.binding,
    expectedRevision: all.revision,
  });
  expect(ui.getByText("Подключение · Как в Luna")).toBeTruthy();
  expect(ui.getByRole("group", { name: "Доступ из Telegram" }).textContent).toContain(
    "без подтверждения",
  );
  expect(mode(allLabel).checked).toBe(true);
  await click("Изменить режим");
  expect(mode("Как в Luna").checked).toBe(true);
  await choose("Ограниченный");
  channels.mockResolvedValueOnce({ ...all, control: "limited", revision: "other" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(ui.queryByRole("alertdialog")).toBeNull();
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(channel).toHaveBeenCalledTimes(1);
});

for (const control of ["ask", "full"] as const) {
  test(`Telegram · ${control} сохраняется до явного перехода на «Как в Luna»`, async () => {
    const { ui, click, choose, mode, channel } = await setup({ ...all, control });
    await click("Telegram");
    expect(ui.getByText(/Подключение · Прежний/).textContent).toContain(
      control === "ask" ? "с подтверждением" : "без подтверждения",
    );
    await click("Изменить режим");
    const dialog = ui.getByRole("alertdialog");
    expect(dialog.querySelectorAll("input[type=radio]")).toHaveLength(2);
    expect(mode("Как в Luna").checked).toBe(false);
    expect(mode("Ограниченный").checked).toBe(false);
    expect(ui.getByRole("button", { name: "Сохранить режим" })).toHaveProperty("disabled", true);
    expect(channel).not.toHaveBeenCalled();
    await choose("Как в Luna");
    channel.mockResolvedValueOnce({ ...all, control: "session", revision: "updated" });
    await click("Сохранить режим");
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith({
      action: "control",
      binding: all.binding,
      control: "session",
      expectedRevision: all.revision,
    });
    expect(ui.getByText("Подключение · Как в Luna")).toBeTruthy();
  });
}

test("режим не меняется при несохранённых правах или без подтверждения сервера", async () => {
  const { ui, click, choose, channel } = await setup({ ...all, control: "limited" });
  await click("Telegram");
  await choose(selectedLabel);
  expect((ui.getByRole("button", { name: "Изменить режим" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  await choose(allLabel);
  await click("Изменить режим");
  await choose("Как в Luna");
  channel.mockResolvedValueOnce(all);
  await click("Сохранить режим");
  expect(ui.getByRole("alert").textContent).toContain("не подтверждена");
  expect(ui.queryByRole("button", { name: "Изменить режим" })).toBeNull();
});

test("локальная привязка, проверка владельца, доверенные проекты, тест, выключение и отзыв", async () => {
  const { ui, click, channel, channels, listProjects, openExternal } = await setup();
  await click("Telegram");
  expect(listProjects).not.toHaveBeenCalled();
  const input = ui.getByLabelText("Токен бота") as HTMLInputElement;
  expect(input.type).toBe("password");
  expect(input.autocomplete).toBe("off");
  const configured = Promise.withResolvers<ChannelStatus>();
  channel.mockImplementationOnce(() => configured.promise);
  fireEvent.input(input, { target: { value: " fake-input " } });
  await click("Подключить бота");
  expect(channel).toHaveBeenCalledWith({ action: "setup", token: "fake-input" });
  expect(input.value).toBe("");
  expect(input.disabled).toBe(true);
  await act(async () => configured.resolve(pairing));
  expect(ui.getByText("/start demo-code")).toBeTruthy();
  expect(ui.getByRole("img", { name: "Код для привязки Telegram" })).toBeTruthy();
  expect(openExternal).not.toHaveBeenCalled();
  await click("Открыть в Telegram");
  expect(openExternal).toHaveBeenCalledWith(pairing.link);
  channels.mockResolvedValueOnce({ ...pairing, state: "confirm", account });
  await click("Обновить статус");
  expect(ui.getByText(account)).toBeTruthy();
  expect(ui.queryByRole("img", { name: "Код для привязки Telegram" }) === null).toBe(true);
  expect(channel).toHaveBeenCalledTimes(1);
  channel.mockResolvedValueOnce(connected);
  await click("Подтвердить аккаунт");
  expect(channel).toHaveBeenLastCalledWith({ action: "confirm", account });
  expect(ui.queryByText(allLabel) === null).toBe(true);
  expect(ui.getByText(/только переписка/)).toBeTruthy();
  expect(ui.getAllByRole("combobox")).toHaveLength(2);
  expect(ui.queryByText("/personal") === null).toBe(true);
  expect(ui.queryByText("/gone") === null).toBe(true);
  expect(ui.getByLabelText(/Магазин/)).toHaveProperty("value", "");
  fireEvent.change(ui.getByLabelText(/Магазин/), { target: { value: "read" } });
  fireEvent.change(ui.getByLabelText(/Блог/), { target: { value: "edit" } });
  const grants: ChannelStatus["projects"] = [
    { path: "/shop", access: "read", chats: true },
    { path: "/blog", access: "edit", chats: true },
  ];
  channels.mockResolvedValueOnce(connected);
  channel.mockResolvedValueOnce({ ...connected, projects: grants });
  await click("Сохранить доступ");
  expect(channel).toHaveBeenLastCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    projects: grants,
  });
  await click("Только переписка");
  channels.mockResolvedValueOnce({ ...connected, projects: grants });
  channel.mockResolvedValueOnce(connected);
  await click("Сохранить доступ");
  expect(channel).toHaveBeenLastCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    projects: [],
  });
  channel.mockResolvedValueOnce(connected);
  await click("Отправить тест");
  expect(channel).toHaveBeenLastCalledWith({ action: "test" });
  expect(ui.getByText(/Тестовое сообщение отправлено/)).toBeTruthy();
  channel.mockResolvedValueOnce({ ...connected, state: "disabled" });
  await click("Выключить канал");
  expect(channel).toHaveBeenLastCalledWith({ action: "disable" });
  expect(ui.queryByText("Отправить тест") === null).toBe(true);
  channel.mockResolvedValueOnce(connected);
  await click("Включить канал");
  expect(channel).toHaveBeenLastCalledWith({ action: "enable" });
  await click("Отозвать доступ");
  expect(ui.getByRole("alertdialog").textContent).toContain("расписаний");
  await click("Отмена");
  expect(channel).toHaveBeenLastCalledWith({ action: "enable" });
  await click("Отозвать доступ");
  channels.mockResolvedValueOnce(connected);
  channel.mockResolvedValueOnce(off);
  await click("Отвязать");
  expect(channel).toHaveBeenLastCalledWith({ action: "unlink" });
  expect(ui.queryByText(/@owner/) === null).toBe(true);
  expect(ui.getByLabelText("Токен бота")).toHaveProperty("value", "");
});

test("до подтверждения виден весь объём доступа, после него all не загружает папки", async () => {
  const { ui, click, mode, channel, listProjects } = await setup(confirm);
  await click("Telegram");
  expect(mode(allLabel).checked).toBe(true);
  expect(mode(selectedLabel).checked).toBe(false);
  const description = (name: string) =>
    document.getElementById(mode(name).getAttribute("aria-describedby") ?? "")?.textContent;
  expect(description(allLabel)).toContain("текущие и будущие доверенные проекты");
  expect(description(allLabel)).toContain("включая «Личное»");
  expect(description(selectedLabel)).toContain("Сначала только личный чат с ботом");
  expect(description(selectedLabel)).toContain("Чаты из «Личного» скрыты");
  const scope = ui.getByRole("group", { name: "Доступ из Telegram" });
  expect(scope.textContent).toContain("только по запросу");
  expect(scope.textContent).toContain("Как в Luna");
  expect(scope.textContent).toContain("/access");
  expect(scope.textContent).toContain("без подтверждения");
  expect(channel).not.toHaveBeenCalled();
  channel.mockResolvedValueOnce(all);
  await click("Подтвердить аккаунт");
  expect(channel.mock.calls).toEqual([
    [{ action: "confirm", account, expectedRevision: "pending" }],
  ]);
  expect(mode(allLabel).checked).toBe(true);
  expect(ui.queryByRole("combobox") === null).toBe(true);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  expect(listProjects).not.toHaveBeenCalled();
});

test("владелец может сразу ограничить доступ при подтверждении без промежуточной записи all", async () => {
  const { ui, click, choose, mode, channel, listProjects } = await setup(confirm);
  await click("Telegram");
  await choose(selectedLabel);
  expect(mode(selectedLabel).checked).toBe(true);
  expect(listProjects).not.toHaveBeenCalled();
  expect(channel).not.toHaveBeenCalled();
  channel.mockResolvedValueOnce(selected);
  await click("Подтвердить аккаунт");
  expect(channel.mock.calls).toEqual([
    [{ action: "confirm", account, projectMode: "selected", expectedRevision: "pending" }],
  ]);
  expect(mode(selectedLabel).checked).toBe(true);
  expect(ui.getAllByRole("combobox").map((el) => (el as HTMLSelectElement).value)).toEqual([
    "",
    "",
  ]);
  expect(ui.queryByRole("checkbox") === null).toBe(true);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  expect(listProjects).toHaveBeenCalledTimes(1);
});

test("all → выбранные начинает с нуля и сохраняет только явно добавленный проект", async () => {
  const { ui, click, choose, channel, listProjects } = await setup(all);
  await click("Telegram");
  expect(listProjects).not.toHaveBeenCalled();
  await choose(selectedLabel);
  expect(ui.getAllByRole("combobox").map((el) => (el as HTMLSelectElement).value)).toEqual([
    "",
    "",
  ]);
  expect(ui.queryByRole("checkbox") === null).toBe(true);
  expect(ui.queryByText("Снять доступ к этим папкам") === null).toBe(true);
  expect(ui.queryByText("/personal") === null).toBe(true);
  expect(ui.getByText(/До сохранения действует/).textContent).toContain(allLabel);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", false);
  fireEvent.change(ui.getByRole("combobox", { name: /Блог/ }), { target: { value: "read" } });
  const chats = ui.getByRole("checkbox", { name: blogChats }) as HTMLInputElement;
  expect(chats.checked).toBe(true);
  fireEvent.click(chats);
  await choose(allLabel);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  await choose(selectedLabel);
  expect(listProjects).toHaveBeenCalledTimes(1);
  expect(ui.getByRole("checkbox", { name: blogChats })).toHaveProperty("checked", false);
  expect(channel).not.toHaveBeenCalled();
  const grants: ChannelStatus["projects"] = [{ path: "/blog", access: "read", chats: false }];
  channel.mockResolvedValueOnce({ ...selected, projects: grants });
  await click("Сохранить доступ");
  expect(channel.mock.calls).toEqual([
    [
      {
        action: "projects",
        binding: "A",
        expectedRevision: "all",
        projectMode: "selected",
        projects: grants,
      },
    ],
  ]);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
});

test("оба режима можно сохранить с пустым списком, даже когда доверенных папок нет", async () => {
  const { ui, click, choose, mode, channel, listProjects } = await setup({ ...all, projects: [] });
  listProjects.mockResolvedValue([]);
  await click("Telegram");
  await choose(selectedLabel);
  expect(ui.getByText("Нет доступных доверенных папок.")).toBeTruthy();
  channel.mockResolvedValueOnce(selected);
  await click("Сохранить доступ");
  expect(mode(selectedLabel).checked).toBe(true);
  await choose(allLabel);
  channel.mockResolvedValueOnce({ ...all, projects: [] });
  await click("Сохранить доступ");
  expect(mode(allLabel).checked).toBe(true);
  expect(channel.mock.calls).toEqual([
    [
      {
        action: "projects",
        binding: "A",
        expectedRevision: "all",
        projectMode: "selected",
        projects: [],
      },
    ],
    [
      {
        action: "projects",
        binding: "A",
        expectedRevision: "selected",
        projectMode: "all",
        projects: [],
      },
    ],
  ]);
});

test("при переходе в all выбранные ранее права не передаются, включая недоступные папки", async () => {
  const { ui, click, choose, channel } = await setup({ ...selected, projects: all.projects });
  await click("Telegram");
  await choose(allLabel);
  expect(ui.queryByRole("combobox") === null).toBe(true);
  expect(ui.queryByText("Снять доступ к этим папкам") === null).toBe(true);
  channel.mockResolvedValueOnce(all);
  await click("Сохранить доступ");
  expect(channel.mock.calls).toEqual([
    [
      {
        action: "projects",
        binding: "A",
        expectedRevision: "selected",
        projectMode: "all",
        projects: [],
      },
    ],
  ]);
  await choose(selectedLabel);
  expect(ui.queryByRole("checkbox") === null).toBe(true);
});

test("при ошибке загрузки папок можно ограничить all до личного чата", async () => {
  const { ui, click, choose, channel, listProjects } = await setup(all);
  listProjects.mockRejectedValueOnce(new Error("internal"));
  await click("Telegram");
  await choose(selectedLabel);
  expect(ui.getByRole("alert").textContent).toContain("Не удалось загрузить");
  expect(ui.getByText(/останется только переписка/)).toBeTruthy();
  channel.mockResolvedValueOnce(selected);
  await click("Сохранить доступ");
  expect(channel).toHaveBeenCalledWith({
    action: "projects",
    binding: "A",
    expectedRevision: "all",
    projectMode: "selected",
    projects: [],
  });
});

test("ошибка записи доступна у кнопки сохранения, черновик можно отправить повторно", async () => {
  const { ui, click, choose, channel } = await setup(all);
  await click("Telegram");
  await choose(selectedLabel);
  channel.mockRejectedValueOnce(new Error("internal-only"));
  await click("Сохранить доступ");
  const error = ui.getByRole("alert");
  const save = ui.getByRole("button", { name: "Сохранить доступ" });
  expect(error.textContent).toContain("Права не сохранены");
  expect(error.textContent).not.toContain("internal-only");
  expect(document.activeElement === error).toBe(true);
  expect(error.nextElementSibling?.contains(save)).toBe(true);
  expect(save.getAttribute("aria-describedby")).toBe(error.id);
  expect(save).toHaveProperty("disabled", false);
  channel.mockResolvedValueOnce(selected);
  await click("Сохранить доступ");
  expect(channel.mock.calls[1]).toEqual(channel.mock.calls[0]);
  expect(ui.queryByRole("alert")).toBeNull();
  expect(ui.getByText("Доступ сохранён.")).toBeTruthy();
});

test("ответ без режима при попытке включить all не подтверждает расширение доступа", async () => {
  const { ui, click, choose, channel } = await setup(selected);
  await click("Telegram");
  await choose(allLabel);
  channel.mockResolvedValueOnce(connected);
  await click("Сохранить доступ");
  expect(ui.queryByText(allLabel) === null).toBe(true);
  expect(ui.queryByText("Доступ сохранён.") === null).toBe(true);
  expect(ui.getByRole("alert").textContent).toContain("режим");
  expect(ui.getByRole("alert") === document.activeElement).toBe(true);
  expect(ui.getAllByRole("combobox")).toHaveLength(2);
});

test("без ревизии смена одного режима на машине отменяет сохранение даже при тех же папках", async () => {
  const { ui, click, choose, channel, channels } = await setup({
    ...connected,
    projectMode: "selected",
  });
  await click("Telegram");
  await choose(allLabel);
  channels.mockResolvedValueOnce({ ...connected, projectMode: "all" });
  await click("Сохранить доступ");
  expect(channel).not.toHaveBeenCalled();
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
});

test("ответ с ошибкой и исключение не отражают секрет в форме или консоли", async () => {
  const { ui, click, channel } = await setup();
  await click("Telegram");
  const secret = "example-private-value";
  const spies = [spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "log")];
  try {
    channel
      .mockRejectedValueOnce(new Error(secret))
      .mockResolvedValueOnce({ ...off, error: secret });
    for (let attempt = 0; attempt < 2; attempt++) {
      const input = ui.getByLabelText("Токен бота");
      fireEvent.input(input, { target: { value: secret } });
      await click("Подключить бота");
      expect(input).toHaveProperty("value", "");
      expect(ui.getByRole("alert").textContent).toContain("Проверьте токен");
      expect(ui.container.innerHTML.includes(secret)).toBe(false);
    }
    expect(spies.some((spy) => JSON.stringify(spy.mock.calls).includes(secret))).toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("офлайн и удалённый клиент не запрашивают канал, closed не раскрывает настройки", async () => {
  for (const [offline, url] of [
    [true, "http://127.0.0.1:4000"],
    [false, "http://127.0.0.1.example.org:4000"],
  ] as const) {
    const { ui, channels } = await setup(connected, offline, url);
    expect(channels).not.toHaveBeenCalled();
    expect(ui.queryByText("Telegram") === null).toBe(true);
    ui.unmount();
  }
  const { ui, channels, channel, listProjects } = await setup({ ...connected, state: "closed" });
  expect(channels).toHaveBeenCalledTimes(1);
  expect(ui.queryByText("Telegram") === null).toBe(true);
  expect(channel).not.toHaveBeenCalled();
  expect(listProjects).not.toHaveBeenCalled();
});

test("одноразовая ссылка проверяется, просроченный аккаунт нельзя подтвердить", async () => {
  const { ui, click, channels, channel } = await setup({
    ...pairing,
    link: "https://t.me.other.invalid/another?start=bad",
  });
  await click("Telegram");
  expect(ui.queryByText("Открыть в Telegram") === null).toBe(true);
  channels.mockResolvedValueOnce({
    ...pairing,
    state: "confirm",
    account,
    expiresAt: Date.now() - 10,
  });
  await click("Обновить статус");
  expect(ui.getByText(/Срок привязки истёк/)).toBeTruthy();
  expect(ui.queryByText("Подтвердить аккаунт") === null).toBe(true);
  channel.mockResolvedValueOnce(pairing);
  await click("Новая ссылка");
  expect(channel).toHaveBeenCalledWith({ action: "pair" });
  expect(ui.getByText("/start demo-code")).toBeTruthy();
});

test("только открытая привязка обновляется, уход в офлайн отсекает поздний ответ", async () => {
  const timers = spyOn(window, "setTimeout");
  const cancel = spyOn(window, "clearTimeout");
  try {
    const { ui, click, channels, config } = await setup(pairing);
    const timer = () => timers.mock.calls.findIndex(([, delay]) => delay === 2500);
    expect(timer()).toBe(-1);
    await click("Telegram");
    const index = timer();
    const tick = timers.mock.calls[index]?.[0];
    if (typeof tick !== "function") throw new Error("Нет обновления");
    const late = Promise.withResolvers<ChannelStatus>();
    channels.mockImplementationOnce(() => late.promise);
    await act(async () => {
      tick();
    });
    expect(channels).toHaveBeenCalledTimes(2);
    config.offline = true;
    await act(async () => settingsChanged());
    expect(cancel).toHaveBeenCalledWith(timers.mock.results[index]?.value);
    await act(async () => late.resolve(connected));
    expect(ui.queryByText("Telegram") === null).toBe(true);
    expect(ui.queryByText(/@owner/) === null).toBe(true);
  } finally {
    timers.mockRestore();
    cancel.mockRestore();
  }
});

test("клиент окна запрещает перенаправления при отправке секрета на локальный сервер", async () => {
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(off));
  const client = defaultMakeClient({
    url: "http://127.0.0.1:4000",
    token: "stub",
    version: "test",
  });
  try {
    await client.channel({ action: "setup", token: "fake-input" });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4000/channels?control=1");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
  } finally {
    await client.close();
    transport.mockRestore();
  }
});

const first: ChannelStatus = {
  ...connected,
  revision: "v-first",
  projects: [{ path: "/shop", access: "read" }],
};
const update: ChannelStatus = { ...connected, revision: "v-next" };

test("отзыв права в CLI конфликтует со старым снимком и не выдаёт его повторно", async () => {
  const { ui, click, channel } = await setup(first);
  await click("Telegram");
  fireEvent.change(ui.getByLabelText(/Блог/), { target: { value: "edit" } });
  channel.mockResolvedValueOnce({ ...update, error: "internal-only" });
  await click("Сохранить доступ");
  expect(channel.mock.calls).toEqual([
    [
      {
        action: "projects",
        projectMode: "selected",
        binding: "A",
        expectedRevision: "v-first",
        projects: [...first.projects, { path: "/blog", access: "edit", chats: true }],
      },
    ],
  ]);
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(ui.container.textContent).not.toContain("internal-only");
  expect(ui.getByLabelText(/Магазин/)).toHaveProperty("value", "");
  expect(ui.getByLabelText(/Блог/)).toHaveProperty("value", "");
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  fireEvent.change(ui.getByLabelText(/Блог/), { target: { value: "read" } });
  await click("Сохранить доступ");
  expect(channel).toHaveBeenLastCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    expectedRevision: "v-next",
    projects: [{ path: "/blog", access: "read", chats: true }],
  });
});

test("новая ревизия сбрасывает несохранённые права даже при тех же папках", async () => {
  const { ui, click, channels, channel } = await setup(first);
  await click("Telegram");
  fireEvent.change(ui.getByLabelText(/Блог/), { target: { value: "edit" } });
  channels.mockResolvedValueOnce({ ...first, revision: "v-later" });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(ui.getByLabelText(/Блог/)).toHaveProperty("value", "");
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(channel).not.toHaveBeenCalled();
});

for (const changed of [
  { ...first, binding: "B", account: "@new" },
  { ...first, revision: "v-new" },
]) {
  test(`позднее обновление закрывает отзыв · ${changed.binding} · ${changed.revision}`, async () => {
    const { ui, click, channels, channel } = await setup(first);
    await click("Telegram");
    const delayed = Promise.withResolvers<ChannelStatus>();
    channels.mockImplementationOnce(() => delayed.promise);
    await click("Обновить статус");
    await click("Отозвать доступ");
    expect(ui.getByRole("alertdialog").textContent).toContain(account);
    expect(ui.getByText("Отвязать")).toHaveProperty("disabled", true);
    await act(async () => delayed.resolve(changed));
    expect(ui.queryByRole("alertdialog") === null).toBe(true);
    expect(channel).not.toHaveBeenCalled();
    await click("Отозвать доступ");
    expect(ui.getByRole("alertdialog").textContent).toContain(changed.account ?? account);
    await click("Отвязать");
    expect(channel.mock.calls).toEqual([
      [{ action: "unlink", expectedRevision: changed.revision }],
    ]);
  });
}

test("при ошибке действующий бот заменяется только после подтверждённой отвязки", async () => {
  const { ui, click, channel } = await setup({ ...first, state: "error" });
  await click("Telegram");
  expect(ui.queryByLabelText("Токен бота") === null).toBe(true);
  expect(ui.queryByText("Привязать аккаунт") === null).toBe(true);
  await click("Отозвать доступ");
  await click("Отмена");
  expect(channel).not.toHaveBeenCalled();
  expect(ui.queryByLabelText("Токен бота") === null).toBe(true);
  await click("Отозвать доступ");
  channel.mockResolvedValueOnce({ ...off, revision: "after-unlink" });
  await click("Отвязать");
  fireEvent.input(ui.getByLabelText("Токен бота"), { target: { value: "fake-input" } });
  await click("Подключить бота");
  expect(channel).toHaveBeenLastCalledWith({
    action: "setup",
    token: "fake-input",
    expectedRevision: "after-unlink",
  });
});

test("без ревизии перед выдачей прав проверяем текущие разрешения", async () => {
  const { ui, click, channels, channel } = await setup({ ...connected, projects: first.projects });
  await click("Telegram");
  fireEvent.change(ui.getByLabelText(/Блог/), { target: { value: "edit" } });
  channels.mockResolvedValueOnce(connected);
  await click("Сохранить доступ");
  expect(channel).not.toHaveBeenCalled();
  expect(ui.getByLabelText(/Магазин/)).toHaveProperty("value", "");
  expect(ui.getByRole("alert").textContent).toContain("изменились");
});

test("действия канала используют показанную ревизию, конфликт отвязки не повторяется", async () => {
  const { ui, click, channel } = await setup({ ...pairing, revision: "r1" });
  await click("Telegram");
  channel
    .mockResolvedValueOnce({ ...pairing, state: "confirm", account, revision: "r2" })
    .mockResolvedValueOnce({ ...connected, revision: "r3" })
    .mockResolvedValueOnce({ ...connected, revision: "r3" })
    .mockResolvedValueOnce({ ...connected, state: "disabled", revision: "r4" })
    .mockResolvedValueOnce({ ...connected, revision: "r5" })
    .mockResolvedValueOnce({
      ...connected,
      binding: "B",
      account: "@other",
      revision: "r6",
      error: "changed",
    });
  for (const label of [
    "Новая ссылка",
    "Подтвердить аккаунт",
    "Отправить тест",
    "Выключить канал",
    "Включить канал",
    "Отозвать доступ",
    "Отвязать",
  ])
    await click(label);
  expect(channel.mock.calls.map(([change]) => [change.action, change.expectedRevision])).toEqual([
    ["pair", "r1"],
    ["confirm", "r2"],
    ["test", "r3"],
    ["disable", "r3"],
    ["enable", "r4"],
    ["unlink", "r5"],
  ]);
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(ui.getByText(/@other/)).toBeTruthy();
  expect(ui.queryByRole("alertdialog") === null).toBe(true);
});

for (const access of ["read", "edit"] as const) {
  test(`чаты проекта · ${access} · включены при добавлении, можно отключить`, async () => {
    const { ui, click, channel } = await setup(update);
    await click("Telegram");
    expect(ui.queryByRole("checkbox") === null).toBe(true);
    expect(ui.getByText("/chats").parentElement?.textContent).toContain("Сохранить доступ");
    expect(ui.getByText("/projects").parentElement).toBe(ui.getByText("/chats").parentElement);
    fireEvent.change(ui.getByRole("combobox", { name: /Магазин/ }), { target: { value: access } });
    const chats = ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement;
    expect(chats.checked).toBe(true);
    expect(ui.getAllByRole("checkbox").length).toBe(1);
    const hint = document.getElementById(chats.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(hint).toContain("/chats");
    expect(hint).toContain("последние текстовые сообщения");
    expect(hint).toContain("без вложений");
    expect(channel).not.toHaveBeenCalled();
    const grant = { path: "/shop", access, chats: true };
    channel.mockResolvedValueOnce({ ...first, projects: [grant] });
    await click("Сохранить доступ");
    expect(channel.mock.calls).toEqual([
      [
        {
          action: "projects",
          projectMode: "selected",
          binding: "A",
          expectedRevision: "v-next",
          projects: [grant],
        },
      ],
    ]);
    const saved = ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement;
    expect(saved.checked).toBe(true);
    expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
    fireEvent.click(saved);
    expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", false);
    await click("Сохранить доступ");
    const change = channel.mock.calls[1]?.[0];
    if (change?.action !== "projects") throw new Error("Не отправлено изменение прав");
    expect(change.expectedRevision).toBe("v-first");
    expect(change.projects).toMatchObject([{ path: "/shop", access }]);
    expect(change.projects[0]?.chats === true).toBe(false);
  });
}

const sharedShop = { path: "/shop", access: "read", chats: true } as const;
const privateBlog = { path: "/blog", access: "edit", chats: false } as const;
const shared: ChannelStatus = { ...first, projects: [sharedShop, privateBlog] };

test("отдельная правка сохраняет чаты других папок и смена уровня не сбрасывает выбор", async () => {
  const { ui, click, channel } = await setup(shared);
  await click("Telegram");
  expect(ui.getAllByText("/chats").length).toBe(1);
  const blog = ui.getByRole("checkbox", { name: blogChats }) as HTMLInputElement;
  expect(blog.checked).toBe(false);
  fireEvent.click(blog);
  fireEvent.click(blog);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
  fireEvent.change(ui.getByRole("combobox", { name: /Блог/ }), { target: { value: "read" } });
  const projects = [sharedShop, { ...privateBlog, access: "read" as const }];
  channel.mockResolvedValueOnce({ ...update, projects });
  await click("Сохранить доступ");
  expect(channel).toHaveBeenCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    expectedRevision: "v-first",
    projects,
  });
  fireEvent.change(ui.getByRole("combobox", { name: /Магазин/ }), { target: { value: "edit" } });
  expect((ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement).checked).toBe(true);
  await click("Сохранить доступ");
  expect(channel).toHaveBeenLastCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    expectedRevision: "v-next",
    projects: [
      { ...sharedShop, access: "edit" },
      { ...privateBlog, access: "read" },
    ],
  });
});

for (const clearAll of [false, true]) {
  test(`повторное добавление проекта включает чаты · ${clearAll ? "все папки" : "одна папка"}`, async () => {
    const { ui, click, channel } = await setup({ ...first, projects: [sharedShop] });
    await click("Telegram");
    const picker = ui.getByRole("combobox", { name: /Магазин/ });
    if (clearAll) await click("Только переписка");
    else fireEvent.change(picker, { target: { value: "" } });
    expect(ui.queryByRole("checkbox") === null).toBe(true);
    fireEvent.change(picker, { target: { value: "read" } });
    const chats = ui.getByRole("checkbox", { name: shopChats });
    expect(chats).toHaveProperty("checked", true);
    expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
    fireEvent.click(chats);
    await click("Сохранить доступ");
    expect(channel).toHaveBeenCalledWith({
      action: "projects",
      projectMode: "selected",
      binding: "A",
      expectedRevision: "v-first",
      projects: [{ ...sharedShop, chats: false }],
    });
  });
}

test("чаты, отозванные на другом клиенте, не возвращаются при конфликте записи", async () => {
  const { ui, click, channel } = await setup(shared);
  await click("Telegram");
  fireEvent.click(ui.getByRole("checkbox", { name: blogChats }));
  channel.mockResolvedValueOnce({
    ...update,
    projects: [...first.projects, privateBlog],
    error: "conflict",
  });
  await click("Сохранить доступ");
  expect(channel.mock.calls).toEqual([
    [
      {
        action: "projects",
        projectMode: "selected",
        binding: "A",
        expectedRevision: "v-first",
        projects: [sharedShop, { ...privateBlog, chats: true }],
      },
    ],
  ]);
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect(ui.getAllByRole("checkbox").map((el) => (el as HTMLInputElement).checked)).toEqual([
    false,
    false,
  ]);
  expect(ui.getByText("Сохранить доступ")).toHaveProperty("disabled", true);
});

test("без ревизии смена только chats на другом клиенте отменяет старое сохранение", async () => {
  const { ui, click, channel, channels } = await setup({
    ...connected,
    projects: [sharedShop, privateBlog],
  });
  await click("Telegram");
  fireEvent.change(ui.getByRole("combobox", { name: /Блог/ }), { target: { value: "read" } });
  channels.mockResolvedValueOnce({ ...connected, projects: [...first.projects, privateBlog] });
  await click("Сохранить доступ");
  expect(channel).not.toHaveBeenCalled();
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect((ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement).checked).toBe(false);
});

test("обновление привязки блокирует флажки и сбрасывает несохранённый доступ к чатам", async () => {
  const { ui, click, channel, channels } = await setup(first);
  await click("Telegram");
  const chats = ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement;
  fireEvent.click(chats);
  const delayed = Promise.withResolvers<ChannelStatus>();
  channels.mockImplementationOnce(() => delayed.promise);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(chats.disabled).toBe(true);
  expect((ui.getByText("Сохранить доступ") as HTMLButtonElement).disabled).toBe(true);
  await act(async () =>
    delayed.resolve({ ...first, revision: "v-new", binding: "new", account: "@new" }),
  );
  expect(ui.getByRole("alert").textContent).toContain("изменились");
  expect((ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement).checked).toBe(false);
  expect((ui.getByText("Сохранить доступ") as HTMLButtonElement).disabled).toBe(true);
  expect(channel).not.toHaveBeenCalled();
});

test("настройка чатов не снимает разрешения временно недоступной папки", async () => {
  const hidden = { ...sharedShop, path: "/gone" };
  const { ui, click, channel } = await setup({ ...first, projects: [hidden, privateBlog] });
  await click("Telegram");
  expect(ui.getAllByRole("checkbox").length).toBe(1);
  fireEvent.click(ui.getByRole("checkbox", { name: blogChats }));
  await click("Сохранить доступ");
  expect(channel).toHaveBeenCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    expectedRevision: "v-first",
    projects: [hidden, { ...privateBlog, chats: true }],
  });
});

test("с недоступных папок можно снять права явно, сохранив остальные чаты", async () => {
  const { ui, click, channel } = await setup({
    ...first,
    projects: [{ ...privateBlog, path: "/gone" }, sharedShop],
  });
  await click("Telegram");
  expect((ui.getByText("Сохранить доступ") as HTMLButtonElement).disabled).toBe(true);
  await click("Снять доступ к этим папкам");
  expect(channel).not.toHaveBeenCalled();
  expect((ui.getByRole("checkbox", { name: shopChats }) as HTMLInputElement).checked).toBe(true);
  await click("Сохранить доступ");
  expect(channel).toHaveBeenCalledWith({
    action: "projects",
    projectMode: "selected",
    binding: "A",
    expectedRevision: "v-first",
    projects: [sharedShop],
  });
});
