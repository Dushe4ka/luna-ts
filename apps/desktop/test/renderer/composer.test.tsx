/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandInfo, CommandResultWire, LunaClient } from "@luna/client";
import type { Material, MessageQueue, QueueAction } from "@luna/protocol";
import type { SendTurnOptions, SessionView, SubmissionResult } from "@luna/react";
import { act, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import {
  Composer,
  NOT_READY,
  PLACEHOLDER,
  PLACEHOLDER_SHORT,
  RAISE_LATER,
  WAIT_ANSWER,
} from "../../src/renderer/src/components/Composer.tsx";
import { ConfirmDialog } from "../../src/renderer/src/components/ConfirmDialog.tsx";
import {
  DENIES_STILL_APPLY,
  FULL_ACCESS_TEXT,
} from "../../src/renderer/src/components/FullAccessDialog.tsx";
import { allowedWhileBusy } from "../../src/renderer/src/state/commands.ts";
import type { TaskStatus } from "../../src/renderer/src/state/projects.ts";
import type { SessionApi } from "../../src/renderer/src/state/session.ts";
import { settingsChanged } from "../../src/renderer/src/state/settings.ts";
import { AskLuna } from "../../src/renderer/src/views/settings/AskLuna.tsx";
import { withDom } from "./setup.ts";

withDom();

const SID = "s-1";
const WORKDIR = "/home/u/Мои проекты/сайт";

const COMMANDS: CommandInfo[] = [
  { name: "/usage", help: "show token usage and cost this session", kind: "read" },
  { name: "/undo", help: "revert the last turn (files + conversation)", kind: "mutate" },
  { name: "/clear", help: "clear the screen", kind: "ui" },
  { name: "/access", help: "access level", kind: "mutate" },
];

const VIEW: SessionView = {
  items: [],
  busy: false,
  thought: "",
  approvals: [],
  usage: null,
  cost: null,
  todos: [],
  error: null,
};

const result = (patch: Partial<CommandResultWire> = {}): CommandResultWire => ({
  text: "",
  notices: [],
  choice: null,
  confirm: null,
  prompt: null,
  effects: {},
  ...patch,
});

interface FakeOptions {
  state?: Record<string, unknown>;
  files?: string[];
  commandResult?: CommandResultWire | ((line: string) => CommandResultWire);
}

function fake(opts: FakeOptions = {}) {
  const calls = {
    send: [] as [string, SendTurnOptions | undefined][],
    cancel: 0,
    serverCancel: 0,
    commands: [] as string[],
    run: [] as string[],
    queue: [] as QueueAction[],
    state: 0,
    files: [] as string[],
  };
  let state: Record<string, unknown> = {
    model: "qwen3-32b",
    provider: "lmstudio",
    access: "ask",
    offline: false,
    usage_summary: "12k in · 3k out · $0.04",
    ...opts.state,
  };
  let queue: MessageQueue = { sessionId: SID, mode: "queue", paused: false, items: [] };
  const client = {
    messageQueue: async () => queue,
    queueAction: async (id: string, action: QueueAction) => {
      expect(id).toBe(SID);
      calls.queue.push(action);
      if (action.action === "send")
        queue = {
          ...queue,
          items: [
            ...queue.items,
            {
              id: calls.queue.length,
              source: action.source,
              content: String(action.body.content),
              attachments: 0,
              now: !!action.now,
            },
          ],
        };
      return queue;
    },
    state: async () => {
      calls.state += 1;
      return state;
    },
    commands: async (workdir: string) => {
      calls.commands.push(workdir);
      return COMMANDS;
    },
    runCommand: async (_id: string, line: string) => {
      calls.run.push(line);
      const level = /^\/access (\w+)/.exec(line)?.[1];
      if (level !== undefined) state = { ...state, access: level };
      const r = opts.commandResult;
      return typeof r === "function" ? r(line) : (r ?? result());
    },
    cancel: async () => {
      calls.serverCancel += 1;
      return true;
    },
  } as unknown as LunaClient;
  const listFiles = async (_workdir: string, prefix: string) => {
    calls.files.push(prefix);
    return (opts.files ?? ["src/app.ts", "src/main.ts"]).filter((p) => p.startsWith(prefix));
  };
  return { client, calls, listFiles };
}

async function settle(ms = 0) {
  await act(async () => {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

interface MountOptions extends FakeOptions {
  textDraft?: { text: string; literalSummary?: boolean };
  /** Тот же клиент, что у прошлого монтирования. */
  reuse?: ReturnType<typeof fake>;
  busy?: boolean;
  /** Хранилище ленты ещё не готово (история не загружена). */
  notLive?: boolean;
  status?: TaskStatus | null;
  telegramActive?: boolean;
  readOnly?: boolean;
  noClient?: boolean;
  onSend?: (
    text: string,
    options: SendTurnOptions | undefined,
  ) => SubmissionResult | undefined | Promise<SubmissionResult | undefined>;
}

async function mount(opts: MountOptions = {}) {
  const f = opts.reuse ?? fake(opts);
  const session: SessionApi = {
    view: { ...VIEW, busy: opts.busy ?? false },
    live: !opts.notLive,
    send: async (text, o) => {
      f.calls.send.push([text, o]);
      return opts.onSend?.(text, o);
    },
    cancel: async () => {
      f.calls.cancel += 1;
    },
    decide: async () => {},
  };
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(
      <Composer
        client={opts.noClient ? null : f.client}
        textDraft={opts.textDraft}
        {...(opts.textDraft ? { onProfiles: () => {} } : {})}
        session={session}
        sessionId={SID}
        workdir={WORKDIR}
        readOnly={opts.readOnly ?? false}
        status={opts.status ?? null}
        telegramActive={!!opts.telegramActive}
        listFiles={f.listFiles}
        debounceMs={20}
      />,
    );
  });
  await settle();
  if (view === undefined) throw new Error("render не выполнился");
  const ui = view;
  const input = () =>
    ui.getByRole("combobox", { name: "Сообщение для Luna" }) as HTMLTextAreaElement;
  const type = async (value: string) => {
    await act(async () => {
      // react-dom загружен раньше happy-dom и следит за вводом запасным путём: значение
      // замечается по фокусу и следующему keyup, а не по событию change
      input().focus();
      fireEvent.change(input(), { target: { value } });
      fireEvent.keyUp(input(), { key: "Unidentified" });
    });
  };
  const key = async (k: string, init: Record<string, unknown> = {}) => {
    await act(async () => {
      fireEvent.keyDown(input(), { key: k, ...init });
    });
    await settle();
  };
  const click = async (el: Element) => {
    await act(async () => {
      fireEvent.click(el);
    });
    await settle();
  };
  /** Выбрать уровень в меню бейджа доступа. */
  const pick = async (label: string) => {
    await click(ui.getByRole("button", { name: /^Доступ:/ }));
    await click(ui.getByRole("menuitemradio", { name: label }));
  };
  return { ui, ...f, input, type, key, click, pick };
}

describe("поле ввода: отправка", () => {
  test("Enter отправляет и очищает поле, Shift+Enter — нет", async () => {
    const m = await mount();
    await m.type("привет");
    await m.key("Enter", { shiftKey: true });
    expect(m.calls.send).toEqual([]);
    await m.key("Enter");
    expect(m.calls.send.map(([t]) => t)).toEqual(["привет"]);
    expect(m.input().value).toBe("");
  });

  test("Enter во время набора через IME не отправляет", async () => {
    const m = await mount();
    await m.type("привет");
    await m.key("Enter", { isComposing: true });
    await m.key("Enter", { keyCode: 229 });
    expect(m.calls.send).toEqual([]);
  });

  test("пустое поле не отправляется", async () => {
    const m = await mount();
    await m.type("   ");
    await m.key("Enter");
    expect(m.calls.send).toEqual([]);
  });

  test("пока неизвестен режим, при занятом чате Enter сохраняет черновик", async () => {
    const snapshot = Promise.withResolvers<MessageQueue>();
    const f = fake();
    f.client.messageQueue = () => snapshot.promise;
    const m = await mount({ reuse: f, busy: true });
    await m.type("не прерывай");
    await m.key("Enter");
    expect(m.ui.queryByText(/попадёт в очередь/)).toBeNull();
    expect(m.ui.queryByRole("button", { name: "В очередь" })).toBeNull();
    expect(m.input().value).toBe("не прерывай");
    expect(m.calls.queue).toEqual([]);
    const stop = m.ui.getByRole("button", { name: "Стоп" });
    stop.focus();
    fireEvent.keyDown(stop, { key: " " });
    await act(async () =>
      snapshot.resolve({ sessionId: SID, paused: false, mode: "interrupt", items: [] }),
    );
    expect(stop.isConnected).toBe(false);
    expect(document.activeElement === m.input()).toBe(true);
    fireEvent.keyUp(stop, { key: " " });
    fireEvent.click(stop);
    expect(m.ui.getByText(/прервёт ответ/)).toBeTruthy();
    expect(m.ui.getByRole("button", { name: "Прерывать и отправлять" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(m.calls.queue).toEqual([]);
  });

  test("смена режима с ошибкой оставляет черновик до успешного обновления", async () => {
    const f = fake();
    const m = await mount({ reuse: f, busy: true });
    await m.type("следующий запрос");
    const loading = Promise.withResolvers<MessageQueue>();
    f.client.messageQueue = () => loading.promise;
    act(() => settingsChanged());
    expect(m.ui.queryByRole("button", { name: "В очередь" })).toBeNull();
    await act(async () => loading.reject(new Error("offline")));
    expect(m.ui.getByRole("button", { name: "Стоп" })).toBeTruthy();
    expect(m.ui.queryByRole("button", { name: "Отправить сейчас" })).toBeNull();
    await m.key("Enter");
    expect(m.input().value).toBe("следующий запрос");
    f.client.messageQueue = async () => ({
      sessionId: SID,
      mode: "interrupt",
      paused: false,
      items: [],
    });
    await m.click(m.ui.getByRole("button", { name: "Обновить" }));
    expect(m.ui.getByRole("button", { name: "Прерывать и отправлять" })).toBeTruthy();
    expect(m.calls.queue).toEqual([]);
    expect(m.calls.send).toEqual([]);
  });

  test("автоповтор Enter на кнопке очереди не вызывает остановку", async () => {
    const m = await mount({ busy: true });
    await m.type("запрос");
    const button = m.ui.getByRole("button", { name: "В очередь" });
    button.focus();
    await m.click(button);
    expect(button.isConnected).toBe(false);
    expect(document.activeElement === m.input()).toBe(true);
    fireEvent.click(button);
    expect(m.calls.cancel).toBe(0);
    expect(m.calls.queue).toHaveLength(1);
  });

  test("ошибка записи в очередь не стирает ни первый, ни следующий текст", async () => {
    const f = fake();
    const action = Promise.withResolvers<MessageQueue>();
    f.client.queueAction = () => action.promise;
    const m = await mount({ reuse: f, busy: true });
    await m.type("первое");
    await m.key("Enter");
    await m.type("второе");
    await act(async () => action.reject(new Error("offline")));
    expect(m.input().value).toBe("второе");
    expect(m.ui.getByText("первое")).toBeTruthy();
    await m.click(m.ui.getByRole("button", { name: "Поменять местами" }));
    expect(m.input().value).toBe("первое");
    expect(m.ui.getByText("второе")).toBeTruthy();
  });

  test("во время хода доступны «Стоп», очередь и явная отправка сейчас без изменения текста", async () => {
    const m = await mount({ busy: true });
    expect(m.ui.queryByRole("button", { name: "Отправить" })).toBeNull();
    expect(m.ui.queryByRole("button", { name: "В очередь" })).toBeNull();
    expect(m.ui.queryByRole("region", { name: "Очередь сообщений" })).toBeNull();
    await m.type("   ");
    expect(m.ui.container.querySelector(".mq, .mq-strip, .mq-count, .mq-now")).toBeNull();
    expect(m.ui.queryByText(/попадёт в очередь/)).toBeNull();
    expect(m.ui.queryByRole("button", { name: "Пауза" })).toBeNull();
    const stopButton = m.ui.getByRole("button", { name: "Стоп" });
    expect(stopButton.getAttribute("title")).toBe("Стоп");
    await m.click(stopButton);
    expect(m.calls.cancel).toBe(1);
    await m.type("ещё");
    expect(m.ui.queryByRole("button", { name: "Стоп" })).toBeNull();
    expect(m.ui.getByRole("button", { name: "В очередь" })).toBeTruthy();
    await m.key("Enter");
    expect(m.ui.getByRole("button", { name: "Стоп" })).toBeTruthy();
    expect(m.calls.send).toEqual([]);
    expect(m.input().value).toBe("");
    expect(m.calls.queue[0]).toMatchObject({
      action: "send",
      source: "desktop",
      body: { workdir: WORKDIR, content: "ещё" },
    });
    expect(m.calls.queue[0]).not.toHaveProperty("now");
    expect(m.ui.queryByRole("list", { name: "Сообщения в очереди" })).toBeNull();
    await m.click(m.ui.getByRole("button", { name: "В очереди · 1", expanded: false }));
    await m.type("  ещё\nточно  ");
    expect(m.ui.getByRole("button", { name: "Отправить сейчас" })).toBeTruthy();
    await m.click(m.ui.getByRole("button", { name: "Отправить черновик сейчас" }));
    expect(m.calls.queue[1]).toMatchObject({
      action: "send",
      source: "desktop",
      now: true,
      body: { content: "  ещё\nточно  " },
    });
    expect(m.calls.cancel).toBe(1);
  });

  test("клавиатура переносит фокус со счётчика в очередь, Escape возвращает его", async () => {
    const m = await mount({ busy: true });
    await m.type("Следующий вопрос");
    await m.key("Enter");
    const count = m.ui.getByRole("button", { name: "В очереди · 1", expanded: false });
    count.focus();
    fireEvent.click(count, { detail: 0 });
    const panel = m.ui.getByRole("region", { name: "Очередь сообщений" });
    expect(panel.matches("section.mq")).toBe(true);
    expect(panel.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement === panel).toBe(true);
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(panel.hidden).toBe(true);
    expect(count.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement === count).toBe(true);
    expect(m.calls.queue).toHaveLength(1);
    expect(m.calls.cancel).toBe(0);
  });

  test("компактная очередь над настройками сохраняет правку и черновик при сворачивании", async () => {
    const m = await mount({ busy: true });
    for (const text of ["Первый вопрос", "Второй вопрос"]) {
      await m.type(text);
      await m.key("Enter");
    }
    const toggle = (expanded: boolean) =>
      m.ui.getByRole("button", { name: "В очереди · 2", expanded });
    const meta = m.ui.container.querySelector(".composer__meta");
    const collapsed = () => {
      expect(meta?.lastElementChild).toBe(toggle(false));
      expect(toggle(false).matches(".mq-count")).toBe(true);
      expect(m.ui.queryByRole("region", { name: "Очередь сообщений" })).toBeNull();
      expect(m.ui.queryByRole("list", { name: "Сообщения в очереди" })).toBeNull();
      expect(
        m.ui.queryAllByRole("button", {
          name: /^(Пауза|Возобновить|Очистить|Отправить сейчас|Изменить|Удалить|Сохранить)$/,
        }),
      ).toHaveLength(0);
    };
    expect(m.ui.container.querySelector(".mq")).toBeNull();
    collapsed();
    expect(m.ui.queryByRole("button", { name: "Отправить черновик сейчас" })).toBeNull();
    await m.type("  Новый вопрос  ");
    expect(m.ui.getByRole("button", { name: "Отправить черновик сейчас" })).toBeTruthy();
    await m.click(toggle(false));
    expect(meta?.lastElementChild).toBe(toggle(true));
    const panel = m.ui.getByRole("region", { name: "Очередь сообщений" });
    expect(panel.matches(".mq")).toBe(true);
    expect(meta?.previousElementSibling).toBe(panel);
    expect(toggle(true).getAttribute("aria-controls")).toBe(panel.id);
    const queue = within(panel);
    expect(queue.getByRole("button", { name: "Пауза" })).toBeTruthy();
    expect(queue.getByRole("button", { name: "Очистить" })).toBeTruthy();
    const list = queue.getByRole("list", { name: "Сообщения в очереди" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const [index, row] of rows.entries()) {
      expect(within(row).getByText(index === 0 ? "Первый вопрос" : "Второй вопрос")).toBeTruthy();
      expect(within(row).getByRole("button", { name: "Отправить сейчас" })).toBeTruthy();
    }
    const second = rows[1];
    if (!second) throw Error("Нет второго элемента очереди");
    await m.click(within(second).getByRole("button", { name: "Изменить" }));
    const editor = () => m.ui.getByRole("textbox", { name: "Текст сообщения в очереди" });
    const unsaved = "  Уточнение\nко второму вопросу  ";
    const edit = editor();
    edit.focus();
    fireEvent.change(edit, { target: { value: unsaved } });
    fireEvent.keyUp(edit, { key: "Unidentified" });
    await m.click(toggle(true));
    collapsed();
    expect(m.ui.container.querySelector(".mq[hidden]")).toBe(panel);
    expect(m.ui.queryByRole("textbox", { name: "Текст сообщения в очереди" })).toBeNull();
    await m.click(toggle(false));
    expect(editor()).toHaveProperty("value", unsaved);
    expect(m.input().value).toBe("  Новый вопрос  ");
    expect(m.calls.queue).toHaveLength(2);
  });

  test("задача идёт без хода этого окна — «Стоп» отменяет на сервере", async () => {
    const m = await mount({ status: "running" });
    await m.click(m.ui.getByRole("button", { name: "Стоп" }));
    expect(m.calls.serverCancel).toBe(1);
  });

  test("папка пропала или нет связи — поле недоступно и сказано почему", async () => {
    const gone = await mount({ readOnly: true });
    expect(gone.input().disabled).toBe(true);
    expect(gone.ui.getByText(/только для чтения/)).toBeTruthy();
    gone.ui.unmount();
    const lost = await mount({ noClient: true });
    expect(lost.input().disabled).toBe(true);
    expect(lost.ui.getByText(/Нет связи с Luna/)).toBeTruthy();
  });
});

describe("поле ввода: ширина чата", () => {
  test("подсказка меняется при движении боковой панели без изменения окна", async () => {
    const before = globalThis.ResizeObserver;
    let resize: (width: number) => void = () => {};
    globalThis.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (!target.matches(".composer__input")) return;
        resize = (width) =>
          this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this);
      }
      unobserve() {}
      disconnect() {}
    };
    try {
      const m = await mount();
      act(() => resize(245));
      expect(m.input().getAttribute("placeholder")).toBe(PLACEHOLDER_SHORT);
      act(() => resize(460));
      expect(m.input().getAttribute("placeholder")).toBe(PLACEHOLDER);
      m.ui.unmount();
    } finally {
      globalThis.ResizeObserver = before;
    }
  });
});

describe("поле ввода: автодополнение", () => {
  test("«/» — команды папки без команд терминала; ↓ и Enter вставляют, а не отправляют", async () => {
    const m = await mount();
    expect(m.calls.commands).toEqual([WORKDIR]);
    await m.type("/u");
    const list = m.ui.getByRole("listbox", { name: "Команды" });
    const names = within(list)
      .getAllByRole("option")
      .map((o) => o.querySelector(".suggest__label")?.textContent);
    expect(names).toEqual(["/usage", "/undo"]);
    await m.type("/");
    expect(m.ui.queryByRole("option", { name: /\/clear/ })).toBeNull();
    await m.type("/u");
    await m.key("ArrowDown");
    expect(m.ui.getByRole("option", { selected: true }).textContent).toContain("/undo");
    await m.key("Enter");
    expect(m.input().value).toBe("/undo ");
    expect(m.calls.send).toEqual([]);
    expect(m.calls.run).toEqual([]);
    expect(m.ui.queryByRole("listbox")).toBeNull();
  });

  test("Esc закрывает список; список команд берётся из кэша папки", async () => {
    const m = await mount();
    await m.type("/u");
    await m.key("Escape");
    expect(m.ui.queryByRole("listbox")).toBeNull();
    m.ui.unmount();
    await mount({ reuse: m });
    expect(m.calls.commands).toEqual([WORKDIR]);
  });

  test("Черновик сводки показывает адрес только в подробностях получателя", async () => {
    const m = await mount({
      textDraft: { text: "Проверить", literalSummary: true },
      state: {
        lead_profile: {
          ref: { scope: "builtin", id: "analyst" },
          name: "Аналитик",
          revision: "r2",
          status: "ready",
          reviewId: "review-2",
          recipients: [
            { role: "main", model: "test", provider: "local", address: "https://local.test" },
          ],
        },
      },
    });
    const details = m.ui.getByText("https://local.test").closest("details");
    expect(details?.open).toBe(false);
    expect(m.calls.send).toHaveLength(0);
  });

  test("отказ профиля до SSE сохраняет и обычный текст, и буквальную сводку", async () => {
    for (const literalSummary of [false, true]) {
      const textDraft = { text: "Сохранить черновик", literalSummary };
      const m = await mount({
        textDraft,
        state: {
          lead_profile: {
            ref: { scope: "builtin", id: "analyst" },
            name: "Аналитик",
            revision: "r2",
            status: "ready",
            reviewId: "review-2",
          },
        },
        onSend: () => ({ status: "rejected" }),
      });
      await m.type("Сохранить черновик");
      await m.key("Enter");
      expect(m.calls.send).toHaveLength(1);
      expect(m.calls.send[0]?.[1]?.expectedProfile).toBe("review-2");
      expect(!!m.calls.send[0]?.[1]?.literalSummary).toBe(literalSummary);
      expect(m.input().value).toBe("Сохранить черновик");
      expect(textDraft.text).toBe("Сохранить черновик");
      m.ui.unmount();
    }
  });

  test("/btw передаёт привязку из состояния сессии, включая явный null", async () => {
    for (const reviewId of ["review-2", null]) {
      const f = fake({
        state: reviewId
          ? {
              lead_profile: {
                ref: { scope: "builtin", id: "analyst" },
                name: "Аналитик",
                revision: "r2",
                status: "ready",
                reviewId,
              },
            }
          : {},
      });
      const calls: unknown[][] = [];
      f.client.runCommand = async (...args) => {
        calls.push(args);
        return result();
      };
      const m = await mount({ reuse: f });
      await m.type("/btw вопрос");
      await m.key("Enter");
      expect(calls).toEqual([[SID, "/btw вопрос", WORKDIR, reviewId]]);
      m.ui.unmount();
    }
  });

  test("slash-команда уходит на сервер, её ответ виден под полем", async () => {
    const m = await mount({ commandResult: result({ text: "12k in · 3k out" }) });
    await m.type("/usage");
    await m.key("Enter");
    expect(m.calls.run).toEqual(["/usage"]);
    expect(m.calls.send).toEqual([]);
    expect(m.ui.getByText("12k in · 3k out")).toBeTruthy();
  });

  test("«@» спрашивает listFiles с паузой, Tab вставляет путь", async () => {
    const m = await mount();
    await m.type("глянь @s");
    await m.type("глянь @sr");
    await m.type("глянь @src/a");
    expect(m.calls.files).toEqual([]);
    await settle(40);
    expect(m.calls.files).toEqual(["src/a"]);
    const list = m.ui.getByRole("listbox", { name: "Файлы" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["src/app.ts"]);
    await m.key("Tab");
    expect(m.input().value).toBe("глянь @src/app.ts ");
  });
});

describe("доступ и модель", () => {
  test("бейджи уровня и модели над полем; модель и расход под полем не повторяются", async () => {
    const m = await mount();
    expect(m.ui.getByRole("button", { name: /^Доступ:/ }).textContent).toContain(
      "Запрашивать разрешение",
    );
    expect(m.ui.getByRole("button", { name: "Сменить модель: qwen3-32b" }).textContent).toBe(
      "qwen3-32b",
    );
    // модель и расход — в бейдже и в панели «О задаче»; строка под полем только для «Офлайн»
    expect(m.ui.container.querySelector(".status-line")).toBeNull();
    expect(m.ui.container.textContent).not.toContain("12k in");
  });

  test("офлайн — «Офлайн» под полем ввода", async () => {
    const m = await mount({ state: { offline: true } });
    expect(m.ui.container.querySelector(".status-line")?.textContent).toBe("Офлайн");
  });

  test("три режима с пояснениями и галочкой, смена режима перечитывает состояние", async () => {
    const m = await mount();
    const trigger = m.ui.getByRole("button", { name: /^Доступ:/ });
    await m.click(trigger);
    const menu = within(m.ui.getByRole("menu", { name: "Как подтверждать действия Luna?" }));
    const options = menu.getAllByRole("menuitemradio");
    expect(options).toHaveLength(3);
    for (const [index, name] of [
      "Запрашивать разрешение",
      "Подтверждать за меня",
      "Полный доступ",
    ].entries()) {
      const item = menu.getByRole("menuitemradio", { name });
      expect(options[index]).toBe(item);
      expect(item.getAttribute("aria-checked")).toBe(String(index === 0));
      expect(!!item.querySelector("svg")).toBe(index === 0);
      expect(item.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(options[0]?.textContent).toContain("запуском команд");
    expect(options[1]?.textContent).toContain("рискованные — с подтверждением");
    expect(options[2]?.textContent).toContain("вне проекта");
    const before = m.calls.state;
    await m.click(menu.getByRole("menuitemradio", { name: "Подтверждать за меня" }));
    expect(m.calls.run).toEqual(["/access auto"]);
    expect(m.calls.state).toBeGreaterThan(before);
    expect(trigger.textContent).toContain("Подтверждать за меня");
    expect(document.activeElement).toBe(trigger);
  });

  test("стрелки, подробности и Escape не меняют доступ и возвращают фокус", async () => {
    const m = await mount({ state: { access: "auto" } });
    const trigger = m.ui.getByRole("button", { name: /^Доступ:/ });
    const key = (key: string) => fireEvent.keyDown(document.activeElement ?? trigger, { key });
    trigger.focus();
    key("ArrowDown");
    expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
    key("ArrowDown");
    expect(document.activeElement?.textContent).toContain("Полный доступ");
    key("Home");
    const details = m.ui.getByRole("menuitem", { name: "Подробнее" });
    expect(document.activeElement).toBe(details);
    await m.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(m.ui.getByText(/Настройки → Доступ/)).toBeTruthy();
    key("End");
    key("ArrowUp");
    expect(document.activeElement?.textContent).toContain("Подтверждать за меня");
    key("Escape");
    expect(m.ui.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    key("ArrowUp");
    expect(m.ui.getByRole("menu")).toBeTruthy();
    expect(
      fireEvent.keyDown(document.activeElement ?? trigger, { key: "Tab", shiftKey: true }),
    ).toBe(true);
    expect(m.ui.queryByRole("menu")).toBeNull();
    expect(m.calls.run).toEqual([]);
  });

  test("сохранённый edits остаётся текущим режимом без выбора и повышения", async () => {
    const m = await mount({ state: { access: "edits" } });
    const trigger = m.ui.getByRole("button", { name: /Автоправки \(старый режим\)/ });
    await m.click(trigger);
    const menu = within(m.ui.getByRole("menu"));
    expect(menu.queryByRole("menuitemradio", { name: /Автоправки/ })).toBeNull();
    expect(menu.queryByRole("menuitemradio", { checked: true })).toBeNull();
    expect(menu.getAllByRole("menuitemradio")).toHaveLength(3);
    expect(m.calls.run).toEqual([]);
  });

  test("полный доступ предупреждает об изменениях вне проекта, отмена не меняет чат", async () => {
    const m = await mount();
    await m.pick("Полный доступ");
    const dialog = m.ui.getByRole("alertdialog");
    expect(dialog.textContent).toContain(FULL_ACCESS_TEXT);
    expect(dialog.textContent).toContain("вне проекта");
    expect(dialog.textContent).toContain("только для этого чата");
    expect(document.activeElement?.textContent).toBe("Отмена");
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    expect(dialog.textContent).toContain(DENIES_STILL_APPLY);
    expect(
      within(dialog)
        .getByRole("button", { name: "Включить" })
        .classList.contains("btn--danger-solid"),
    ).toBe(true);
    await m.click(within(dialog).getByRole("button", { name: "Отмена" }));
    expect(m.ui.queryByRole("alertdialog")).toBeNull();
    expect(m.calls.run).toEqual([]);
  });

  test("из меню полный доступ включается для текущего чата", async () => {
    const m = await mount();
    await m.pick("Полный доступ");
    await m.click(m.ui.getByRole("button", { name: "Включить" }));
    await m.pick("Запрашивать разрешение");
    expect(m.calls.run).toEqual(["/access full --confirmed", "/access ask"]);
  });

  test("при полном доступе — розовый контур поля (токен --full-access)", async () => {
    const m = await mount({ state: { access: "full" } });
    const box = m.ui.container.querySelector(".composer__field");
    expect(box?.classList.contains("composer__field--full")).toBe(true);
    const css = readFileSync(
      join(import.meta.dir, "..", "..", "src", "renderer", "src", "styles", "chat.css"),
      "utf8",
    );
    const rule = /\.composer__field--full\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("var(--full-access)");
  });

  test("во время хода: понижение уходит сразу, повышение — подсказка «после ответа»", async () => {
    const m = await mount({ busy: true, state: { access: "edits" } });
    await m.pick("Полный доступ");
    expect(m.ui.queryByRole("alertdialog")).toBeNull();
    await m.pick("Подтверждать за меня");
    expect(m.calls.run).toEqual([]);
    expect(m.ui.getByText(RAISE_LATER)).toBeTruthy();
    expect(RAISE_LATER).toContain("после ответа");
    await m.pick("Запрашивать разрешение");
    expect(m.calls.run).toEqual(["/access ask"]);
  });
});

/** Два диалога: нижний открыт сразу, верхний — по кнопке. */
function Stacked({ log }: { log: string[] }) {
  const [lower, setLower] = useState(true);
  const [upper, setUpper] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setUpper(true)}>
        открыть второй
      </button>
      {lower && (
        <ConfirmDialog
          title="Нижний"
          confirmLabel="Да"
          onConfirm={() => {}}
          onCancel={() => {
            log.push("нижний");
            setLower(false);
          }}
        />
      )}
      {upper && (
        <ConfirmDialog
          title="Верхний"
          confirmLabel="Да"
          onConfirm={() => {}}
          onCancel={() => {
            log.push("верхний");
            setUpper(false);
          }}
        />
      )}
    </>
  );
}

describe("диалоги друг над другом", () => {
  test("Esc закрывает только верхний диалог, следующий Esc — нижний", async () => {
    const log: string[] = [];
    let ui: ReturnType<typeof render> | undefined;
    await act(async () => {
      ui = render(<Stacked log={log} />);
    });
    if (ui === undefined) throw new Error("render не выполнился");
    const view = ui;
    await act(async () => {
      fireEvent.click(view.getByText("открыть второй"));
    });
    expect(view.getAllByRole("alertdialog")).toHaveLength(2);
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(log).toEqual(["верхний"]);
    expect(view.getAllByRole("alertdialog")).toHaveLength(1);
    expect(document.activeElement?.textContent).toBe("Отмена");
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(log).toEqual(["верхний", "нижний"]);
    expect(view.queryByRole("alertdialog")).toBeNull();
  });
});

const ENGLISH_ACCESS = result({
  notices: [{ level: "info", text: "access: auto (this session)" }],
  effects: { access: "auto" },
});

describe("доработки ревью", () => {
  test("набранное /access full --project открывает диалог с областью «этот проект»; отмена — текст сервера", async () => {
    const m = await mount({
      commandResult: (line) =>
        line.includes("--confirmed")
          ? result()
          : result({
              confirm: {
                question: "full?",
                resubmit: "/access full --project --confirmed",
                cancelled: "access unchanged: ask",
              },
            }),
    });
    await m.type("/access full --project");
    await m.key("Enter");
    const dialog = m.ui.getByRole("alertdialog");
    expect(
      (within(dialog).getByRole("radio", { name: "Этот проект" }) as HTMLInputElement).checked,
    ).toBe(true);
    await m.click(within(dialog).getByRole("button", { name: "Отмена" }));
    expect(m.ui.getByText("access unchanged: ask")).toBeTruthy();
    expect(m.calls.run).toEqual(["/access full --project"]);
    await m.type("/access full --always");
    await m.key("Enter");
    await m.click(m.ui.getByRole("button", { name: "Включить" }));
    expect(m.calls.run.at(-1)).toBe("/access full --project --confirmed");
  });

  test("хранилище не готово — текст остаётся в поле, подсказка; следующий Enter после готовности отправляет", async () => {
    const m = await mount({ notLive: true });
    await m.type("привет");
    expect(m.ui.getByRole("button", { name: "Отправить" })).toHaveProperty("disabled", true);
    await m.key("Enter");
    expect(m.calls.send).toEqual([]);
    expect(m.input().value).toBe("привет");
    expect(m.ui.getByText(NOT_READY)).toBeTruthy();
  });

  test("во время хода из Telegram новый текст попадает в ту же очередь", async () => {
    const m = await mount({ status: "running", telegramActive: true });
    expect(m.ui.getByText(/Luna отвечает в Telegram/)).toBeTruthy();
    await m.type("следующий вопрос");
    await m.key("Enter");
    expect(m.calls.send).toEqual([]);
    expect(m.input().value).toBe("");
    expect(m.calls.queue[0]).toMatchObject({
      action: "send",
      body: { content: "следующий вопрос" },
    });
    expect(m.ui.getByRole("button", { name: "В очереди · 1", expanded: false })).toBeTruthy();
  });

  test("во время хода mutate-команды не уходят, read и /access <уровень> — уходят", async () => {
    const m = await mount({ busy: true, state: { access: "auto" } });
    await m.type("/undo");
    await m.key("Enter");
    expect(m.calls.run).toEqual([]);
    expect(m.input().value).toBe("/undo");
    expect(m.ui.getByText(WAIT_ANSWER)).toBeTruthy();
    await m.type("/usage");
    await m.key("Enter");
    await m.type("/access ask");
    await m.key("Enter");
    expect(m.calls.run).toEqual(["/usage", "/access ask"]);
  });

  test("allowedWhileBusy — правило TUI: read, /access с уровнем, команды клиента", () => {
    const cases: [string, boolean][] = [
      ["/usage", true],
      ["/undo", false],
      ["/access ask", true],
      ["/access edits --project", true],
      ["/access", false],
      ["/help", true],
      ["/clear", true],
      ["/unknown", false],
    ];
    for (const [line, allowed] of cases)
      expect([line, allowedWhileBusy(line, COMMANDS)]).toEqual([line, allowed]);
  });

  test("бейдж локализует ответ, а полный доступ не дублирует под полем", async () => {
    const m = await mount({ commandResult: ENGLISH_ACCESS });
    await m.pick("Подтверждать за меня");
    expect(m.ui.queryByText("access: auto (this session)")).toBeNull();
    expect(m.ui.getByText("Доступ: Подтверждать за меня (этот чат)")).toBeTruthy();
    await m.pick("Полный доступ");
    await m.click(m.ui.getByRole("button", { name: "Включить" }));
    expect(m.ui.getByRole("button", { name: /^Доступ:/ }).textContent).toContain("Полный доступ");
    expect(m.ui.queryByRole("button", { name: "Скрыть" })).toBeNull();
  });

  test("ошибка включения полного доступа остаётся под полем", async () => {
    const m = await mount({
      commandResult: result({ notices: [{ level: "error", text: "Ошибка сохранения" }] }),
    });
    await m.pick("Полный доступ");
    await m.click(m.ui.getByRole("button", { name: "Включить" }));
    expect(m.ui.getByText("Ошибка сохранения")).toBeTruthy();
  });
});

describe("плашка модели", () => {
  const MODELS = result({
    text: "model: qwen3-32b (lmstudio)",
    choice: {
      title: "Модель",
      options: [
        ["", "lmstudio"],
        ["lmstudio qwen3-32b", "qwen3-32b  ✓ текущая"],
        ["lmstudio gemma-3-27b", "gemma-3-27b"],
      ],
      resubmit: "/model {value}",
    },
  });

  const openModels = async (m: Awaited<ReturnType<typeof mount>>) => {
    await m.click(m.ui.getByRole("button", { name: "Сменить модель: qwen3-32b" }));
  };

  test("открывает отдельное окно с текущей моделью и поиском; повторный щелчок закрывает", async () => {
    const m = await mount({ commandResult: (line) => (line === "/model" ? MODELS : result()) });
    await openModels(m);
    expect(m.calls.run).toEqual(["/model"]);
    const dialog = m.ui.getByRole("dialog", { name: "Выбор модели" });
    expect(dialog.textContent).toContain("Текущая модель: qwen3-32b");
    expect(within(dialog).getByRole("searchbox", { name: "Поиск модели" })).toBeTruthy();
    expect(m.ui.queryByText(/model: qwen3-32b/)).toBeNull();
    await openModels(m);
    expect(m.ui.queryByRole("dialog", { name: "Выбор модели" })).toBeNull();
  });

  test("поиск фильтрует модели, выбор закрывает окно без уведомления", async () => {
    const m = await mount({ commandResult: (line) => (line === "/model" ? MODELS : result()) });
    await openModels(m);
    const search = m.ui.getByRole("searchbox", { name: "Поиск модели" });
    await act(async () => {
      fireEvent.change(search, { target: { value: "gemma" } });
      fireEvent.keyUp(search, { key: "Unidentified" });
    });
    const dialog = m.ui.getByRole("dialog", { name: "Выбор модели" });
    expect(within(dialog).queryByRole("button", { name: /qwen3-32b/ })).toBeNull();
    await m.click(within(dialog).getByRole("button", { name: "gemma-3-27b" }));
    expect(m.calls.run).toEqual(["/model", "/model lmstudio gemma-3-27b"]);
    expect(m.ui.queryByRole("dialog", { name: "Выбор модели" })).toBeNull();
    expect(m.ui.queryByRole("button", { name: "Скрыть" })).toBeNull();
    expect(m.ui.queryByText(/model:/)).toBeNull();
  });

  test("Esc закрывает выбор модели и возвращает фокус на плашку", async () => {
    const m = await mount({ commandResult: (line) => (line === "/model" ? MODELS : result()) });
    const chip = m.ui.getByRole("button", { name: "Сменить модель: qwen3-32b" });
    await openModels(m);
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(m.ui.queryByRole("dialog", { name: "Выбор модели" })).toBeNull();
    expect(document.activeElement).toBe(chip);
  });

  test("стрелки переходят по моделям; закрытие крестиком возвращает фокус на плашку", async () => {
    const m = await mount({ commandResult: (line) => (line === "/model" ? MODELS : result()) });
    const chip = m.ui.getByRole("button", { name: "Сменить модель: qwen3-32b" });
    await openModels(m);
    const search = m.ui.getByRole("searchbox", { name: "Поиск модели" });
    await act(async () => {
      fireEvent.keyDown(search, { key: "ArrowDown" });
    });
    const current = m.ui.getByRole("button", { name: /qwen3-32b.*текущая/ });
    expect(document.activeElement).toBe(current);
    await act(async () => {
      fireEvent.keyDown(current, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(m.ui.getByRole("button", { name: "gemma-3-27b" }));
    await m.click(m.ui.getByRole("button", { name: "Закрыть выбор модели" }));
    expect(document.activeElement).toBe(chip);
  });

  test("пока Luna работает над задачей, модель не меняется", async () => {
    const m = await mount({ busy: true });
    const chip = m.ui.getByRole("button", { name: "Сменить модель: qwen3-32b" });
    expect((chip as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("вложения в поле ввода", () => {
  test("выбор, вставка и перетаскивание сохраняют порядок, удаление работает с клавиатуры", async () => {
    const f = fake();
    const uploads: string[] = [];
    Object.assign(f.client, {
      listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
      uploadMaterial: async (sessionId: string, file: File) => {
        uploads.push(file.name);
        return {
          id: file.name,
          sessionId,
          kind: "input",
          displayName: file.name,
          mediaType: file.type,
          byteSize: file.size,
          createdAt: 0,
          status: "ready",
        };
      },
      deleteDraftMaterial: async () => {},
    });
    const { ui: view, key } = await mount({
      reuse: f,
      onSend: (_text, options) => ({
        status: "accepted",
        materialIds: options?.materialIds ?? [],
      }),
    });
    const input = view.container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    const document = new File(["данные"], "Отчёт.txt", { type: "text/plain" });
    const table = new File(["1"], "Таблица.csv", { type: "text/csv" });
    const slides = new File(["1"], "Слайды.pptx");
    const png = atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    );
    const screenshot = new File([Uint8Array.from(png, (c) => c.charCodeAt(0))], "Снимок.png", {
      type: "image/png",
    });
    const dropped = new File(["1"], "Заметки.md");
    fireEvent.change(input as HTMLInputElement, { target: { files: [document, table, slides] } });
    const field = view.getByRole("combobox");
    expect(fireEvent.paste(field, { clipboardData: { files: [] } })).toBe(true);
    expect(fireEvent.paste(field, { clipboardData: { files: [screenshot] } })).toBe(false);
    fireEvent.drop(field, { dataTransfer: { files: [dropped] } });
    await settle();
    expect(uploads).toEqual([
      "Отчёт.txt",
      "Таблица.csv",
      "Слайды.pptx",
      "Снимок.png",
      "Заметки.md",
    ]);
    const summary = view.getByRole("button", { name: /^Вложения черновика, 5 файлов/ });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByRole("list", { name: "Вложения черновика" })).toBeNull();
    fireEvent.click(summary);
    await settle();
    const preview = view.container.querySelector(
      '.material-row--draft img[alt="Предпросмотр Снимок.png"]',
    );
    expect(preview?.getAttribute("src")).toMatch(/^blob:/);
    expect(
      view.container.querySelector(
        '.material-row--draft[data-name="Отчёт.txt"] .material__file-icon',
      ),
    ).not.toBeNull();
    const remove = view.getByRole("button", { name: "Удалить Таблица.csv" });
    remove.focus();
    expect(remove.ownerDocument.activeElement).toBe(remove);
    fireEvent.click(remove, { detail: 0 });
    await settle();
    expect(view.queryByText("Таблица.csv")).toBeNull();
    expect(summary.textContent).toContain("4 файла");
    expect((view.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    field.focus();
    await key("Enter");
    expect(f.calls.send[0]?.[0]).toBe("");
    expect(f.calls.send[0]?.[1]?.materialIds).toEqual([
      "Отчёт.txt",
      "Слайды.pptx",
      "Снимок.png",
      "Заметки.md",
    ]);
    expect(view.queryByRole("list", { name: "Вложения черновика" })).toBeNull();
  });
});

function readyFile(sessionId: string, file: File): Material {
  return {
    id: crypto.randomUUID(),
    sessionId,
    kind: "input",
    displayName: file.name,
    mediaType: file.type || "text/plain",
    byteSize: file.size,
    createdAt: 0,
    status: "ready",
  };
}

function selectFiles(view: ReturnType<typeof render>, ...files: File[]) {
  const picker = view.container.querySelector('input[type="file"]');
  if (!picker) throw new Error("Нет поля выбора файлов");
  fireEvent.change(picker, { target: { files } });
}

test("D6: поле ввода принимает LOG, TSV и исходный HTML, но не скрипты и SVG", async () => {
  const f = fake();
  const uploaded: string[] = [];
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async (id: string, file: File) => {
      uploaded.push(file.name);
      return readyFile(id, file);
    },
  });
  const { ui } = await mount({ reuse: f });
  const accept = ui.container
    .querySelector('input[type="file"]')
    ?.getAttribute("accept")
    ?.split(",");
  const names = ["trace.LOG", "lines.TSV", "index.html", "report.htm"];
  for (const ext of [".log", ".tsv", ".html", ".htm"]) expect(accept).toContain(ext);
  selectFiles(ui, ...[...names, "app.js", "icon.svg"].map((name) => new File(["x"], name)));
  await settle();
  expect(uploaded).toEqual(names);
});

test("D2: большая группа видна одной строкой, лимит проверяется до отправки", async () => {
  const f = fake();
  const files = Array.from({ length: 11 }, (_, i) => new File(["x"], `лист-${i}.txt`));
  const loading = Promise.withResolvers<void>();
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async (id: string, file: File) => {
      await loading.promise;
      return readyFile(id, file);
    },
    cancelMaterialUpload: async () => {},
    deleteDraftMaterial: async () => {},
  });
  const form = await mount({ reuse: f });
  selectFiles(form.ui, ...files);
  await settle();
  const toggle = form.ui.getByRole("button", { name: "Вложения черновика, 11 файлов, 11 Б" });
  expect(form.ui.getByText(/Загрузка · готово 0 из 11/)).toBeTruthy();
  loading.resolve();
  await settle();
  expect(form.ui.getByRole("alert").textContent).toContain("до 10 файлов");
  expect(form.ui.getByRole("button", { name: "Отправить" })).toHaveProperty("disabled", true);
  await form.key("Enter");
  expect(f.calls.send).toHaveLength(0);
  await form.click(toggle);
  await form.click(form.ui.getByRole("button", { name: "Удалить лист-0.txt" }));
  await settle();
  expect(toggle.textContent).toContain("10 файлов");
  expect(form.ui.getByRole("button", { name: "Отправить" })).toHaveProperty("disabled", false);
});

test("во время прерывания виден статус даже со свёрнутой очередью", async () => {
  const f = fake();
  Object.assign(f.client, {
    messageQueue: async () => ({
      sessionId: SID,
      mode: "queue",
      paused: false,
      items: [{ id: 1, content: "только за март", attachments: 0, now: true, source: "telegram" }],
    }),
  });
  const form = await mount({ reuse: f, status: "running" });
  expect(form.ui.getByRole("button", { name: "В очереди · 1", expanded: false })).toBeTruthy();
  expect(form.ui.getByText("Останавливаю текущий ответ…")).toBeTruthy();
});

test("завершение загрузки файла не подменяет нажатый Стоп отправкой", async () => {
  const f = fake();
  const file = new File(["строка"], "заметка.txt", { type: "text/plain" });
  const upload = Promise.withResolvers<Material>();
  f.client.uploadMaterial = () => upload.promise;
  const m = await mount({ reuse: f, busy: true });
  selectFiles(m.ui, file);
  await settle();
  const stop = m.ui.getByRole("button", { name: "Стоп" });
  stop.focus();
  fireEvent.keyDown(stop, { key: " " });
  await act(async () => upload.resolve(readyFile(SID, file)));
  expect(m.ui.getByRole("button", { name: "В очередь" })).toBeTruthy();
  expect(stop.isConnected).toBe(false);
  fireEvent.keyUp(stop, { key: " " });
  fireEvent.click(stop);
  expect(m.calls.queue).toEqual([]);
});

test("при занятой задаче в очередь уходит идентификатор вложения и исходный профиль", async () => {
  const f = fake();
  const file = new File(["строка"], "Смета.txt", { type: "text/plain" });
  const material = readyFile(SID, file);
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async () => material,
  });
  const form = await mount({ reuse: f, status: "running" });
  selectFiles(form.ui, file);
  await settle();
  await form.key("Enter");
  expect(f.calls.send).toEqual([]);
  const action = f.calls.queue[0];
  if (action?.action !== "send") throw new Error("нет запроса очереди");
  expect(action.body).toEqual({
    content: "",
    workdir: WORKDIR,
    material_ids: [material.id],
    client_message_id: action.requestId,
    expected_profile: null,
  });
  expect(form.ui.queryByText(file.name)).toBeNull();
});

test("редактирование, приоритет, удаление, пауза и очистка управляют очередью при idle", async () => {
  const f = fake();
  let queue: MessageQueue = {
    sessionId: SID,
    mode: "queue",
    paused: false,
    items: [1, 2].map((id) => ({
      id,
      content: `Элемент ${id}`,
      attachments: 1,
      now: false,
      source: "telegram",
    })),
  };
  Object.assign(f.client, {
    messageQueue: async () => queue,
    queueAction: async (_: string, a: QueueAction) => {
      f.calls.queue.push(a);
      if (a.action === "edit")
        queue = {
          ...queue,
          items: queue.items.map((i) => (i.id === a.id ? { ...i, content: a.content } : i)),
        };
      if (a.action === "pause" || a.action === "resume")
        queue = { ...queue, paused: a.action === "pause" };
      if (a.action === "clear") queue = { ...queue, items: [] };
      if (a.action === "remove")
        queue = { ...queue, items: queue.items.filter((i) => i.id !== a.id) };
      return queue;
    },
  });
  const m = await mount({ reuse: f });
  const click = (name: string) => m.click(m.ui.getAllByRole("button", { name })[0] as HTMLElement);
  await click("В очереди · 2");
  await click("Пауза");
  expect(m.ui.getByRole("button", { name: "На паузе · 2", expanded: true })).toBeTruthy();
  await click("На паузе · 2");
  expect(m.ui.getByRole("button", { name: "На паузе · 2", expanded: false })).toBeTruthy();
  expect(m.ui.queryByRole("button", { name: "Возобновить" })).toBeNull();
  expect(m.ui.queryByRole("button", { name: "Очистить" })).toBeNull();
  await click("На паузе · 2");
  await m.click(m.ui.getAllByRole("button", { name: "Изменить" })[1] as HTMLElement);
  fireEvent.keyDown(m.ui.getByRole("textbox", { name: "Текст сообщения в очереди" }), {
    key: "Escape",
  });
  expect(document.activeElement === m.ui.getAllByRole("button", { name: "Изменить" })[1]).toBe(
    true,
  );
  await click("Очистить");
  queue = { ...queue, items: queue.items.map((item) => ({ ...item, content: "Другой текст" })) };
  act(() => settingsChanged());
  await settle();
  expect(m.ui.queryByRole("button", { name: "Да, очистить" })).toBeNull();
  await click("Изменить");
  const edit = m.ui.getByRole("textbox", { name: "Текст сообщения в очереди" });
  edit.focus();
  fireEvent.change(edit, { target: { value: "  правка " } });
  fireEvent.keyUp(edit, { key: "Unidentified" });
  await click("Сохранить");
  expect(m.ui.queryByRole("textbox")).toBeNull();
  expect(document.activeElement === m.ui.getAllByRole("button", { name: "Изменить" })[0]).toBe(
    true,
  );
  await click("Возобновить");
  expect(m.ui.getByRole("button", { name: "В очереди · 2", expanded: true })).toBeTruthy();
  await click("Отправить сейчас");
  await click("Удалить");
  await click("Да, удалить");
  const badge = m.ui.getByRole("button", { name: "В очереди · 1", expanded: true });
  expect(document.activeElement === badge).toBe(true);
  await click("Очистить");
  await click("Отмена");
  expect(document.activeElement === m.ui.getByRole("button", { name: "Очистить" })).toBe(true);
  await click("Очистить");
  await click("Да, очистить");
  expect(m.calls.queue).toEqual([
    { action: "pause" },
    { action: "edit", id: 1, content: "  правка " },
    { action: "resume" },
    { action: "now", id: 1 },
    { action: "remove", id: 1 },
    { action: "clear" },
  ]);
  expect(m.ui.queryByRole("region", { name: "Очередь сообщений" })).toBeNull();
  expect(m.ui.container.querySelector(".mq, .mq-count")).toBeNull();
});

test("D2: текст и вложения скрываются сразу при отправке, не дожидаясь ответа", async () => {
  const f = fake();
  const file = new File(["изображение"], "Снимок.png", { type: "image/png" });
  const material = readyFile(SID, file);
  const pending = Promise.withResolvers<SubmissionResult | undefined>();
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async () => material,
  });
  const form = await mount({ reuse: f, onSend: () => pending.promise });
  selectFiles(form.ui, file);
  await settle();
  expect(form.ui.getByRole("button", { name: /^Вложения черновика, Снимок.png/ })).toBeTruthy();
  await form.type("Что на снимке?");
  await form.key("Enter");

  expect(f.calls.send).toHaveLength(1);
  expect(form.input().value).toBe("");
  expect(form.ui.queryByRole("button", { name: /^Вложения черновика/ })).toBeNull();

  pending.resolve({ status: "accepted", materialIds: [material.id] });
  await settle();
  expect(form.input().value).toBe("");
  expect(form.ui.queryByText(file.name)).toBeNull();
});

test("D2: отмена отдельной загрузки и повтор с тем же ключом после обрыва", async () => {
  const f = fake();
  const ids: string[] = [];
  const deleted: string[] = [];
  let cancelledId: string | undefined;
  const removed = readyFile(SID, new File(["a"], "Отмена.txt"));
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async (id: string, file: File, requestId: string, signal: AbortSignal) => {
      if (file.name === removed.displayName) {
        cancelledId = requestId;
        return new Promise<Material>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      ids.push(requestId);
      if (ids.length === 1) throw new Error("broken transport");
      return readyFile(id, file);
    },
    cancelMaterialUpload: async (_id: string, requestId: string) => deleted.push(requestId),
  });
  const { ui } = await mount({ reuse: f });
  selectFiles(ui, new File(["a"], removed.displayName), new File(["b"], "Повтор.txt"));
  await settle();
  fireEvent.click(ui.getByRole("button", { name: /^Вложения черновика/ }));
  await act(async () => {
    fireEvent.click(ui.getByRole("button", { name: "Удалить Отмена.txt" }));
  });
  await settle();
  expect(deleted).toHaveLength(1);
  expect(deleted[0]).toBe(cancelledId);
  expect(ui.queryByText(removed.displayName)).toBeNull();
  expect(ui.getByRole("alert").textContent).toContain("Не удалось загрузить файл");
  fireEvent.click(ui.getByRole("button", { name: "Повторить загрузку Повтор.txt" }));
  await settle();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(ui.getByRole("button", { name: "Отправить" })).toHaveProperty("disabled", false);
});

test("D2: удаление после потери ответа отменяет сохранённый черновик по ключу", async () => {
  const f = fake();
  const file = new File(["a"], "Без ответа.txt");
  const records = new Map<string, Material>();
  const cancelled: string[] = [];
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [...records.values()], inputs: [], results: [] }),
    uploadMaterial: async (sessionId: string, file: File, requestId: string) => {
      records.set(requestId, readyFile(sessionId, file));
      throw new Error("lost upload response");
    },
    cancelMaterialUpload: async (sessionId: string, requestId: string) => {
      expect(sessionId).toBe(SID);
      cancelled.push(requestId);
      records.delete(requestId);
    },
  });
  const form = await mount({ reuse: f });
  selectFiles(form.ui, file);
  await settle();
  expect(form.ui.getByRole("alert").textContent).toContain("Не удалось загрузить файл");
  await form.click(form.ui.getByRole("button", { name: /^Вложения черновика/ }));
  const [requestId] = records.keys();
  expect(requestId).toBeDefined();
  await form.click(form.ui.getByRole("button", { name: `Удалить ${file.name}` }));
  await settle();
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]).toBe(requestId);
  expect(form.ui.queryByText(file.name)).toBeNull();
  form.ui.unmount();

  const remounted = await mount({ reuse: f });
  expect(remounted.ui.queryByText(file.name)).toBeNull();
});

test("D2: завершившаяся после переключения загрузка восстанавливается только в исходной задаче", async () => {
  const f = fake();
  const uploads = Promise.withResolvers<void>();
  const records: Material[] = [];
  Object.assign(f.client, {
    listMaterials: async (sessionId: string) => ({
      draft: records.filter((row) => row.sessionId === sessionId),
      inputs: [],
      results: [],
    }),
    uploadMaterial: async (sessionId: string, file: File) => {
      await uploads.promise;
      const material = readyFile(sessionId, file);
      records.push(material);
      return material;
    },
  });
  const session: SessionApi = {
    live: true,
    view: VIEW,
    send: async () => {},
    cancel: async () => {},
    decide: async () => {},
  };
  const composer = (sessionId: string) => (
    <Composer
      client={f.client}
      session={session}
      sessionId={sessionId}
      workdir={WORKDIR}
      status={null}
      readOnly={false}
      listFiles={f.listFiles}
    />
  );
  const view = render(composer("a"));
  selectFiles(view, new File(["строка"], "Только A.txt"));
  view.rerender(composer("b"));
  uploads.resolve();
  await settle();
  expect(view.queryByText("Только A.txt")).toBeNull();
  view.rerender(composer("a"));
  await settle();
  expect(view.getByText("Только A.txt")).toBeTruthy();
});

test("D2: отказ сохраняет подпись, неизвестный исход сверяется по ключу", async () => {
  const f = fake();
  const file = new File(["таблица"], "Данные.csv");
  const material = readyFile(SID, file);
  const checked: string[] = [];
  let attempts = 0;
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async () => material,
    getSubmission: async (_id: string, key: string) => {
      checked.push(key);
      return { status: "accepted" };
    },
  });
  const form = await mount({
    reuse: f,
    onSend: () => ({ status: ++attempts === 1 ? "rejected" : "unknown" }),
  });
  selectFiles(form.ui, file);
  await settle();
  await form.type("Посчитай");
  await form.key("Enter", { shiftKey: true });
  expect(f.calls.send).toHaveLength(0);
  await form.key("Enter");
  expect(form.input().value).toBe("Посчитай");
  expect(form.ui.getByText(file.name)).toBeTruthy();
  await form.key("Enter");
  expect(checked).toEqual([]);
  const options = f.calls.send[1]?.[1];
  expect(options?.materialIds).toEqual([material.id]);
  expect(options?.materials).toEqual([material]);
  await form.click(form.ui.getByRole("button", { name: "Проверить отправку" }));
  expect(checked).toHaveLength(1);
  expect(checked[0]).toBe(options?.clientMessageId);
  expect(f.calls.send).toHaveLength(2);
  expect(form.input().value).toBe("");
  expect(form.ui.queryByText(file.name)).toBeNull();
});

test("Попросить Luna дополняет только свой черновик без отправки", async () => {
  const { requestExtensionDraft } = await import("../../src/renderer/src/state/extension-draft.ts");
  const { input, type, calls } = await mount();
  await type("Мой текст");
  expect(requestExtensionDraft("another")).toBe(false);
  await act(async () => {
    expect(requestExtensionDraft(SID)).toBe(true);
  });
  expect(input().value).toBe("Мой текст\n\nПомоги подключить скил или MCP: ");
  expect(calls.send).toHaveLength(0);
});

test("D4: комментарий отдельно от черновика, отказ сохраняет ключ до подтверждения", async () => {
  const { sendReviewComment } = await import("../../src/renderer/src/state/review-comment.ts");
  let attempt = 0;
  const { type, input, calls } = await mount({
    onSend: (_text, options) => {
      if (++attempt === 1) return { status: "rejected" };
      options?.onAccepted?.();
      return undefined;
    },
  });
  await type("Не отправлять черновик");
  expect(await sendReviewComment("other", "review")).toBe(false);
  expect(await sendReviewComment(SID, "review")).toBe(false);
  expect(await sendReviewComment(SID, "review")).toBe(true);
  expect(calls.send.map(([text]) => text)).toEqual(["review", "review"]);
  expect(calls.send[0]?.[1]?.clientMessageId).toBeTruthy();
  expect(calls.send[0]?.[1]?.clientMessageId).toEqual(calls.send[1]?.[1]?.clientMessageId);
  expect(input().value).toBe("Не отправлять черновик");
});

function openAsk(taskId: string) {
  const actions: string[] = [];
  const ui = render(
    <AskLuna
      taskId={taskId}
      onCancel={() => actions.push("cancel")}
      onClose={() => actions.push("close")}
    />,
  );
  const button = (name: string) => ui.getByRole("button", { name });
  const edit = (name: string, value: string) => {
    const field = ui.getByRole("textbox", { name });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value } });
    fireEvent.keyUp(field, { key: "Unidentified" });
  };
  return { actions, ui, button, edit };
}

test("Попросить Luna: редактирование, возврат и перенос без отправки", async () => {
  const { input, type, calls } = await mount();
  await type("Первая строка");
  const { actions, ui, button, edit } = openAsk(SID);
  expect(button("Подготовить запрос").hasAttribute("disabled")).toBe(true);
  edit("Что вы хотите делать?", "Читать задачи");
  fireEvent.click(button("Подготовить запрос"));
  const preview = () => ui.getByRole("textbox", { name: "Запрос для Luna" }) as HTMLTextAreaElement;
  expect(preview().value).toContain("Читать задачи");
  edit("Запрос для Luna", "  ");
  expect(button("Добавить в чат").hasAttribute("disabled")).toBe(true);
  edit("Запрос для Luna", "Покажи настройки");
  fireEvent.click(button("Назад"));
  fireEvent.click(button("Подготовить запрос"));
  expect(preview().value).toBe("Покажи настройки");
  expect(input().value).toBe("Первая строка");
  fireEvent.click(button("Добавить в чат"));
  expect(actions).toEqual(["close"]);
  expect(input().value).toBe("Первая строка\n\nПокажи настройки");
  expect(calls.send).toHaveLength(0);
});

test("Попросить Luna: другой чат не принимает текст, можно отменить", async () => {
  const { input, calls } = await mount();
  const { actions, ui, button, edit } = openAsk("other");
  edit("Что вы хотите делать?", "Помоги");
  fireEvent.click(button("Подготовить запрос"));
  fireEvent.click(button("Добавить в чат"));
  expect(ui.getByRole("alert").textContent).toContain("недоступно");
  expect(actions).toEqual([]);
  expect(input().value).toBe("");
  expect(calls.send).toHaveLength(0);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(actions).toEqual(["cancel"]);
});

test("Новый чат сохраняет быстрый ввод и включает отправку после загрузки профиля", async () => {
  const f = fake();
  const state = Promise.withResolvers<Record<string, unknown>>();
  Object.assign(f.client, { state: () => state.promise });
  const form = await mount({ reuse: f, textDraft: { text: "" } });
  await form.type("Первый вопрос");
  const send = form.ui.getByRole("button", { name: "Отправить" });
  expect(send).toHaveProperty("disabled", true);
  state.resolve({ model: "local", provider: "fake", access: "ask" });
  await settle();
  expect(send).toHaveProperty("disabled", false);
  expect(form.input().value).toBe("Первый вопрос");
  await form.key("Enter");
  expect(f.calls.send).toHaveLength(1);
});

test("Возврат в чат с вложением до конца отправки не блокирует следующий ввод", async () => {
  const f = fake();
  const file = new File(["данные"], "Отчёт.csv");
  const material = readyFile(SID, file);
  const pending = Promise.withResolvers<SubmissionResult>();
  Object.assign(f.client, {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
    uploadMaterial: async () => material,
  });
  const textDraft = { text: "" };
  const form = await mount({ reuse: f, textDraft, onSend: () => pending.promise });
  selectFiles(form.ui, file);
  await settle();
  await form.type("Первый отчёт");
  await form.key("Enter");
  expect(f.calls.send).toHaveLength(1);
  form.ui.unmount();
  const reopened = await mount({ reuse: f, textDraft });
  expect(reopened.input().readOnly).toBe(true);
  pending.resolve({ status: "accepted", materialIds: [material.id] });
  await settle();
  expect(reopened.input().readOnly).toBe(false);
  expect(reopened.input().value).toBe("");
  expect(reopened.ui.queryByText("Проверить отправку")).toBeNull();
  await reopened.type("Продолжить работу");
  await reopened.key("Enter");
  expect(f.calls.send.map(([line]) => line)).toEqual(["Первый отчёт", "Продолжить работу"]);
});
