/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import type { LunaClient, WireDecision } from "@luna/client";
import type { TurnEvent } from "@luna/protocol";
import type { Item, Scheduler } from "@luna/react";
import { act, fireEvent, render, within } from "@testing-library/react";
import { DiffView, diffLines } from "../../src/renderer/src/components/DiffView.tsx";
import { Markdown } from "../../src/renderer/src/components/Markdown.tsx";
import {
  formatDuration,
  stepsSummary,
  ToolSummary,
} from "../../src/renderer/src/components/ToolSummary.tsx";
import type { TaskStatus } from "../../src/renderer/src/state/projects.ts";
import type { SessionApi } from "../../src/renderer/src/state/session.ts";
import { Chat } from "../../src/renderer/src/views/Chat.tsx";
import { withDom } from "./setup.ts";

withDom();

const SID = "s-1";
const WORKDIR = "/home/u/Мои проекты/сайт";

/**
 * Уведомления хранилища микрозадачей, без таймера «кадра»: как настоящий «кадр», уведомление
 * приходит после всех синхронных правок состояния.
 */
const microScheduler: Scheduler = {
  schedule(fn) {
    let live = true;
    queueMicrotask(() => {
      if (live) fn();
    });
    return () => {
      live = false;
    };
  },
};

/** Поток событий, который наполняет тест; `close` заканчивает его. */
function channel() {
  const queue: TurnEvent[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const poke = () => {
    wake?.();
    wake = null;
  };
  return {
    push(event: TurnEvent) {
      queue.push(event);
      poke();
    },
    close() {
      closed = true;
      poke();
    },
    async *iterate(signal?: AbortSignal): AsyncGenerator<TurnEvent> {
      while (!signal?.aborted) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
}

function fakeClient(history: Record<string, unknown>[] = []) {
  const turn = channel();
  const watch = channel();
  const calls = {
    decide: [] as [string, string, WireDecision][],
    send: [] as string[],
    history: 0,
  };
  const client = {
    history: async () => {
      calls.history += 1;
      return history;
    },
    send: (_id: string, text: string, opts: { signal?: AbortSignal }) => {
      calls.send.push(text);
      return turn.iterate(opts.signal);
    },
    attach: (_id: string, opts: { signal?: AbortSignal }) => watch.iterate(opts.signal),
    decide: async (id: string, callId: string, decision: WireDecision) => {
      calls.decide.push([id, callId, decision]);
    },
    cancel: async () => {},
    runCommand: async () => ({}),
  } as unknown as LunaClient;
  return { client, calls, turn, watch };
}

/** Дать промисам и потокам дойти до конца внутри act. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

interface MountOptions {
  history?: Record<string, unknown>[];
  readOnly?: boolean;
  status?: TaskStatus | null;
}

async function mount(opts: MountOptions = {}) {
  const fake = fakeClient(opts.history);
  const links: string[] = [];
  const openExternal = async (url: string) => {
    links.push(url);
    return "opened" as const;
  };
  let session: SessionApi | null = null;
  const ui = (client: LunaClient | null, status: TaskStatus | null = opts.status ?? null) => (
    <Chat
      client={client}
      sessionId={SID}
      workdir={WORKDIR}
      readOnly={opts.readOnly ?? false}
      status={status}
      scheduler={microScheduler}
      openExternal={openExternal}
      composer={(s) => {
        session = s;
        return <span data-testid="composer-slot" />;
      }}
    />
  );
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(ui(fake.client));
  });
  await settle();
  if (view === undefined) throw new Error("render не выполнился");
  const rendered = view;
  return {
    view: rendered,
    ...fake,
    links,
    session: () => {
      if (session === null) throw new Error("нет сессии");
      return session;
    },
    rerender: async (client: LunaClient | null, status?: TaskStatus | null) => {
      await act(async () => {
        rendered.rerender(ui(client, status));
      });
      await settle();
    },
  };
}

const EDIT_REQUEST = {
  call_id: "c-edit",
  name: "edit_file",
  args: { file_path: "src/app.ts", old_string: "a\nb\nc", new_string: "a\nB\nc" },
  description: "",
  suggested_rule: "edit_file(src/**)",
};

describe("лента", () => {
  test("история: пользователь справа, Luna слева, Markdown в ответе", async () => {
    const { view } = await mount({
      history: [
        { role: "user", content: "Привет" },
        { role: "assistant", content: "**Жирно** и `код`" },
      ],
    });
    const user = view.getByText("Привет").closest(".msg");
    expect(user?.classList.contains("msg--user")).toBe(true);
    const strong = view.getByText("Жирно");
    expect(strong.tagName).toBe("STRONG");
    expect(strong.closest(".msg")?.classList.contains("msg--luna")).toBe(true);
    expect(view.getByText("код").tagName).toBe("CODE");
    expect(view.getByTestId("composer-slot")).toBeTruthy();
  });

  test("сырой HTML в ответе выводится текстом и не исполняется", async () => {
    const { view } = await mount({
      history: [{ role: "assistant", content: "смотри <img src=x onerror=alert(1)> тут" }],
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("картинка по ссылке не грузится: вместо неё ссылка", async () => {
    const { view, links } = await mount({
      history: [{ role: "assistant", content: "![схема](https://example.com/a.png)" }],
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("link")).toBeNull();
    const link = view.getByRole("link", { name: /схема/ });
    await act(async () => {
      fireEvent.click(link);
    });
    expect(links).toEqual(["https://example.com/a.png"]);
  });

  test("ссылка открывается через openExternal, окно никуда не переходит", async () => {
    const { view, links } = await mount({
      history: [{ role: "assistant", content: "См. [доки](https://example.com/docs)" }],
    });
    const link = view.getByRole("link", { name: "доки" });
    let proceeded = true;
    await act(async () => {
      // false — обработчик отменил переход
      proceeded = fireEvent.click(link);
    });
    expect(links).toEqual(["https://example.com/docs"]);
    expect(proceeded).toBe(false);
  });

  test("ответ стримится; пока нет текста — «думает» тремя точками", async () => {
    const { view, turn, session } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    await settle();
    expect(view.getByText("сделай").closest(".msg--user")).toBeTruthy();
    expect(view.getByRole("status", { name: "Luna думает" })).toBeTruthy();
    turn.push({ event: "text_delta", text: "Готово: " });
    await settle();
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
    turn.push({ event: "text_delta", text: "**всё**" });
    await settle();
    expect(view.getByText("всё").tagName).toBe("STRONG");
    turn.close();
    await settle();
  });

  test("ошибка хода — пузырь ошибки", async () => {
    const { view, turn, session } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    turn.push({ event: "error", message: "Модель недоступна", kind: "provider" });
    turn.close();
    await settle();
    const bubble = view.getByText("Модель недоступна").closest(".msg");
    expect(bubble?.classList.contains("msg--error")).toBe(true);
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
  });

  test("задача идёт без нашего хода — «думает»; закончилась — история перечитана", async () => {
    const { view, calls, client, rerender } = await mount({ status: "running" });
    expect(view.getByRole("status", { name: "Luna думает" })).toBeTruthy();
    expect(calls.history).toBe(1);
    await rerender(client, "done");
    expect(calls.history).toBe(2);
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
  });

  test("связь потеряна — лента остаётся", async () => {
    const { view, rerender } = await mount({
      history: [{ role: "assistant", content: "Старый ответ" }],
    });
    await rerender(null);
    expect(view.getByText("Старый ответ")).toBeTruthy();
  });
});

describe("шаги инструментов", () => {
  const history = [
    { role: "user", content: "почини" },
    { role: "tool", name: "read_file", args_preview: "a.ts", ok: true, detail: "10 строк" },
    { role: "tool", name: "read_file", args_preview: "b.ts", ok: true, detail: "" },
    { role: "tool", name: "read_file", args_preview: "c.ts", ok: true, detail: "" },
    { role: "tool", name: "edit_file", args_preview: "a.ts", ok: true, detail: "" },
    { role: "tool", name: "write_file", args_preview: "d.ts", ok: true, detail: "" },
    { role: "assistant", content: "Готово" },
  ];

  test("свёрнуты в строку и разворачиваются списком", async () => {
    const { view } = await mount({ history });
    const summary = view.getByText("прочитала 3 файла, изменила 2");
    expect(summary).toBeTruthy();
    const toggle = view.getByRole("button", { name: /показать шаги/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("b.ts")).toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = view.getByRole("list", { name: "Шаги" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    expect(within(list).getByText("b.ts")).toBeTruthy();
    expect(within(list).getByText("10 строк")).toBeTruthy();
    expect(toggle.textContent).toContain("скрыть шаги");
  });

  test("подпись: склонения, команды, прочее, ошибки", () => {
    const tool = (name: string, status: "ok" | "failed" | "running" = "ok") =>
      ({ kind: "tool", id: name, callId: "", name, preview: "", status, detail: "" }) as Extract<
        Item,
        { kind: "tool" }
      >;
    expect(stepsSummary([tool("read_file")])).toBe("прочитала 1 файл");
    expect(stepsSummary([tool("execute"), tool("execute")])).toBe("выполнила 2 команды");
    expect(stepsSummary([tool("grep"), tool("glob"), tool("ls")])).toBe("искала 3 раза");
    expect(stepsSummary([tool("edit_file", "failed"), tool("mcp_x")])).toBe(
      "изменила 1, ещё 1 шаг · 1 с ошибкой",
    );
    expect(stepsSummary([tool("read_file", "running")])).toBe("читает файл…");
  });

  test("длительность у живых шагов", () => {
    expect(formatDuration(320)).toBe("0,3 с");
    expect(formatDuration(1250)).toBe("1,3 с");
    const item = {
      kind: "tool",
      id: "t1",
      callId: "c1",
      name: "read_file",
      preview: "a.ts",
      status: "ok",
      detail: "",
      startedAt: 1000,
      finishedAt: 1320,
    } as const;
    const view = render(<ToolSummary items={[item]} />);
    fireEvent.click(view.getByRole("button", { name: /показать шаги/ }));
    expect(view.getByText("0,3 с")).toBeTruthy();
  });
});

describe("подтверждение", () => {
  async function withApproval(opts: MountOptions = {}) {
    const mounted = await mount(opts);
    mounted.watch.push({
      event: "approval_needed",
      value: { action_requests: [EDIT_REQUEST] },
    } as TurnEvent);
    await settle();
    return mounted;
  }

  test("карточка: фокус на «Отклонить», «Разрешить» → decide approve", async () => {
    const { view, calls } = await withApproval();
    const card = view.getByRole("group", { name: /Luna хочет изменить файл/ });
    const reject = within(card).getByRole("button", { name: "Отклонить" });
    expect(document.activeElement).toBe(reject);
    expect(within(card).getByRole("button", { name: "Всегда для папки" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Разрешить" }));
    });
    await settle();
    expect(calls.decide).toEqual([[SID, "c-edit", { type: "approve" }]]);
    expect(view.queryByRole("group", { name: /Luna хочет/ })).toBeNull();
  });

  test("«Всегда для папки» шлёт правило, «Отклонить» — reject", async () => {
    const first = await withApproval();
    await act(async () => {
      fireEvent.click(first.view.getByRole("button", { name: "Всегда для папки" }));
    });
    await settle();
    expect(first.calls.decide).toEqual([
      [SID, "c-edit", { type: "approve", always: "edit_file(src/**)" }],
    ]);
    first.view.unmount();
    const second = await withApproval();
    await act(async () => {
      fireEvent.click(second.view.getByRole("button", { name: "Отклонить" }));
    });
    await settle();
    expect(second.calls.decide).toEqual([[SID, "c-edit", { type: "reject" }]]);
  });

  test("правка показана diff-ом", async () => {
    const { view } = await withApproval();
    const diff = view.container.querySelector(".diff");
    expect(diff).not.toBeNull();
    expect(diff?.querySelector(".diff__line--add")?.textContent).toContain("B");
    expect(diff?.querySelector(".diff__line--del")?.textContent).toContain("b");
  });

  test("связь потеряна — кнопки недоступны", async () => {
    const { view, rerender } = await withApproval();
    await rerender(null);
    const allow = view.getByRole("button", { name: "Разрешить" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
  });

  test("только чтение — без кнопок решения", async () => {
    const { view } = await withApproval({ readOnly: true });
    expect(view.queryByRole("button", { name: "Разрешить" })).toBeNull();
  });
});

describe("diff и Markdown", () => {
  test("построчный diff: контекст, удалено, добавлено", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc").map((l) => [l.kind, l.text])).toEqual([
      ["ctx", "a"],
      ["del", "b"],
      ["add", "B"],
      ["ctx", "c"],
    ]);
    expect(diffLines("", "x\ny").map((l) => l.kind)).toEqual(["add", "add"]);
  });

  test("DiffView: счётчики и роли строк", () => {
    const view = render(<DiffView path="a.ts" lines={diffLines("a\nb", "a\nc\nd")} />);
    expect(view.getByText("+2")).toBeTruthy();
    expect(view.getByText("−1")).toBeTruthy();
    expect(view.container.querySelectorAll(".diff__line--add")).toHaveLength(2);
  });

  test("ссылка javascript: не становится ссылкой", () => {
    const view = render(<Markdown text="[x](javascript:alert(1))" onLink={() => {}} />);
    expect(view.queryByRole("link")).toBeNull();
    expect(view.getByText("x")).toBeTruthy();
  });
});
