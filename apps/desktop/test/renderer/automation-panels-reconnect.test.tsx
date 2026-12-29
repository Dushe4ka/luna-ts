/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { AutomationsClient, ServerError } from "@luna/client";
import type { AutomationDraft } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render } from "@testing-library/react";
import { Debugger } from "../../src/renderer/src/views/automation/Debugger.tsx";
import { TableManager } from "../../src/renderer/src/views/automation/TableManager.tsx";
import { withDom } from "./setup.ts";

withDom();

const draft: AutomationDraft = {
  sessionId: "s",
  automationId: "a",
  draftId: "d",
  title: "Заказы",
  revision: 3,
  definitionRevision: 4,
  baseVersion: 2,
  updatedAt: 0,
  content: {
    schemaVersion: 1,
    settings: {},
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [{ nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} }],
      edges: [],
    },
  },
};

const revision = "11111111-1111-4111-8111-111111111111";
const fields = "Поля примера в JSON без секретов";
const example = '{"order":42}';

async function fixture(pending?: "step" | "resume" | "exit") {
  let end = Promise.withResolvers<"eof" | "reset">();
  let status = 200;
  const commands: Record<string, unknown>[] = [];
  const definition = {
    sessionId: "s",
    automationId: "a",
    draftId: "d",
    title: draft.title,
    state: "active",
    revision: 4,
    currentVersion: 2,
    createdAt: 0,
    updatedAt: 0,
  };
  const client = {
    automations: (sessionId: string) =>
      new AutomationsClient(sessionId, {
        async request(_method, path, { body }, signal) {
          if (path.endsWith("/automations")) {
            if (status !== 200) throw new ServerError("Нет доступа", { status });
            return { seq: 1, items: [{ ...definition, sessionId }] };
          }
          if (path.endsWith("/a"))
            return {
              definition: { ...definition, sessionId },
              draft: { ...draft, sessionId },
              published: draft.content,
            };
          if (path.endsWith("/runs")) return { runs: [] };
          if (!body) throw Error(path);
          commands.push(body);
          if (path.endsWith("/tables"))
            return {
              tables: [{ name: "Заказы", count: 1, revision }],
              rows: [{ key: "заказ", value: "Исходное", revision }],
              next: null,
            };
          if (path.endsWith("/debug")) {
            if (pending && commands.length === 2 && body.action === pending)
              await new Promise<never>((_, reject) =>
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
              );
            if (body.action === "run") return { id: "trial", status: "ok", steps: [] };
            return { id: "trial", status: "paused", next: "start", steps: [] };
          }
          throw Error(path);
        },
        async *stream(_path, _after, signal, onOpen) {
          const stream = end;
          signal?.addEventListener("abort", () => stream.resolve("eof"), { once: true });
          onOpen?.();
          if ((await stream.promise) === "reset")
            yield { seq: 1, automationId: "all", kind: "reset" };
        },
      }),
  };
  const store = new AutomationsStore({
    client,
    sessionId: "s",
    delay: (_, signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
  });
  await store.select("a");
  const debugFor = (sessionId: string) => (
    <Debugger
      store={store}
      draft={{ ...draft, sessionId }}
      selectedId="start"
      path={[]}
      apply={() => false}
    />
  );
  return {
    store,
    commands,
    definition,
    debug: debugFor("s"),
    debugFor,
    table: <TableManager store={store} table="Заказы" />,
    async interrupt(kind: "eof" | "reset" = "eof") {
      if (kind === "reset") status = 503;
      await act(async () => end.resolve(kind));
      end = Promise.withResolvers<"eof" | "reset">();
      expect(store.getSnapshot().connectionLost).toBe(kind === "eof");
      expect(store.getSnapshot().enabled).toBe(false);
    },
    async reconnect(code = 200) {
      status = code;
      await act(async () => store.sync());
      expect(store.getSnapshot().enabled).toBe(code === 200);
    },
  };
}

test("EOF сохраняет поле и фокус записи без повторного чтения и записи таблицы", async () => {
  const { table, interrupt, reconnect, commands } = await fixture();
  const ui = render(table);
  fireEvent.click(await ui.findByRole("button", { name: "Изменить запись заказ" }));
  const input = ui.getByLabelText("Значение") as HTMLTextAreaElement;
  input.focus();
  fireEvent.input(input, { target: { value: "Правка" } });
  fireEvent.keyUp(input, { key: "а" });
  await interrupt();
  expect(input.isConnected && document.activeElement === input).toBe(true);
  expect(ui.getByText("Сохранить").hasAttribute("disabled")).toBe(true);
  await reconnect();
  expect(ui.getByLabelText("Значение") === input && document.activeElement === input).toBe(true);
  expect(input.value).toBe("Правка");
  expect(commands).toEqual([expect.objectContaining({ operation: "list" })]);
  await act(async () => {
    fireEvent.click(ui.getByText("Сохранить"));
  });
  expect(ui.getByText("Запись сохранена.")).toBeTruthy();
  expect(commands[1]).toEqual({
    operation: "upsert",
    table: "Заказы",
    key: "заказ",
    value: "Правка",
    expectedRevision: revision,
  });
});

test("выдача первого ID при обрыве не заменяет форму таблицы", async () => {
  const { table, store, interrupt, reconnect } = await fixture();
  await store.select(null);
  const ui = render(table);
  fireEvent.click(await ui.findByRole("button", { name: "Изменить запись заказ" }));
  const input = ui.getByLabelText("Значение") as HTMLTextAreaElement;
  input.focus();
  fireEvent.input(input, { target: { value: "Правка" } });
  fireEvent.keyUp(input, { key: "а" });
  await interrupt();
  await act(async () => store.select("a", { adoptCreated: true }));
  expect(input.isConnected).toBe(true);
  await reconnect();
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe("Правка");
  await act(async () => store.select(null));
  expect(input.isConnected).toBe(false);
});

test("EOF сохраняет ввод опубликованной версии только до смены версии", async () => {
  const { debug, interrupt, reconnect, commands, definition } = await fixture();
  const ui = render(debug);
  fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
  const input = ui.getByLabelText(fields) as HTMLTextAreaElement;
  input.focus();
  fireEvent.input(input, { target: { value: example } });
  await interrupt();
  expect(input.isConnected && document.activeElement === input).toBe(true);
  expect(ui.getByText("Пройти схему").hasAttribute("disabled")).toBe(true);
  await reconnect();
  expect(ui.getByLabelText(fields) === input && document.activeElement === input).toBe(true);
  expect(input.value).toBe(example);
  expect((ui.getByLabelText("Версия для пробы") as HTMLSelectElement).value).toBe("live");
  await interrupt();
  definition.currentVersion++;
  definition.revision++;
  await reconnect();
  expect(input.isConnected).toBe(false);
  expect((ui.getByLabelText(fields) as HTMLTextAreaElement).value).toBe("{}");
  expect(commands).toEqual([]);
});

for (const [action, label] of [
  ["resume", "Продолжить"],
  ["step", "Шаг"],
  ["exit", "Закрыть пробу"],
] as const) {
  test(`EOF во время ${action} сохраняет пробу и сообщает о неподтверждённом результате`, async () => {
    const { debug, interrupt, reconnect, commands } = await fixture(action);
    const ui = render(debug);
    fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
    const completed = action === "exit";
    fireEvent.click(ui.getByText(completed ? "Пройти схему" : "Шаг"));
    const status = await ui.findByText(completed ? /Проба завершена/ : /Пауза перед шагом/);
    fireEvent.click(ui.getByText(label));
    const sent = [completed ? "run" : "step", action];
    expect(commands.map((cmd) => cmd.action)).toEqual(sent);
    await interrupt();
    expect(commands.map((cmd) => cmd.action)).toEqual(sent);
    expect(status.isConnected).toBe(true);
    await reconnect();
    expect(status.isConnected).toBe(true);
    expect(ui.getByRole("alert").textContent).toContain("не подтверждён");
    expect(commands.map((cmd) => cmd.action)).toEqual(sent);
    if (completed) {
      ui.unmount();
      expect(commands.map((cmd) => cmd.action)).toEqual(sent);
    }
  });
}

test("EOF не завершает приостановленную пробу публикации и не запускает её заново", async () => {
  const { debug, interrupt, reconnect, commands } = await fixture();
  const ui = render(debug);
  fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
  fireEvent.click(ui.getByText("Шаг"));
  const resume = await ui.findByText("Продолжить");
  await interrupt();
  expect(commands).toHaveLength(1);
  expect(resume.hasAttribute("disabled")).toBe(true);
  await reconnect();
  expect(ui.getByText("Продолжить") === resume).toBe(true);
  expect(commands).toHaveLength(1);
  await act(async () => {
    fireEvent.click(resume);
  });
  expect(commands[1]).toEqual({ action: "resume", version: 2, id: "trial", breakpoints: [] });
  ui.unmount();
  expect(commands[2]).toEqual({ action: "exit", version: 2, id: "trial" });
});

for (const focus of ["поиск", "редактор"] as const) {
  test(`Восстановление таблицы сохраняет ввод поиска и фокус · ${focus}`, async () => {
    const { table, interrupt, reconnect } = await fixture();
    const ui = render(
      <>
        <input aria-label="Соседнее поле" />
        {table}
      </>,
    );
    await ui.findByRole("button", { name: "Изменить запись заказ" });
    const search = ui.getByLabelText("Поиск по ключу") as HTMLInputElement;
    search.focus();
    fireEvent.input(search, { target: { value: "мой заказ" } });
    fireEvent.keyUp(search, { key: "з" });
    const target = focus === "поиск" ? search : ui.getByLabelText("Соседнее поле");
    target.focus();
    await interrupt();
    expect(document.activeElement === target).toBe(true);
    await reconnect();
    expect(document.activeElement === target).toBe(true);
    expect(ui.getByLabelText("Поиск по ключу") === search).toBe(true);
    expect(search.value).toBe("мой заказ");
  });
}

test("Во время EOF список таблицы скрыт, заново открыть пробу нельзя", async () => {
  const { table, debug, commands, interrupt, reconnect } = await fixture();
  const ui = render(table);
  const row = await ui.findByRole("button", { name: "Изменить запись заказ" });
  await interrupt();
  expect(row.isConnected).toBe(false);
  ui.rerender(
    <>
      {table}
      {debug}
    </>,
  );
  expect(ui.queryByLabelText(fields)).toBeNull();
  expect(commands).toHaveLength(1);
  await reconnect();
  expect(ui.getByLabelText(fields)).toBeTruthy();
});

for (const reason of ["reset", "403", "смене сессии", "смене сценария"] as const) {
  test(`Панели скрывают локальные правки при ${reason}`, async () => {
    const { store, debug, debugFor, table, interrupt, reconnect } = await fixture();
    const ui = render(
      <>
        {table}
        {debug}
      </>,
    );
    fireEvent.click(await ui.findByRole("button", { name: "Изменить запись заказ" }));
    fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
    fireEvent.input(ui.getByLabelText(fields), { target: { value: example } });
    if (reason === "reset") await interrupt("reset");
    else {
      await interrupt();
      if (reason === "403") await reconnect(403);
      else if (reason === "смене сессии") await act(async () => store.setSession("other"));
      else await act(async () => store.select(null));
    }
    expect(ui.queryByLabelText("Значение")).toBeNull();
    expect(ui.queryByLabelText(fields)).toBeNull();
    if (reason === "смене сессии") {
      await act(async () => store.select("a"));
      await act(async () => {
        ui.rerender(
          <>
            {table}
            {debugFor("other")}
          </>,
        );
      });
      expect((ui.getByLabelText("Версия для пробы") as HTMLSelectElement).value).toBe("draft");
      expect((ui.getByLabelText(fields) as HTMLTextAreaElement).value).toBe("{}");
    }
  });
}
