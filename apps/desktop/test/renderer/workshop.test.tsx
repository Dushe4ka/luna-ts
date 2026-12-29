/** @jsxImportSource react */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  type LunaClient,
  type ProjectRow,
  ServerError,
  type SessionStatusRow,
  type StreamEvent,
} from "@luna/client";
import type { Scheduler } from "@luna/react";
import { act, fireEvent, render, within } from "@testing-library/react";
import { App } from "../../src/renderer/src/App.tsx";
import { Composer } from "../../src/renderer/src/components/Composer.tsx";
import { ConfirmDialog } from "../../src/renderer/src/components/ConfirmDialog.tsx";
import { interruptedText } from "../../src/renderer/src/components/TaskList.tsx";
import { usageText } from "../../src/renderer/src/lib/usage.ts";
import { rememberTitle, resetPendingTitles } from "../../src/renderer/src/state/pending-titles.ts";
import { formatWhen, initials } from "../../src/renderer/src/state/projects.ts";
import { Workshop } from "../../src/renderer/src/views/Workshop.tsx";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { SERVER_INTERRUPTED } from "../../src/shared/server-errors.ts";
import { withDom } from "./setup.ts";

withDom();

const SHOP = "/home/u/shop-api";
const BLOG = "/home/u/blog";
const GONE = "/home/u/старое";
const PERSONAL = "/home/u/Documents/Luna";

/** Уведомления хранилища сразу, без таймера «кадра». */
const syncScheduler: Scheduler = {
  schedule(fn) {
    fn();
    return () => {};
  },
};

const ZERO = { running: 0, queued: 0, waiting: 0, done: 0, error: 0 };

function project(workdir: string, name: string, extra: Partial<ProjectRow> = {}): ProjectRow {
  return { workdir, name, kind: "project", exists: true, counts: { ...ZERO }, ...extra };
}

function task(
  id: string,
  workdir: string,
  status: SessionStatusRow["status"],
  extra: Partial<SessionStatusRow> = {},
): SessionStatusRow {
  return { id, workdir, title: `Задача ${id}`, status, updated: 1_765_000_000, ...extra };
}

/** Поток событий `/stream`, который наполняет тест. */
function channel() {
  const queue: StreamEvent[] = [];
  let wake: (() => void) | null = null;
  return {
    push(event: StreamEvent) {
      queue.push(event);
      wake?.();
      wake = null;
    },
    async *iterate(signal?: AbortSignal): AsyncGenerator<StreamEvent> {
      while (!signal?.aborted) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
}

function fakeClient(initial: ProjectRow[], streamFails = false) {
  let projects = initial;
  const stream = channel();
  const calls = {
    markSeen: [] as string[],
    isolated: [] as string[],
    createSession: [] as string[],
    personal: 0,
    addProject: [] as string[],
    state: [] as string[],
  };
  const client = {
    listProjects: async () => projects,
    stream: (signal?: AbortSignal) => {
      if (streamFails) throw new ServerError("HTTP 500: boom");
      return stream.iterate(signal);
    },
    addProject: async (workdir: string) => {
      calls.addProject.push(workdir);
      if (workdir.endsWith("/bad")) throw new Error("HTTP 400: not_a_directory");
      const row = project(workdir, workdir.split("/").at(-1) ?? workdir);
      projects = [...projects, row];
      stream.push({ event: "projects_changed" });
      return row;
    },
    createIsolatedSession: async (projectRoot: string) => {
      calls.isolated.push(projectRoot);
      return { id: "tree", projectRoot, workdir: "/tree" };
    },
    createSession: async (workdir: string) => {
      calls.createSession.push(workdir);
      return "new-1";
    },
    createPersonalSession: async () => {
      calls.personal += 1;
      return { id: "p-1", workdir: PERSONAL };
    },
    markSeen: async (id: string) => {
      calls.markSeen.push(id);
    },
    state: async (id: string) => {
      calls.state.push(id);
      return {
        provider: "openai",
        model: "gpt-test",
        access: "full",
        usage_summary: "12k in · 3k out · $0.04",
      };
    },
  } as unknown as LunaClient;
  /** Новый список проектов и `projects_changed`, как после правки на сервере. */
  const setProjects = (next: ProjectRow[]) => {
    projects = next;
    stream.push({ event: "projects_changed" });
  };
  return { client, calls, stream, setProjects };
}

function fakeBridge(picked: string | null = null) {
  const calls = { pick: 0, opened: [] as (string | null)[] };
  const listeners = new Set<(task: { id: string; workdir: string }) => void>();
  const bridge = {
    setOpenTask: (id: string | null) => {
      calls.opened.push(id);
    },
    onOpenTask: (cb: (task: { id: string; workdir: string }) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    pickFolder: async () => {
      calls.pick += 1;
      return picked;
    },
    pathForFile: (file: File) => (file.name === "virtual" ? "" : `/home/u/${file.name}`),
    openPath: async () => {},
  } as unknown as LunaBridge;
  /** Уведомление из трея/системы: открыть задачу. */
  const openFromOutside = (task: { id: string; workdir: string }) => {
    for (const cb of listeners) cb(task);
  };
  return { bridge, calls, openFromOutside };
}

/** Ширина окна для `matchMedia`: запросы `(max-width: Npx)`. */
function setWidth(width: number) {
  window.matchMedia = ((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    return {
      media: query,
      matches: max ? width <= Number(max[1]) : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }) as unknown as typeof window.matchMedia;
}

/** Дать промисам и потоку дойти до конца внутри act. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount(
  projects: ProjectRow[],
  sessions: SessionStatusRow[],
  picked?: string,
  streamFails = false,
) {
  const fake = fakeClient(projects, streamFails);
  const { bridge, calls: bridgeCalls, openFromOutside } = fakeBridge(picked ?? null);
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<Workshop client={fake.client} bridge={bridge} scheduler={syncScheduler} />);
  });
  fake.stream.push({ event: "snapshot", sessions });
  await settle();
  if (view === undefined) throw new Error("render не выполнился");
  return { view, ...fake, bridgeCalls, openFromOutside };
}

beforeEach(() => setWidth(1280));

async function mountComposer(withPrevious = true) {
  const fake = fakeClient([project(SHOP, "shop"), project(BLOG, "blog")]);
  const { bridge } = fakeBridge();
  const sent: [string, string][] = [];
  const commands: string[] = [];
  const gate = Promise.withResolvers<string>();
  Object.assign(fake.client, {
    createSession: () => gate.promise,
    commands: async () => [],
    runCommand: async (id: string) => {
      commands.push(id);
      throw new Error("unexpected command");
    },
  });
  const view = render(
    <Workshop
      bridge={bridge}
      client={fake.client}
      scheduler={syncScheduler}
      renderTask={(slot) => (
        <Composer
          key={slot.sessionId}
          {...slot}
          listFiles={async () => []}
          session={{
            live: true,
            view: {
              items: [],
              busy: false,
              thought: "",
              approvals: [],
              usage: null,
              cost: null,
              todos: [],
              error: null,
            },
            send: async (text) => {
              sent.push([slot.sessionId, text]);
            },
            decide: async () => {},
            cancel: async () => {},
          }}
        />
      )}
    />,
  );
  await act(async () => {
    fake.stream.push({
      event: "snapshot",
      sessions: [task("old", SHOP, "idle"), task("other", BLOG, "idle")],
    });
  });
  const box = () =>
    view.getByRole("combobox", { name: "Сообщение для Luna" }) as HTMLTextAreaElement;
  const type = (value: string) => {
    box().focus();
    fireEvent.change(box(), { target: { value } });
    fireEvent.keyUp(box(), { key: "Unidentified" });
  };
  const create = () => fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
  const enter = () => fireEvent.keyDown(box(), { key: "Enter" });
  const open = (id: string) =>
    act(async () => {
      fireEvent.click(view.getByText(`Задача ${id}`));
    });
  if (withPrevious) {
    await open("old");
    type("Старый черновик");
  }
  create();
  return { ...fake, view, gate, sent, commands, box, type, create, enter, open };
}

test("session_status после /access или смены с телефона обновляет открытый чат даже при idle", async () => {
  const { view, client, stream, gate, open, box, commands } = await mountComposer();
  await act(async () => gate.resolve("new"));
  let access = "ask";
  let requests = 0;
  Object.assign(client, {
    state: async () => {
      requests++;
      return { access, model: "local" };
    },
  });
  const status = (id: string, level: string) =>
    stream.push({ event: "session_status", session: task(id, SHOP, "idle", { access: level }) });
  status("old", access);
  await settle();
  await open("old");
  await settle();
  const badge = () => view.getByRole("button", { name: /^Доступ:/ });
  const panel = view.getByRole("complementary", { name: "О задаче" });
  expect(badge().textContent).toContain("Запрашивать разрешение");
  fireEvent.click(badge());
  const menu = within(view.getByRole("menu", { name: "Как подтверждать действия Luna?" }));
  const checked = () => menu.getByRole("menuitemradio", { checked: true }).textContent;
  expect(checked()).toContain("Запрашивать разрешение");
  const before = requests;
  status("another", "full");
  status("old", access);
  await settle();
  expect(requests).toBe(before);
  expect(checked()).toContain("Запрашивать разрешение");
  access = "full";
  status("old", access);
  await settle();
  expect(badge().textContent).toContain("Полный доступ");
  expect(checked()).toContain("Полный доступ");
  expect(panel.textContent).toContain("Полный доступ");
  expect(view.container.querySelector(".composer__field--full")).toBeTruthy();
  const after = requests;
  status("old", access);
  await settle();
  expect(requests).toBe(after);
  access = "auto";
  status("old", access);
  await settle();
  expect(badge().textContent).toContain("Подтверждать за меня");
  expect(checked()).toContain("Подтверждать за меня");
  expect(panel.textContent).toContain("Подтверждать за меня");
  expect(view.container.querySelector(".composer__field--full")).toBeNull();
  access = "ask";
  stream.push({ event: "settings_changed" });
  await settle();
  expect(checked()).toContain("Запрашивать разрешение");
  expect(box().value).toBe("Старый черновик");
  expect(commands).toEqual([]);
});

test("очередь меняется только по ревизии открытого чата даже при неизменном idle", async () => {
  const { client, stream, gate, view, open, box } = await mountComposer();
  await act(async () => gate.resolve("new"));
  let reads = 0;
  Object.assign(client, {
    messageQueue: async (sessionId: string) => ({
      sessionId,
      mode: "queue",
      paused: false,
      items: [
        { id: 1, source: "telegram", content: `сообщение ${++reads}`, attachments: 2, now: false },
      ],
    }),
    queueAction: async () => {
      throw new Error("unexpected");
    },
  });
  await open("old");
  await settle();
  const status = (id: string, queueRevision: number) =>
    stream.push({ event: "session_status", session: task(id, SHOP, "idle", { queueRevision }) });
  fireEvent.click(view.getByRole("button", { name: "В очереди · 1", expanded: false }));
  expect(view.getByText("сообщение 1")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Изменить" }));
  const edit = view.getByRole("textbox", {
    name: "Текст сообщения в очереди",
  }) as HTMLTextAreaElement;
  edit.focus();
  fireEvent.change(edit, { target: { value: "локально" } });
  fireEvent.keyUp(edit, { key: "Unidentified" });
  fireEvent.click(view.getByRole("button", { name: "В очереди · 1", expanded: true }));
  status("old", 1);
  await settle();
  fireEvent.click(view.getByRole("button", { name: "В очереди · 1", expanded: false }));
  expect(view.getByRole("textbox", { name: "Текст сообщения в очереди" })).toBe(edit);
  expect(edit.value).toBe("локально");
  expect(view.getByText(/Сообщение в очереди изменилось/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Сохранить" })).toBeNull();
  expect(view.getByText("сообщение 2")).toBeTruthy();
  status("old", 1);
  status("another", 2);
  await settle();
  expect(reads).toBe(2);
  status("old", 2);
  await settle();
  expect(view.getByText("сообщение 3")).toBeTruthy();
  expect(box().value).toBe("Старый черновик");
});

describe("Набор во время создания задачи", () => {
  test("без открытого чата можно сразу набирать текст до получения первого id", async () => {
    const { gate, sent, box, type, enter } = await mountComposer(false);
    expect(document.activeElement === box()).toBe(true);
    type("Первый запрос");
    enter();
    expect(sent).toEqual([]);
    box().setSelectionRange(3, 5);
    await act(async () => gate.resolve("first"));
    expect(box().value).toBe("Первый запрос");
    expect(document.activeElement === box()).toBe(true);
    expect([box().selectionStart, box().selectionEnd]).toEqual([3, 5]);
    enter();
    await settle();
    expect(sent).toEqual([["first", "Первый запрос"]]);
  });

  test("до ответа нельзя отправить текст или команду, после — отправка только в новую задачу", async () => {
    const { view, gate, sent, commands, box, type, enter, open } = await mountComposer();
    expect(box().value).toBe("");
    expect(document.activeElement === box()).toBe(true);
    expect(
      (view.getByRole("button", { name: "Добавить файлы" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    type("/usage");
    enter();
    type("Отчёт");
    const send = () => view.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    fireEvent.click(send());
    enter();
    expect(commands).toEqual([]);
    expect(sent).toEqual([]);
    box().setSelectionRange(2, 4);
    await act(async () => gate.resolve("new"));
    expect([box().selectionStart, box().selectionEnd]).toEqual([2, 4]);
    expect(box().value).toBe("Отчёт");
    expect(document.activeElement === box()).toBe(true);
    expect(send().disabled).toBe(false);
    enter();
    expect(sent).toEqual([["new", "Отчёт"]]);
    await open("old");
    expect(box().value).toBe("Старый черновик");
  });

  test("ошибка возвращает прежний черновик, повтор создания восстанавливает новый", async () => {
    const { client, view, gate, box, type, create, sent } = await mountComposer();
    type("Повторить");
    await act(async () => gate.reject(new Error("failed")));
    expect(view.getByRole("alert")).toBeTruthy();
    expect(box().value).toBe("Старый черновик");
    client.createSession = async () => "retry";
    await act(async () => {
      create();
    });
    expect(box().value).toBe("Повторить");
    expect(sent).toEqual([]);
  });

  test("после смены проекта поздний ответ не меняет чат и черновик", async () => {
    const { view, gate, box, type, open, stream } = await mountComposer();
    type("Для shop");
    fireEvent.click(view.getByRole("button", { name: /^blog/ }));
    await open("other");
    type("Для blog");
    await act(async () => {
      stream.push({ event: "session_status", session: task("new", SHOP, "idle") });
      gate.resolve("new");
    });
    expect(view.container.querySelector("main")?.dataset.session).toBe("other");
    expect(box().value).toBe("Для blog");
    fireEvent.click(view.getByRole("button", { name: /^shop/ }));
    await open("new");
    expect(box().value).toBe("Для shop");
  });

  test("поздняя ошибка из другого проекта не снимает блокировку новой отправки", async () => {
    const { client, view, gate, box, type, create, open, enter, sent } = await mountComposer();
    const next = Promise.withResolvers<string>();
    client.createSession = () => next.promise;
    fireEvent.click(view.getByRole("button", { name: /^blog/ }));
    await open("other");
    create();
    type("Другой проект");
    await act(async () => gate.reject(new Error("failed")));
    expect(view.queryByRole("alert")).toBeNull();
    expect(box().value).toBe("Другой проект");
    enter();
    expect(sent).toEqual([]);
    await act(async () => next.resolve("new-blog"));
    enter();
    expect(sent).toEqual([["new-blog", "Другой проект"]]);
  });
});

describe("вспомогательное", () => {
  test("две буквы имени", () => {
    expect(initials("shop-api")).toBe("SA");
    expect(initials("blog")).toBe("BL");
    expect(initials("Мои проекты")).toBe("МП");
    expect(initials("x")).toBe("X");
  });

  test("время: сегодня — часы, вчера, раньше — дата", () => {
    const now = new Date(2026, 11, 8, 15, 0).getTime();
    expect(formatWhen(new Date(2026, 11, 8, 9, 5).getTime() / 1000, now)).toBe("09:05");
    expect(formatWhen(new Date(2026, 11, 7, 23, 0).getTime() / 1000, now)).toBe("вчера");
    expect(formatWhen(new Date(2026, 11, 2, 10, 0).getTime() / 1000, now)).toMatch(/^2 дек/);
  });
});

describe("настройки из «Мастерской»", () => {
  test("шестерёнка в полосе открывает настройки; поверх — слой, «Мастерская» остаётся", async () => {
    const fake = fakeClient([project(SHOP, "shop-api")]);
    const { bridge } = fakeBridge();
    let opened = 0;
    const ui = (open: boolean) => (
      <Workshop
        client={fake.client}
        bridge={bridge}
        scheduler={syncScheduler}
        onOpenSettings={() => {
          opened += 1;
        }}
        renderSettings={open ? (t) => <p>Настройки для {t?.id ?? "—"}</p> : null}
      />
    );
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(ui(false));
    });
    fake.stream.push({ event: "snapshot", sessions: [] });
    await settle();
    const v = view as ReturnType<typeof render>;
    const rail = v.getByRole("navigation", { name: "Проекты" });
    await act(async () => {
      fireEvent.click(within(rail).getByRole("button", { name: "Настройки" }));
    });
    expect(opened).toBe(1);
    expect(v.container.querySelector(".settings-layer")).toBeNull();
    await act(async () => {
      v.rerender(ui(true));
    });
    expect(v.getByText("Настройки для —")).toBeTruthy();
    // «Мастерская» не размонтирована, но недоступна, пока открыты настройки
    expect(v.container.querySelector(".workshop")?.hasAttribute("inert")).toBe(true);
    await act(async () => {
      v.rerender(ui(false));
    });
    expect(v.container.querySelector(".settings-layer")).toBeNull();
    expect(v.container.querySelector(".workshop")?.hasAttribute("inert")).toBe(false);
  });
});

describe("полоса проектов", () => {
  test("«Личное» первым, проекты — двумя буквами с полным именем в подписи", async () => {
    const { view } = await mount([project(SHOP, "shop-api"), project(BLOG, "blog")], []);
    const rail = view.getByRole("navigation", { name: "Проекты" });
    const buttons = within(rail).getAllByRole("button");
    expect(buttons[0]?.getAttribute("aria-label")).toContain("Личное");
    // «Личное» — нарисованный значок, а не символ шрифта
    expect(buttons[0]?.querySelector("svg")).not.toBeNull();
    expect(buttons[0]?.textContent).toBe("");
    expect(buttons[1]?.textContent).toContain("SA");
    expect(buttons[1]?.getAttribute("aria-label")).toContain("shop-api");
    expect(buttons[1]?.getAttribute("title")).toBe("shop-api");
    expect(buttons.at(-1)?.getAttribute("aria-label")).toBe("Открыть папку");
    // без обработчика шестерёнки нет
    expect(within(rail).queryByRole("button", { name: "Настройки" })).toBeNull();
  });

  test("счётчик — ждущие решения, точка — идёт работа (и в подписи текстом)", async () => {
    const { view } = await mount(
      [project(SHOP, "shop-api"), project(BLOG, "blog")],
      [
        task("a", SHOP, "waiting"),
        task("b", SHOP, "waiting"),
        task("c", SHOP, "running"),
        task("d", BLOG, "done"),
      ],
    );
    const shop = view.getByRole("button", { name: /^shop-api/ });
    expect(shop.querySelector(".rail-count")?.textContent).toBe("2");
    expect(shop.querySelector(".rail-run")).not.toBeNull();
    expect(shop.getAttribute("aria-label")).toBe("shop-api: 2 ждут решения, идёт работа");
    // подсказка при наведении — то же, что слышит читалка
    expect(shop.getAttribute("title")).toBe("shop-api: 2 ждут решения, идёт работа");
    const blog = view.getByRole("button", { name: /^blog/ });
    expect(blog.querySelector(".rail-count")).toBeNull();
    expect(blog.querySelector(".rail-run")).toBeNull();
  });

  test("«+» — выбор папки и добавление проекта", async () => {
    const { view, calls, bridgeCalls } = await mount(
      [project(SHOP, "shop-api")],
      [],
      "/home/u/new",
    );
    await act(async () => {
      fireEvent.click(
        within(view.getByRole("navigation", { name: "Проекты" })).getByRole("button", {
          name: "Открыть папку",
        }),
      );
    });
    await settle();
    expect(bridgeCalls.pick).toBe(1);
    expect(calls.addProject).toEqual(["/home/u/new"]);
    expect(view.getByRole("button", { name: /^new/ }).getAttribute("aria-current")).toBe("true");
  });

  test("отмена выбора папки ничего не добавляет", async () => {
    const { view, calls } = await mount([], []);
    await act(async () => {
      fireEvent.click(
        within(view.getByRole("navigation", { name: "Проекты" })).getByRole("button", {
          name: "Открыть папку",
        }),
      );
    });
    await settle();
    expect(calls.addProject).toEqual([]);
  });

  test("папка, перетащенная в окно, добавляется как через «+»", async () => {
    const { view, calls } = await mount([], []);
    const root = view.container.querySelector(".workshop") as HTMLElement;
    const files = [new File([], "сайт"), new File([], "virtual")];
    await act(async () => {
      fireEvent.drop(root, { dataTransfer: { files, types: ["Files"] } });
    });
    await settle();
    expect(calls.addProject).toEqual(["/home/u/сайт"]);
  });
});

describe("список задач", () => {
  const rows = [
    task("run", SHOP, "running"),
    task("q", SHOP, "queued"),
    task("w", SHOP, "waiting"),
    task("ok", SHOP, "done"),
    task("bad", SHOP, "error", { error: "Модель недоступна" }),
    task("full", SHOP, "idle", { access: "full" }),
  ];

  test("статусы текстом, ошибка с текстом, розовая точка у full", async () => {
    const { view } = await mount([project(SHOP, "shop-api")], rows);
    const list = view.getByRole("list", { name: "Задачи" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(6);
    const text = (id: string) =>
      (list.querySelector(`[data-task="${id}"]`) as HTMLElement).textContent ?? "";
    expect(text("run")).toContain("в работе");
    expect(text("q")).toContain("в очереди к модели");
    expect(text("w")).toContain("нужно решение");
    expect(text("ok")).toContain("готово");
    expect(text("bad")).toContain("Модель недоступна");
    expect(view.queryByText(/прерван/)).toBeNull();
    const full = list.querySelector('[data-task="full"]') as HTMLElement;
    expect(within(full).getByLabelText("Полный доступ")).toBeTruthy();
    expect(within(full).getByTitle("Полный доступ")).toBeTruthy();
    expect(list.querySelector('[data-task="run"] [aria-label="Полный доступ"]')).toBeNull();
  });

  test("прерванные перезапуском — одна строка над списком; безымянная задача — по тексту", async () => {
    resetPendingTitles();
    rememberTitle("q2", "  Обнови   зависимости\nи тесты ");
    const { view } = await mount(
      [project(SHOP, "shop-api")],
      [
        task("cut", SHOP, "error", { error: SERVER_INTERRUPTED }),
        task("cut2", SHOP, "error", { error: SERVER_INTERRUPTED }),
        task("cut3", SHOP, "error", { error: SERVER_INTERRUPTED }),
        task("q2", SHOP, "queued", { title: "" }),
        task("q3", SHOP, "queued", { title: "" }),
      ],
    );
    const list = view.getByRole("list", { name: "Задачи" });
    const text = (id: string) =>
      (list.querySelector(`[data-task="${id}"]`) as HTMLElement).textContent ?? "";
    // одна строка на все прерванные, под строками — только метка статуса
    expect(view.getAllByText("3 задачи прерваны перезапуском Luna")).toHaveLength(1);
    expect(text("cut")).toContain("прервана");
    expect(text("cut")).not.toContain("Прервано перезапуском Luna");
    expect(text("cut")).not.toContain("interrupted");
    expect(text("q2")).toContain("Обнови зависимости и тесты");
    expect(text("q3")).toContain("Новая задача");
    resetPendingTitles();
  });

  test("ошибка провайдера — в подсказке только код HTTP", async () => {
    const full = "MARKER: HTTP 400: https://internal.test/v1?key=QUERY";
    const { view } = await mount(
      [project(SHOP, "shop-api")],
      [task("bad", SHOP, "error", { error: full })],
    );
    const short = view.getByText(/Сервер модели отклонил запрос/);
    expect(short.getAttribute("title")).toBe("HTTP 400");
    expect(short.outerHTML).not.toMatch(/MARKER|QUERY|internal\.test/);
    expect(view.queryByText(/HTTP 400/)).toBeNull();
  });

  test("число прерванных — с согласованием", () => {
    expect(interruptedText(1)).toBe("1 задача прервана перезапуском Luna");
    expect(interruptedText(5)).toBe("5 задач прервано перезапуском Luna");
    expect(interruptedText(22)).toBe("22 задачи прерваны перезапуском Luna");
  });

  test("фильтр: все / идут / ждут", async () => {
    const { view } = await mount([project(SHOP, "shop-api")], rows);
    const list = () => view.getByRole("list", { name: "Задачи" });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /^В работе/ }));
    });
    expect(within(list()).getAllByRole("listitem")).toHaveLength(2);
    expect(view.getByRole("button", { name: /^В работе/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /^Ждут тебя/ }));
    });
    expect(within(list()).getAllByRole("listitem")).toHaveLength(1);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /^Все/ }));
    });
    expect(within(list()).getAllByRole("listitem")).toHaveLength(6);
  });

  test("открытие готовой задачи — markSeen и слот ленты", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], rows);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача ok/ }));
    });
    await settle();
    expect(calls.markSeen).toEqual(["ok"]);
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.session).toBe("ok");
    expect(main.dataset.readonly).toBe("false");
    expect(view.getByRole("button", { name: /Задача ok/ }).getAttribute("aria-current")).toBe(
      "true",
    );
  });

  test("открытие идущей задачи не вызывает markSeen", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], rows);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача run/ }));
    });
    await settle();
    expect(calls.markSeen).toEqual([]);
  });

  test("изоляция при занятом проекте подтверждает HEAD и открывает рабочую копию", async () => {
    const { view, calls } = await mount([project(SHOP, "shop")], [task("a", SHOP, "running")]);
    fireEvent.click(view.getByRole("button", { name: "Изолированная задача" }));
    const dialog = view.getByRole("alertdialog");
    expect(dialog.textContent).toContain("HEAD");
    expect(dialog.textContent).toContain("Несохранённые изменения");
    expect(calls.isolated).toEqual([]);
    await act(async () => {
      fireEvent.click(within(dialog).getByText("Создать"));
    });
    await settle();
    expect(calls.isolated).toEqual([SHOP]);
    expect(calls.createSession).toEqual([]);
    expect(view.container.querySelector("main")?.getAttribute("data-workdir")).toBe("/tree");
  });

  test("уведомление до статуса выбирает исходный проект, изоляция не мешает обычной задаче", async () => {
    const { view, calls, openFromOutside, stream } = await mount(
      [project(BLOG, "blog"), project(SHOP, "shop")],
      [],
    );
    await act(async () => {
      openFromOutside({ id: "tree", workdir: "/tree" });
    });
    const row = task("tree", "/tree", "running", { projectRoot: SHOP });
    stream.push({ event: "session_status", session: row });
    await settle();
    expect(view.getByText("Изолирована").closest("button")?.getAttribute("aria-current")).toBe(
      "true",
    );
    expect(view.container.querySelector("main")?.getAttribute("data-workdir")).toBe("/tree");
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    expect(calls.createSession).toEqual([SHOP]);
    stream.push({ event: "session_status", session: { ...row, status: "done" } });
    await settle();
    await act(async () => {
      fireEvent.click(view.getByText("Изолирована"));
    });
    expect(calls.markSeen).toEqual(["tree"]);
  });

  test("отказ Git не создаёт обычную задачу", async () => {
    const { view, client, calls } = await mount([project(SHOP, "shop")], []);
    client.createIsolatedSession = async () => {
      throw new ServerError("HTTP 400", { code: "not_git" });
    };
    fireEvent.click(view.getByRole("button", { name: "Изолированная задача" }));
    await act(async () => {
      fireEvent.click(view.getByText("Создать"));
    });
    expect(view.getByRole("alert").textContent).toContain("репозиторий Git");
    expect(calls.createSession).toEqual([]);
  });

  test("после смены проекта запоздавший ответ не открывает чужой worktree", async () => {
    const { view, client } = await mount([project(SHOP, "shop"), project(BLOG, "blog")], []);
    let finish = () => {};
    client.createIsolatedSession = (projectRoot) =>
      new Promise((resolve) => {
        finish = () => resolve({ projectRoot, id: "tree", workdir: "/tree" });
      });
    fireEvent.click(view.getByRole("button", { name: "Изолированная задача" }));
    fireEvent.click(view.getByText("Создать"));
    fireEvent.click(view.getByRole("button", { name: /^blog/ }));
    await act(async () => {
      finish();
    });
    expect(view.container.querySelector("main")?.getAttribute("data-session")).toBeNull();
  });

  test("новая задача без идущих — сразу создаётся и открывается", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "done")]);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    await settle();
    expect(calls.createSession).toEqual([SHOP]);
    expect(view.queryByRole("alertdialog")).toBeNull();
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.session).toBe("new-1");
  });

  test("двойной щелчок «Новая задача» создаёт одну сессию", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "done")]);
    const add = view.getByRole("button", { name: "Новая задача" });
    await act(async () => {
      fireEvent.click(add);
      fireEvent.click(add);
    });
    await settle();
    expect(calls.createSession).toEqual([SHOP]);
  });

  test("пока сервер создаёт задачу, «Новая задача» в ожидании", async () => {
    const { view, client } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "done")]);
    let finish: (id: string) => void = () => {};
    Object.assign(client, {
      createSession: () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    });
    const add = view.getByRole("button", { name: "Новая задача" });
    expect(add.getAttribute("aria-busy")).toBeNull();
    await act(async () => {
      fireEvent.click(add);
    });
    expect(add.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      finish("new-1");
    });
    await settle();
    expect(add.getAttribute("aria-busy")).toBeNull();
  });

  test("пока папка добавляется, «+» в ожидании", async () => {
    const { view, client } = await mount([project(SHOP, "shop-api")], [], BLOG);
    let finish: () => void = () => {};
    Object.assign(client, {
      addProject: (workdir: string) =>
        new Promise((resolve) => {
          finish = () => resolve(project(workdir, "blog"));
        }),
    });
    const plus = view.getByRole("button", { name: "Открыть папку" });
    await act(async () => {
      fireEvent.click(plus);
    });
    await settle();
    expect(plus.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      finish();
    });
    await settle();
    expect(plus.getAttribute("aria-busy")).toBeNull();
  });

  test("вторая задача при идущей — предупреждение; отмена не создаёт", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], rows);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    const dialog = view.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Задачи правят одни файлы — запустить всё равно?");
    expect(document.activeElement?.textContent).toBe("Отмена");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(calls.createSession).toEqual([]);
  });

  test("вторая задача при идущей — «Запустить» создаёт", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], rows);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Запустить" }));
    });
    await settle();
    expect(calls.createSession).toEqual([SHOP]);
    expect(view.queryByRole("alertdialog")).toBeNull();
  });

  test("onOpenTask: задача проекта открывается; сообщает мосту открытую задачу", async () => {
    const { view, openFromOutside, bridgeCalls } = await mount(
      [project(SHOP, "shop-api"), project(BLOG, "blog")],
      [task("a", SHOP, "done"), task("b", BLOG, "done")],
    );
    await act(async () => {
      openFromOutside({ id: "b", workdir: BLOG });
    });
    await settle();
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.session).toBe("b");
    expect(main.dataset.workdir).toBe(BLOG);
    expect(bridgeCalls.opened.at(-1)).toBe("b");
  });

  test("onOpenTask: задача «Личного» идёт путём openPersonal", async () => {
    const personal: ProjectRow = { ...project(PERSONAL, "Личное"), kind: "personal" };
    const { view, openFromOutside } = await mount(
      [personal, project(SHOP, "shop-api")],
      [task("p", PERSONAL, "done")],
    );
    await act(async () => {
      openFromOutside({ id: "p", workdir: PERSONAL });
    });
    await settle();
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.session).toBe("p");
    expect(view.getByRole("button", { name: /^Личное/ }).getAttribute("aria-current")).toBe("true");
  });

  test("«Личное»: новая задача — личная сессия, не createSession", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], []);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /^Личное/ }));
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    await settle();
    expect(view.queryByRole("button", { name: "Изолированная задача" })).toBeNull();
    expect(calls.personal).toBe(1);
    expect(calls.createSession).toEqual([]);
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.session).toBe("p-1");
    expect(main.dataset.workdir).toBe(PERSONAL);
  });

  test("личные задачи берутся по папке строки «Личное»", async () => {
    const personal: ProjectRow = { ...project(PERSONAL, "Личное"), kind: "personal" };
    const { view } = await mount([personal], [task("p", PERSONAL, "waiting")]);
    const button = view.getByRole("button", { name: /^Личное/ });
    expect(button.getAttribute("aria-label")).toBe("Личное: 1 ждут решения");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(view.container.querySelector('[data-task="p"]')).not.toBeNull();
  });
});

describe("пустые и особые состояния", () => {
  test("нет проектов — приглашение открыть папку или начать в Личном", async () => {
    const { view, bridgeCalls, calls } = await mount([], []);
    expect(view.getByText("Откройте папку или начните в Личном")).toBeTruthy();
    // пустая колонка задач объясняет себя и даёт главное действие
    const column = view.getByRole("complementary", { name: "Задачи проекта" });
    expect(within(column).getByText("Здесь будут задачи проекта")).toBeTruthy();
    expect(within(column).getByRole("button", { name: "Открыть папку" })).toBeTruthy();
    // один глагол везде: «Открыть папку»
    expect(view.queryByRole("button", { name: "Выбрать папку" })).toBeNull();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Начать в Личном" }));
    });
    expect(view.getByRole("button", { name: /^Личное/ }).getAttribute("aria-current")).toBe("true");
    expect(calls.personal).toBe(0);
    expect(bridgeCalls.pick).toBe(0);
  });

  test("папка не найдена: пометка, новая задача недоступна, задачи только для чтения", async () => {
    const { view, calls } = await mount(
      [project(GONE, "старое", { exists: false })],
      [task("old", GONE, "idle")],
    );
    const rail = view.getByRole("button", { name: /^старое/ });
    expect(rail.getAttribute("aria-label")).toContain("папка не найдена");
    expect(view.getByText("Папка не найдена")).toBeTruthy();
    const add = view.getByRole("button", { name: "Новая задача" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача old/ }));
    });
    await settle();
    const main = view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main.dataset.readonly).toBe("true");
    expect(calls.createSession).toEqual([]);
  });

  test("правая панель: папка, модель, доступ, расход", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "idle")]);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача ok/ }));
    });
    await settle();
    expect(calls.state).toEqual(["ok"]);
    const panel = view.getByRole("complementary", { name: "О задаче" });
    // длинный путь — с многоточием в середине, полный — в подсказке
    const path = within(panel).getByTitle(SHOP);
    expect(path.textContent).toBe("~/shop-api");
    expect(panel.textContent).toContain("gpt-test");
    expect(panel.textContent).toContain("Полный доступ");
    // расход — словами интерфейса, без «in/out»
    expect(panel.textContent).toContain("Расход");
    expect(panel.textContent).toContain("12k на входе · 3k на выходе · $0.04");
  });

  test("расход меньше тысячи токенов — «<1k», а не «0k»", () => {
    expect(usageText("0k in · 0k out")).toBe("<1k на входе · <1k на выходе");
    expect(usageText("")).toBe("");
  });
});

describe("узкое окно", () => {
  test("< 900 px названия задач остаются, панель «О задаче» — за кнопкой", async () => {
    setWidth(800);
    const { view } = await mount([project(SHOP, "shop-api")], [task("w", SHOP, "waiting")]);
    const root = view.container.querySelector(".workshop") as HTMLElement;
    expect(root.dataset.compact).toBe("true");
    const row = view.getByRole("button", { name: /Задача w/ });
    expect(row.textContent).toContain("Задача w");
    expect(row.textContent).toContain("нужно решение");
    expect(view.getByRole("button", { name: "Новая задача" })).toBeTruthy();
    // без открытой задачи кнопки нет, панели тоже
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
    expect(view.queryByRole("button", { name: "О задаче" })).toBeNull();
    await act(async () => {
      fireEvent.click(row);
    });
    await settle();
    const toggle = view.getByRole("button", { name: "О задаче" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    await settle();
    const panel = view.getByRole("complementary", { name: "О задаче" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(panel.id);
    // Esc закрывает панель и возвращает фокус на кнопку
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
    expect(document.activeElement).toBe(toggle);
    // «Закрыть» в самой панели
    await act(async () => {
      fireEvent.click(toggle);
    });
    await settle();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Закрыть" }));
    });
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
  });

  test("≥ 900 px — панель появляется с задачей, сворачивается и открывается снова", async () => {
    setWidth(1000);
    const { view } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "idle")]);
    const root = view.container.querySelector(".workshop") as HTMLElement;
    expect(root.dataset.compact).toBe("false");
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача ok/ }));
    });
    await settle();
    expect(view.getByRole("complementary", { name: "О задаче" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Свернуть панель «О задаче»" }));
    });
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
    const toggle = view.getByRole("button", { name: "О задаче" });
    expect(document.activeElement).toBe(toggle);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(view.getByRole("complementary", { name: "О задаче" })).toBeTruthy();
  });
});

describe("доработки", () => {
  test("открытая задача закончилась — markSeen", async () => {
    const { view, calls, stream } = await mount(
      [project(SHOP, "shop-api")],
      [task("run", SHOP, "running")],
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача run/ }));
    });
    await settle();
    expect(calls.markSeen).toEqual([]);
    stream.push({ event: "session_status", session: task("run", SHOP, "done") });
    await settle();
    expect(calls.markSeen).toEqual(["run"]);
  });

  test("бросок нескольких папок: ошибка первой не стирается удачей второй", async () => {
    const { view, calls } = await mount([], []);
    const root = view.container.querySelector(".workshop") as HTMLElement;
    await act(async () => {
      fireEvent.drop(root, {
        dataTransfer: { files: [new File([], "bad"), new File([], "good")], types: ["Files"] },
      });
    });
    await settle();
    expect(calls.addProject).toEqual(["/home/u/bad", "/home/u/good"]);
    expect(view.getByRole("alert").textContent).toContain("/home/u/bad: Это не папка.");
    expect(view.getByRole("button", { name: /^good/ }).getAttribute("aria-current")).toBe("true");
  });

  test("пока открыт диалог, брошенная папка не добавляется", async () => {
    const { view, calls } = await mount([project(SHOP, "shop-api")], [task("r", SHOP, "running")]);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Новая задача" }));
    });
    expect(view.getByRole("alertdialog")).toBeTruthy();
    const root = view.container.querySelector(".workshop") as HTMLElement;
    await act(async () => {
      fireEvent.drop(root, { dataTransfer: { files: [new File([], "сайт")], types: ["Files"] } });
    });
    await settle();
    expect(calls.addProject).toEqual([]);
  });

  test("поток статусов не работает — тихая строка вместо молчаливого пустого списка", async () => {
    const { view } = await mount([project(SHOP, "shop-api")], [], undefined, true);
    const notice = view.getByRole("status");
    expect(notice.textContent).toContain("Список задач не обновляется");
    expect(notice.textContent).toContain("Сервер Luna ответил 500: boom");
  });

  test("проект открытой задачи убрали — задача закрывается", async () => {
    const { view, setProjects } = await mount(
      [project(SHOP, "shop-api"), project(BLOG, "blog")],
      [task("b", BLOG, "idle")],
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "blog" }));
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача b/ }));
    });
    const main = () => view.container.querySelector("main.workshop-main") as HTMLElement;
    expect(main().dataset.session).toBe("b");
    setProjects([project(SHOP, "shop-api")]);
    await settle();
    expect(main().dataset.session).toBeUndefined();
    expect(view.getByRole("button", { name: "shop-api" }).getAttribute("aria-current")).toBe(
      "true",
    );
  });

  test("смена проекта сбрасывает фильтр на «Все»", async () => {
    const { view } = await mount(
      [project(SHOP, "shop-api"), project(BLOG, "blog")],
      [task("w", SHOP, "waiting"), task("d", BLOG, "idle")],
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /^Ждут тебя/ }));
    });
    expect(view.getByRole("button", { name: /^Ждут тебя/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "blog" }));
    });
    expect(view.getByRole("button", { name: /^Все/ }).getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector('[data-task="d"]')).not.toBeNull();
  });
});

describe("ConfirmDialog", () => {
  test("вуаль — прямо в body: стеклянный предок с backdrop-filter её не обрезает", () => {
    const view = render(
      <section className="connecting__card">
        <ConfirmDialog
          title="Проверка"
          confirmLabel="Да"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      </section>,
    );
    const backdrop = view.getByRole("alertdialog").parentElement;
    expect(backdrop?.className).toBe("dialog-backdrop");
    expect(backdrop?.parentElement).toBe(document.body);
    expect(view.container.querySelector(".dialog-backdrop")).toBeNull();
  });

  test("Esc и Tab работают, даже если фокус ушёл из диалога", async () => {
    let cancelled = 0;
    const view = render(
      <>
        <button type="button">снаружи</button>
        <ConfirmDialog
          title="Проверка"
          confirmLabel="Да"
          onConfirm={() => {}}
          onCancel={() => {
            cancelled += 1;
          }}
        />
      </>,
    );
    const outside = view.getByRole("button", { name: "снаружи" });
    act(() => {
      outside.focus();
      fireEvent.keyDown(outside, { key: "Tab" });
    });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Отмена" }));
    act(() => {
      outside.focus();
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    expect(cancelled).toBe(1);
  });

  test("фокус по умолчанию на безопасной кнопке, Tab не выходит из диалога", async () => {
    let result = "";
    const view = render(
      <ConfirmDialog
        title="Проверка"
        message="Точно?"
        confirmLabel="Да"
        onConfirm={() => {
          result = "yes";
        }}
        onCancel={() => {
          result = "no";
        }}
      />,
    );
    const dialog = view.getByRole("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const cancel = view.getByRole("button", { name: "Отмена" });
    const yes = view.getByRole("button", { name: "Да" });
    expect(document.activeElement).toBe(cancel);
    act(() => {
      yes.focus();
      fireEvent.keyDown(dialog, { key: "Tab" });
    });
    expect(document.activeElement).toBe(cancel);
    act(() => {
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    });
    expect(document.activeElement).toBe(yes);
    act(() => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(result).toBe("no");
  });
});

describe("Действия в строке чата", () => {
  async function setupActions() {
    const result = await mount(
      [project(SHOP, "shop-api")],
      [task("a", SHOP, "idle"), task("b", SHOP, "idle")],
    );
    const { view, client } = result;
    const calls: string[] = [];
    client.renameSession = async (id, title) => {
      calls.push(`${id} ${title}`);
    };
    client.deleteSession = async (id) => {
      calls.push(id);
      return { deleted: true };
    };
    const open = (id: string) =>
      fireEvent.click(view.getByRole("button", { name: new RegExp(`Задача ${id}`) }));
    const action = (id: string, name: string) =>
      view.getByRole("button", { name, description: `Задача ${id}` });
    const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
    open("a");
    await settle();
    return { ...result, calls, open, action, click };
  }
  test("кнопки подписаны, Escape возвращает фокус к действию соседнего чата", async () => {
    const { view, action, calls } = await setupActions();
    expect(view.queryByRole("button", { name: "Действия с задачей" })).toBeNull();
    for (const name of ["Переименовать", "Удалить чат"]) {
      const button = action("b", name);
      expect(button.getAttribute("title")).toBe(name);
      button.focus();
      fireEvent.click(button);
      expect(view.getByRole("alertdialog")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.activeElement === button).toBe(true);
    }
    expect(calls).toEqual([]);
    expect(view.container.querySelector('[data-task="a"]')?.getAttribute("aria-current")).toBe(
      "true",
    );
  });
  test("переименование по Enter сохраняет выбранный чат и принимает последующие события", async () => {
    const { view, action, calls, stream } = await setupActions();
    fireEvent.click(action("a", "Переименовать"));
    const input = view.getByRole("textbox");
    expect(document.activeElement === input).toBe(true);
    fireEvent.input(input, { target: { value: "   " } });
    expect(view.getByRole("button", { name: "Сохранить" }).hasAttribute("disabled")).toBe(true);
    fireEvent.input(input, { target: { value: "  План  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(calls).toEqual(["a План"]);
    const chats = within(view.getByRole("list", { name: "Задачи" }));
    expect(chats.getByRole("button", { name: /План/ }).getAttribute("aria-current")).toBe("true");
    stream.push({
      event: "session_status",
      session: task("a", SHOP, "idle", { title: "Другое имя" }),
    });
    await settle();
    expect(view.getAllByText("Другое имя")).toHaveLength(2);
  });
  test("отмена безопасна, удаление соседнего чата сохраняет выбор, активного — закрывает", async () => {
    const { view, action, click, calls, bridgeCalls } = await setupActions();
    fireEvent.click(action("b", "Удалить чат"));
    expect(document.activeElement?.textContent).toBe("Отмена");
    click("Отмена");
    expect(calls).toEqual([]);
    for (const id of ["b", "a"]) {
      fireEvent.click(action(id, "Удалить чат"));
      click("Удалить");
      await settle();
      expect(view.container.querySelector(`[data-task="${id}"]`)).toBeNull();
      expect(bridgeCalls.opened.at(-1)).toBe(id === "b" ? "a" : null);
    }
    expect(calls).toEqual(["b", "a"]);
  });
  test("запоздалый ответ удаления не закрывает другой чат", async () => {
    const { client, action, click, open, bridgeCalls } = await setupActions();
    let finish = () => {};
    client.deleteSession = () =>
      new Promise((resolve) => {
        finish = () => resolve({ deleted: true });
      });
    fireEvent.click(action("a", "Удалить чат"));
    click("Удалить");
    open("b");
    await settle();
    finish();
    await settle();
    expect(bridgeCalls.opened.at(-1)).toBe("b");
  });
  test("ошибка удаления оставляет чат и позволяет отменить", async () => {
    const { view, action, click, client } = await setupActions();
    client.deleteSession = async () => {
      throw new Error("offline");
    };
    fireEvent.click(action("a", "Удалить чат"));
    click("Удалить");
    await settle();
    expect(view.getByText(/Не удалось удалить чат/)).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(view.container.querySelector('[data-task="a"]')?.getAttribute("aria-current")).toBe(
      "true",
    );
  });
});

test("ширина и сворачивание панели задач сохраняются после повторного открытия", async () => {
  const key = "luna.workshop.sidebars.v1";
  window.localStorage.setItem(key, "broken");
  try {
    const first = await mount([project(SHOP, "shop-api")], []);
    const grip = first.view.getByRole("separator", { name: "Ширина панели задач" });
    const initial = Number(grip.getAttribute("aria-valuenow"));
    await act(async () => {
      fireEvent.keyDown(grip, { key: "ArrowLeft" });
    });
    expect(grip.getAttribute("aria-valuenow")).toBe(String(initial - 16));
    await act(async () => {
      fireEvent.keyDown(grip, { key: "Enter" });
    });
    expect(document.activeElement).toBe(
      first.view.getByRole("button", { name: "Открыть панель задач" }),
    );
    first.view.unmount();
    const second = await mount([project(SHOP, "shop-api")], []);
    expect(second.view.queryByRole("navigation", { name: "Проекты" })).toBeNull();
    await act(async () => {
      fireEvent.click(second.view.getByRole("button", { name: "Открыть панель задач" }));
    });
    expect(
      second.view
        .getByRole("separator", { name: "Ширина панели задач" })
        .getAttribute("aria-valuenow"),
    ).toBe(String(initial - 16));
  } finally {
    window.localStorage.removeItem(key);
  }
});

test("при ширине окна 1024 уменьшение списка задач отдаёт место чату и не двигает правую панель", async () => {
  const key = "luna.workshop.sidebars.v1";
  const descriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
  window.localStorage.removeItem(key);
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
  try {
    const { view } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "idle")]);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача ok/ }));
    });
    await settle();
    const left = view.getByRole("separator", { name: "Ширина панели задач" });
    const right = view.getByRole("separator", { name: "Ширина панели «О задаче»" });
    expect(right.getAttribute("aria-valuenow")).toBe("310");
    await act(async () => {
      fireEvent.keyDown(left, { key: "ArrowLeft" });
    });
    expect(left.getAttribute("aria-valuenow")).toBe("272");
    expect(right.getAttribute("aria-valuenow")).toBe("310");
  } finally {
    if (descriptor) Object.defineProperty(window, "innerWidth", descriptor);
    else Reflect.deleteProperty(window, "innerWidth");
    window.localStorage.removeItem(key);
  }
});

test("быстрый уход от края закрывает просмотр даже без pointerleave у заменённого элемента", async () => {
  const key = "luna.workshop.sidebars.v1";
  window.localStorage.removeItem(key);
  try {
    const { view } = await mount([project(SHOP, "shop-api")], [task("ok", SHOP, "idle")]);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Задача ok/ }));
    });
    await settle();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Свернуть панель «О задаче»" }));
    });
    const edge = view.container.querySelector('.sidebar[data-side="right"] .sidebar-edge');
    if (!edge) throw new Error("Нет зоны наведения");
    await act(async () => {
      fireEvent.pointerOver(edge, { pointerType: "mouse", buttons: 0 });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(view.getByRole("button", { name: "Закрепить панель «О задаче»" })).toBeTruthy();
    await act(async () => {
      fireEvent.pointerMove(view.getByRole("main"), { pointerType: "mouse" });
      await new Promise((resolve) => setTimeout(resolve, 310));
    });
    expect(view.queryByRole("complementary", { name: "О задаче" })).toBeNull();
  } finally {
    window.localStorage.removeItem(key);
  }
});

describe("навигация из панели чатов", () => {
  test("счётчик читает только количество, реагирует на SSE и игнорирует поздний ответ", async () => {
    const fake = fakeClient([]);
    const { bridge } = fakeBridge();
    const first = Promise.withResolvers<number>();
    let reads = 0;
    let lists = 0;
    fake.client.plannerSummary = async () => ({
      automationsV1: ++reads === 1,
      count: reads === 1 ? await first.promise : 3,
    });
    fake.client.planner = async () => {
      lists++;
      return { tasks: [], history: [] };
    };
    const view = render(
      <Workshop client={fake.client} bridge={bridge} scheduler={syncScheduler} />,
    );
    await settle();
    const button = view.getByRole("button", { name: "Планировщик" });
    expect(button.querySelector("small")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event("luna-planner-change"));
    });
    await act(async () => first.resolve(1));
    expect(button.querySelector("small")?.textContent).toBe("3");
    expect(view.queryByRole("button", { name: "Автоматизации" })).toBeNull();
    expect(lists).toBe(0);
    view.unmount();
    window.dispatchEvent(new Event("luna-planner-change"));
    expect(reads).toBe(2);
  });

  test("Автоматизации доступны рядом с Плагинами без создания чата и чтения расписаний", async () => {
    const fake = fakeClient([]);
    const { bridge } = fakeBridge();
    fake.client.plannerSummary = async () => ({ count: 0, automationsV1: true });
    let lists = 0;
    fake.client.planner = async () => {
      lists++;
      return { tasks: [], history: [] };
    };
    const view = render(
      <Workshop client={fake.client} bridge={bridge} scheduler={syncScheduler} />,
    );
    const nav = within(view.getByRole("navigation", { name: "Разделы" }));
    const button = await nav.findByRole("button", { name: "Автоматизации" });
    expect(button.nextElementSibling).toBe(nav.getByRole("button", { name: "Плагины" }));
    fireEvent.click(button);
    await view.findByRole("heading", { name: "Автоматизации" });
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(nav.getByRole("button", { name: "Планировщик" }).hasAttribute("aria-current")).toBe(
      false,
    );
    expect(fake.calls.personal).toBe(0);
    expect(lists).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "К чату" }));
    expect(button.hasAttribute("aria-current")).toBe(false);
  });

  test("Автоматизации открывают только выбранную область и игнорируют поздний ответ проекта", async () => {
    const { client, calls, stream } = fakeClient([project(SHOP, "shop")]);
    const { bridge } = fakeBridge();
    const pending = Promise.withResolvers<void>();
    const reads: string[] = [];
    client.plannerSummary = async () => ({ count: 0, automationsV1: true });
    client.automationScope = async (input) => {
      if (input.kind === "project") await pending.promise;
      return {
        kind: input.kind,
        workdir: input.kind === "project" ? input.workdir : PERSONAL,
        sessionId: `auto_${input.kind}`,
        legacy: [],
      };
    };
    Object.assign(client, {
      automations: (sessionId: string) => ({
        sessionId,
        snapshot: async () => {
          reads.push(sessionId);
          return { seq: 0, items: [] };
        },
        events: (_: number, signal: AbortSignal) => channel().iterate(signal),
      }),
    });
    const view = render(<Workshop client={client} bridge={bridge} scheduler={syncScheduler} />);
    stream.push({ event: "snapshot", sessions: [task("a", SHOP, "idle")] });
    await settle();
    fireEvent.click(view.getByRole("button", { name: "Автоматизации" }));
    const select = await view.findByRole("combobox", { name: "Область автоматизаций" });
    expect((select as HTMLSelectElement).value).toBe(SHOP);
    fireEvent.change(select, { target: { value: "personal" } });
    await settle();
    await act(async () => pending.resolve());
    expect(reads).toEqual(["auto_personal"]);
    expect(view.getByRole("button", { name: "Новый сценарий" }).hasAttribute("disabled")).toBe(
      false,
    );
    expect(calls.personal).toBe(0);
    expect(calls.createSession).toEqual([]);
  });

  test("планировщик заменяет чат и правую панель, оба возврата сохраняют черновик и фокус", async () => {
    const { view, gate, client, type, box, sent } = await mountComposer();
    await act(async () => gate.resolve("new"));
    client.planner = async () => ({ tasks: [], history: [] });
    const field = box();
    type("Вопрос по отчёту");
    for (const label of ["К чату", "Создать задачу в чате"]) {
      const openPlanner = view.getByRole("button", { name: "Планировщик" });
      await act(async () => {
        fireEvent.click(openPlanner);
      });
      expect(openPlanner.getAttribute("aria-current")).toBe("page");
      expect(view.queryByRole("combobox", { name: "Сообщение для Luna" })).toBeNull();
      expect(
        view.container.querySelector('.sidebar[data-side="right"]')?.hasAttribute("hidden"),
      ).toBe(true);
      expect(view.getByRole("button", { name: "Новый чат" })).toBeTruthy();
      expect(await view.findByRole("button", { name: "Новая задача" })).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: label }));
      expect(box() === field).toBe(true);
      expect(box().value).toBe("Вопрос по отчёту");
      expect(document.activeElement === field).toBe(true);
    }
    expect(sent).toEqual([]);
  });

  test("без выбранного проекта «В чате» начинает личный чат, просмотр расписания его не создаёт", async () => {
    const { view, client, calls } = await mount([], []);
    client.planner = async () => ({ tasks: [], history: [] });
    fireEvent.click(view.getByRole("button", { name: "Планировщик" }));
    const ask = await view.findByRole("button", { name: "Создать задачу в чате" });
    expect(calls.personal).toBe(0);
    await act(async () => {
      fireEvent.click(ask);
    });
    expect(calls.personal).toBe(1);
    expect(view.getByRole("main").dataset.session).toBe("p-1");
  });

  test("событие карточки открывает поручение, затем точную сессию другого проекта", async () => {
    const { view, gate, client, box, open } = await mountComposer();
    await act(async () => gate.resolve("new"));
    await open("old");
    client.planner = async () => ({
      history: [],
      tasks: [
        {
          id: "weekly",
          sessionId: "other",
          project: "blog",
          profile: "Луна",
          access: "ask",
          title: "Сводка",
          text: "Собери итоги недели",
          rule: { type: "repeat", days: [1], time: "10:00" },
          zone: "UTC",
          miss: "skip",
          notify: false,
          state: "paused",
          nextAt: null,
          revision: 1,
          running: false,
        },
      ],
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("luna-open-planner", { detail: "weekly" }));
    });
    expect(await view.findByText("Собери итоги недели")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Открыть чат" }));
    expect(view.getByRole("main").dataset.session).toBe("other");
    expect(view.getByRole("main").dataset.workdir).toBe(BLOG);
    expect(document.activeElement === box()).toBe(true);
    expect(box().value).toBe("");
    fireEvent.click(view.getByRole("button", { name: /shop/ }));
    await open("old");
    expect(box().value).toBe("Старый черновик");
  });

  async function mountStore(projects: ProjectRow[], sessions: SessionStatusRow[]) {
    const fake = fakeClient(projects);
    const { bridge } = fakeBridge();
    const ids: string[] = [];
    Object.assign(fake.client, {
      close: async () => {},
      getSettings: async () => ({
        provider: "ollama",
        model: "test",
        providers: [{ name: "ollama", kind: "preset", has_key: false }],
        offline: true,
        access: "ask",
        max_concurrent: null,
        max_concurrent_effective: 1,
        max_cost: null,
      }),
      history: async () => [],
      commands: async () => [],
      attach: (_id: string, options: { signal: AbortSignal }) => channel().iterate(options.signal),
      extensions: async () => ({ offline: true, items: [] }),
      listPlugins: async (id: string) => {
        ids.push(id);
        return { items: [], sources: [], mode: "local", total: 0 };
      },
    });
    bridge.server = async () => ({ url: "http://localhost", version: "1", token: "" });
    bridge.onServerState = (receive) => {
      receive({ kind: "ready", url: "http://localhost" });
      return () => {};
    };
    const view = render(<App bridge={bridge} makeClient={() => fake.client} />);
    fake.stream.push({ event: "snapshot", sessions });
    await view.findByRole("navigation", { name: "Проекты" });
    return { view, ids, calls: fake.calls };
  }

  for (const personal of [false, true]) {
    test(`Магазин в ${personal ? "Личном" : "пустом проекте"} создаёт чат только после подтверждения`, async () => {
      const { view, ids, calls } = await mountStore(personal ? [] : [project(SHOP, "shop")], []);
      if (!personal) await view.findByRole("heading", { name: "shop" });
      const plugins = () => fireEvent.click(view.getByRole("button", { name: "Плагины" }));
      expect(calls.createSession).toEqual([]);
      expect(calls.personal).toBe(0);
      plugins();
      fireEvent.click(view.getByRole("button", { name: "Отмена" }));
      expect(calls.createSession).toEqual([]);
      expect(calls.personal).toBe(0);
      expect(ids).toEqual([]);
      plugins();
      fireEvent.click(view.getByRole("button", { name: "Создать чат" }));
      await view.findByRole("dialog", { name: "Магазин плагинов" });
      expect(calls.createSession).toEqual(personal ? [] : [SHOP]);
      expect(calls.personal).toBe(personal ? 1 : 0);
      expect(ids).toEqual([personal ? "p-1" : "new-1"]);
      fireEvent.click(view.getByRole("button", { name: "Закрыть магазин" }));
      const field = view.getByRole("combobox", { name: "Сообщение для Luna" });
      expect((field as HTMLTextAreaElement).value).toBe("");
      expect(document.activeElement === field).toBe(true);
    });
  }

  test("прямой вход в магазин, выход в чат и единственная кнопка «Плагины» в настройках", async () => {
    const { view, ids } = await mountStore([project(SHOP, "shop")], [task("chat", SHOP, "idle")]);
    fireEvent.click(await view.findByText("Задача chat"));
    const field = await view.findByRole("combobox", { name: "Сообщение для Luna" });
    field.focus();
    fireEvent.change(field, { target: { value: "Черновик" } });
    fireEvent.keyUp(field, { key: "Unidentified" });
    const plugins = () => view.getByRole("button", { name: "Плагины" });
    await act(async () => {
      fireEvent.click(plugins());
    });
    expect(await view.findByRole("dialog", { name: "Магазин плагинов" })).toBeTruthy();
    expect(ids).toEqual(["chat"]);
    fireEvent.click(view.getByRole("button", { name: "Закрыть магазин" }));
    expect(view.container.querySelector(".settings-layer")).toBeNull();
    expect(view.getByRole("combobox", { name: "Сообщение для Luna" }) === field).toBe(true);
    expect((field as HTMLTextAreaElement).value).toBe("Черновик");
    expect(document.activeElement === field).toBe(true);
    fireEvent.click(plugins());
    const shop = await view.findByRole("dialog", { name: "Магазин плагинов" });
    fireEvent.keyDown(shop, { key: "Escape" });
    expect(view.container.querySelector(".settings-layer")).toBeNull();
    expect((field as HTMLTextAreaElement).value).toBe("Черновик");
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Настройки" }));
    });
    expect(plugins().closest(".settings-layer")).toBeTruthy();
  });
});
