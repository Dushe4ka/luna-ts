/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { CanvasDoc, Material, TurnEvent } from "@luna/protocol";
import type { SendTurnOptions } from "@luna/react";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { linkedCanvases } from "../../src/renderer/src/canvas/CanvasLinks.tsx";
import { CanvasContext, type CanvasContextValue } from "../../src/renderer/src/canvas/context.ts";
import { Bubble } from "../../src/renderer/src/components/Bubble.tsx";
import { Composer } from "../../src/renderer/src/components/Composer.tsx";
import { MaterialsPanel } from "../../src/renderer/src/components/MaterialsPanel.tsx";
import type { SessionApi } from "../../src/renderer/src/state/session.ts";
import { useSessionCache } from "../../src/renderer/src/state/session-cache.ts";
import { Chat } from "../../src/renderer/src/views/Chat.tsx";
import { withDom } from "./setup.ts";

withDom();

const sessionId = "canvas-chat";
const first: CanvasDoc = {
  id: "a",
  title: "Обзор квартир",
  format: "markdown",
  version: 1,
  content: "",
  changes: [],
  turnId: "turn",
};
const second: CanvasDoc = { ...first, id: "b-2", title: "Расчёты", format: "code" };
const suffix = "\n\n[Холст Luna · id=a · диапазон [1,2)]";

function context(patch: Partial<CanvasContextValue> = {}): CanvasContextValue {
  return {
    sessionId,
    docs: [second, first],
    active: first,
    busy: false,
    create() {},
    open() {},
    refresh() {},
    prepare: async (text) => text + suffix,
    ...patch,
  };
}

test("маркер важнее turnId, чужие и ошибочные инструменты не создают карточек", () => {
  const step = {
    kind: "tool",
    id: "tool",
    callId: "repeat",
    status: "ok",
    preview: "",
    name: "canvas",
    turnId: "turn",
    detail: "[canvas:a]",
  } as const;
  const docs = context().docs;
  expect(linkedCanvases([step], docs)).toEqual([first]);
  expect(linkedCanvases([{ ...step, detail: "[canvas:missing]" }], docs)).toEqual([]);
  expect(linkedCanvases([{ ...step, detail: "" }], docs)).toEqual(docs);
  expect(
    linkedCanvases(
      [
        { ...step, name: "read_file" },
        { ...step, status: "failed" },
      ],
      docs,
    ),
  ).toEqual([]);
  expect(linkedCanvases([{ ...step, detail: "[canvas:a] [canvas:b-2] [canvas:a]" }], docs)).toEqual(
    [first, second],
  );
});

function Harness({
  client,
  canvas,
  capture,
}: {
  client: LunaClient;
  canvas: CanvasContextValue;
  capture: (session: SessionApi) => void;
}) {
  const cache = useSessionCache(client);
  return (
    <CanvasContext.Provider value={canvas}>
      <Chat
        sessionId={sessionId}
        workdir="/task"
        client={client}
        cache={cache}
        readOnly={false}
        status={null}
        openExternal={async () => "opened"}
        composer={(value) => {
          capture(value);
          return null;
        }}
      />
    </CanvasContext.Provider>
  );
}

test("чат не открывает историю, обновляет при результате и завершении только хода с canvas", async () => {
  const opened: string[] = [];
  const refreshes: boolean[] = [];
  const canvas = context({
    open: (id) => opened.push(id),
    refresh: (auto) => refreshes.push(auto),
  });
  let release = () => {};
  const end = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = {
    history: async () => [
      { role: "tool", call_id: "repeat", name: "canvas", detail: "[canvas:a]", ok: true },
      { role: "assistant", content: "Обзор готов" },
    ],
    async *attach() {},
    async *send(_: string, text: string): AsyncGenerator<TurnEvent> {
      if (text === "Расчёты") {
        yield {
          event: "tool_started",
          name: "canvas",
          args: {},
          args_preview: "",
          call_id: "repeat",
        };
        yield {
          event: "tool_finished",
          name: "canvas",
          ok: true,
          duration: 0.1,
          detail: "[canvas:b-2]",
          call_id: "repeat",
        };
        await end;
      }
      yield { event: "text_delta", text: "Ответ" };
    },
  } as unknown as LunaClient;
  let session: SessionApi;
  const view = render(
    <Harness
      client={client}
      canvas={canvas}
      capture={(value) => {
        session = value;
      }}
    />,
  );
  await waitFor(() => expect(session.live).toBe(true));
  await act(async () => {
    await session.reloadHistory?.();
  });
  expect(refreshes).toEqual([]);
  let finish: Promise<unknown> | undefined;
  await act(async () => {
    finish = session.send("Расчёты");
  });
  await waitFor(() => expect(refreshes).toEqual([true]));
  const buttons = view.getAllByRole("button", { name: /Открыть холст/ });
  expect(buttons.map((b) => b.textContent)).toEqual(["Обзор квартирОткрыт", "Расчёты"]);
  for (const b of buttons) fireEvent.click(b);
  expect(opened).toEqual(["a", "b-2"]);
  await act(async () => {
    release();
    await finish;
  });
  await waitFor(() => expect(refreshes).toEqual([true, true]));
  await act(async () => {
    await session.send("Обычный вопрос");
  });
  await waitFor(() => expect(view.getAllByText("Ответ")).toHaveLength(2));
  expect(refreshes).toEqual([true, true]);
});

test("в материалах все холсты своей задачи открываются рядом с файлами", async () => {
  const opened: string[] = [];
  const client = {
    listMaterials: async () => ({ draft: [], inputs: [], results: [] }),
  } as unknown as LunaClient;
  const panel = (id: string) => (
    <CanvasContext.Provider value={context({ open: (id) => opened.push(id) })}>
      <MaterialsPanel bridge={{}} sessionId={id} client={client} status={null} />
    </CanvasContext.Provider>
  );
  const view = render(panel(sessionId));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Материалы" }));
  });
  const region = within(view.getByRole("region", { name: "Холсты" }));
  for (const button of region.getAllByRole("button")) fireEvent.click(button);
  expect(opened).toEqual(["b-2", "a"]);
  expect(view.getByRole("region", { name: "От Luna" })).toBeTruthy();
  await act(async () => view.rerender(panel("other")));
  expect(view.queryByRole("region", { name: "Холсты" })).toBeNull();
});

test("сворачивается только последняя однострочная инструкция пользователя", () => {
  const bubble = (text: string) => (
    <Bubble item={{ kind: "user", id: "u", text }} onLink={() => {}} />
  );
  const view = render(bubble(`Сократи${suffix}`));
  expect(view.getByText("Сократи")).toBeTruthy();
  expect(view.getByText("Холст Luna").closest("details")?.open).toBe(false);
  for (const raw of [`Оставь${suffix} как есть`, "Оставь\n\n[Холст Luna · одна\nстрока]"]) {
    view.rerender(bubble(raw));
    expect(view.container.querySelector(".msg__text")?.textContent).toBe(raw);
  }
});

async function composer(
  canvas: CanvasContextValue,
  draft: Material[] = [],
  send?: SessionApi["send"],
) {
  const sent: [string, SendTurnOptions | undefined][] = [];
  const client = {
    state: async () => ({}),
    commands: async () => [],
    listMaterials: async () => ({ inputs: [], results: [], draft }),
  } as unknown as LunaClient;
  const session: SessionApi = {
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
    live: true,
    cancel: async () => {},
    decide: async () => {},
    send: async (message, opts) => {
      sent.push([message, opts]);
      if (send) return send(message, opts);
      return { status: "accepted", materialIds: opts?.materialIds ?? [] };
    },
  };
  const tree = (value: CanvasContextValue) => (
    <CanvasContext.Provider value={value}>
      <Composer
        session={session}
        client={client}
        sessionId={sessionId}
        workdir="/task"
        listFiles={async () => []}
        status={null}
        readOnly={false}
      />
    </CanvasContext.Provider>
  );
  const view = render(tree(canvas));
  await act(async () => {});
  const input = view.getByRole("combobox") as HTMLTextAreaElement;
  const type = (value: string) => {
    input.focus();
    fireEvent.change(input, { target: { value } });
    fireEvent.keyUp(input, { key: "Unidentified" });
  };
  const enter = () => fireEvent.keyDown(input, { key: "Enter" });
  return {
    view,
    input,
    type,
    enter,
    sent,
    update: (value: CanvasContextValue) => view.rerender(tree(value)),
  };
}

test("плюс сохраняет выбор файлов, создаёт пустой холст и закрывается по Escape", async () => {
  let created = 0;
  const { view } = await composer(
    context({
      active: null,
      create: () => {
        created++;
      },
    }),
  );
  const plus = view.getByRole("button", { name: "Добавить файлы или холст" });
  fireEvent.click(plus);
  const files = view.getByRole("menuitem", { name: "Добавить файлы" });
  expect(document.activeElement).toBe(files);
  fireEvent.keyDown(files, { key: "ArrowDown" });
  const create = view.getByRole("menuitem", { name: /Создать пустой холст/ });
  expect(document.activeElement === create).toBe(true);
  fireEvent.keyDown(create, { key: "Escape" });
  expect(document.activeElement).toBe(plus);
  expect(view.queryByRole("menu")).toBeNull();
  fireEvent.click(plus);
  fireEvent.click(view.getByRole("menuitem", { name: /Создать пустой холст/ }));
  expect(created).toBe(1);
  let picked = 0;
  view.container.querySelector('input[type="file"]')?.addEventListener("click", () => {
    picked++;
  });
  fireEvent.click(plus);
  fireEvent.click(view.getByRole("menuitem", { name: "Добавить файлы" }));
  expect(picked).toBe(1);
});

test("prepare вызывается один раз, при отключении обычный текст уходит без маркеров", async () => {
  let count = 0;
  let resume = () => {};
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const { view, input, type, enter, sent } = await composer(
    context({
      prepare: async (text) => {
        count++;
        await wait;
        return text + suffix;
      },
    }),
  );
  type("Сократи");
  enter();
  enter();
  expect(sent).toEqual([]);
  expect(input.value).toBe("Сократи");
  await act(async () => {
    resume();
  });
  expect(sent).toEqual([[`Сократи${suffix}`, undefined]]);
  expect(input.value).toBe("");
  const button = view.getByRole("button", { name: /Адресовать запрос холсту/ });
  fireEvent.click(button);
  expect(button.getAttribute("aria-pressed")).toBe("false");
  type("Обычный текст");
  enter();
  expect(sent[1]).toEqual(["Обычный текст", undefined]);
  expect(count).toBe(1);
});

test("сбой prepare сохраняет черновик с файлом, повтор отправляет оба", async () => {
  const material: Material = {
    id: "input",
    sessionId,
    kind: "input",
    displayName: "Расчёты.csv",
    mediaType: "text/csv",
    byteSize: 120,
    createdAt: 1,
    status: "ready",
  };
  let fail = true;
  const { view, input, type, enter, sent } = await composer(
    context({
      prepare: async (text) => {
        if (fail) throw Error("Сначала сохраните холст.");
        return text + suffix;
      },
    }),
    [material],
  );
  type("Сравни");
  await act(async () => {
    enter();
  });
  expect(view.getByText("Сначала сохраните холст.")).toBeTruthy();
  expect(input.value).toBe("Сравни");
  expect(sent).toEqual([]);
  fail = false;
  await act(async () => {
    enter();
  });
  expect(sent[0]?.[0]).toBe(`Сравни${suffix}`);
  expect(sent[0]?.[1]?.materialIds).toEqual(["input"]);
  expect(input.value).toBe("");
});

test("смена активного документа во время prepare не отправляет запрос предыдущему", async () => {
  let resolve = (_message: string) => {};
  const pending = new Promise<string>((done) => {
    resolve = done;
  });
  const { type, enter, update, input, sent } = await composer(context({ prepare: () => pending }));
  type("Дополни");
  enter();
  update(context({ active: second }));
  await act(async () => {
    resolve(`Дополни${suffix}`);
  });
  expect(sent).toEqual([]);
  expect(input.value).toBe("Дополни");
});

test("при исключении отправки возвращается текст без служебной строки", async () => {
  const { type, enter, input, view } = await composer(context(), [], async () => {
    throw Error("offline");
  });
  type("Обнови расчёты");
  await act(async () => {
    enter();
  });
  expect(view.getByText(/Не удалось отправить сообщение/)).toBeTruthy();
  expect(input.value).toBe("Обнови расчёты");
});
