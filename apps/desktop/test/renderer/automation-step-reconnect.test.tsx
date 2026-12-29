/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { AutomationsClient, ServerError } from "@luna/client";
import type { AutomationNode } from "@luna/protocol";
import { AutomationsStore, useAutomations } from "@luna/react";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { ChatPicker, StepOptions } from "../../src/renderer/src/views/automation/StepOptions.tsx";
import { withDom } from "./setup.ts";

withDom();

const url = `http://127.0.0.1:4321/in/${"a".repeat(43)}`;

async function fixture(type: "form" | "webhook" | "notify" | "request", first?: Promise<void>) {
  const published = type === "form" || type === "webhook";
  const node: AutomationNode = {
    nodeId: "step",
    type,
    version: 1,
    config: type === "request" ? { ref: "" } : {},
    inputs: {},
  };
  const calls: string[] = [];
  const server = { intakeEnabled: true, pending: first };
  let end = Promise.withResolvers<void>();
  let open: (() => void) | undefined;
  const store = new AutomationsStore({
    sessionId: "auto_local",
    initialId: published ? "a" : null,
    delay: (_, signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    client: {
      automations: (sessionId) => {
        const definition = {
          sessionId,
          automationId: "a",
          draftId: null,
          title: "Заказы",
          state: "active",
          revision: 1,
          currentVersion: 1,
          createdAt: 0,
          updatedAt: 0,
        };
        return new AutomationsClient(sessionId, {
          async request(method, path, { body }) {
            if (path.endsWith("/automations"))
              return { seq: 1, items: published ? [definition] : [] };
            if (path.endsWith("/a"))
              return {
                definition,
                draft: null,
                published: {
                  schemaVersion: 1,
                  graph: { nodes: [node], edges: [] },
                  settings: {},
                  dependencies: [],
                  permissions: [],
                },
              };
            if (path.endsWith("/runs")) return { runs: [] };
            calls.push(String(body?.action ?? path.split("/").at(-1)));
            const { pending } = server;
            server.pending = undefined;
            await pending;
            if (method === "POST" && path.endsWith("/a/intake/step") && body?.version === 1) {
              if (body.action === "status") return { enabled: server.intakeEnabled };
              server.intakeEnabled = body.action === "rotate";
              return server.intakeEnabled ? { enabled: true, url } : { enabled: false };
            }
            if (method === "GET" && path.endsWith("/recipients"))
              return {
                items: [{ title: "Работа", recipient: { kind: "recipient", ref: "chat_1_work" } }],
              };
            if (method === "GET" && path.endsWith("/http-connections"))
              return { items: [{ id: "orders", revision: "v1", label: "Склад" }] };
            throw Error(path);
          },
          async *stream(_path, _after, signal, onOpen) {
            const stream = end;
            open = onOpen;
            signal?.addEventListener("abort", () => stream.resolve(), { once: true });
            await stream.promise;
          },
        });
      },
    },
  });
  // Редактор уже подписан, даже когда настройки шага ещё не открыты.
  renderHook(() => useAutomations(store));
  const sync = () => act(async () => store.sync());
  await sync();
  expect(store.getSnapshot().enabled).toBe(true);
  const ctx = { store, automationId: published ? "a" : "", version: 1, published };
  const change = () => calls.push("change");
  return {
    calls,
    server,
    sync,
    step:
      type === "notify" ? (
        <ChatPicker node={node} store={store} change={change} />
      ) : (
        <StepOptions node={node} ctx={ctx} change={change} />
      ),
    async interrupt() {
      await act(async () => end.resolve());
      end = Promise.withResolvers<void>();
      expect(store.getSnapshot().connectionLost).toBe(true);
    },
    async reconnect() {
      await sync();
      expect(store.getSnapshot().enabled).toBe(false);
      const beforeOpen = [...calls];
      await act(async () => open?.());
      expect(store.getSnapshot().enabled).toBe(true);
      return beforeOpen;
    },
  };
}

for (const type of ["form", "webhook"] as const) {
  test(`${type} открыт при EOF · до status адрес заблокирован, замена требует подтверждения`, async () => {
    const status = Promise.withResolvers<void>();
    const { step, calls, interrupt, reconnect, sync } = await fixture(type, status.promise);
    await interrupt();
    const ui = render(step);
    expect(await reconnect()).toEqual([]);
    const create = ui.getByRole("button", { name: "Создать адрес" });
    await act(async () => {
      fireEvent.click(create);
    });
    expect(calls).toEqual(["status"]);
    expect(create.hasAttribute("disabled")).toBe(true);
    await act(async () => status.resolve());
    expect(ui.queryByRole("alert")).toBeNull();
    fireEvent.click(ui.getByText("Получить новый адрес"));
    await sync();
    expect(calls).toEqual(["status"]);
    await act(async () => {
      fireEvent.click(ui.getByText("Заменить адрес"));
    });
    expect(calls).toEqual(["status", "rotate"]);
  });
}

test("во время EOF другой клиент создал адрес · прежний status не разрешает rotate", async () => {
  const { step, server, calls, interrupt, reconnect, sync } = await fixture("form");
  server.intakeEnabled = false;
  const ui = render(step);
  await sync();
  expect(ui.getByText("Создать адрес").hasAttribute("disabled")).toBe(false);
  await interrupt();
  server.intakeEnabled = true;
  const status = Promise.withResolvers<void>();
  server.pending = status.promise;
  expect(await reconnect()).toEqual(["status"]);
  const create = ui.getByText("Создать адрес");
  await act(async () => {
    fireEvent.click(create);
  });
  expect(calls).toEqual(["status", "status"]);
  expect(create.hasAttribute("disabled")).toBe(true);
  await act(async () => status.resolve());
  fireEvent.click(ui.getByText("Получить новый адрес"));
  expect(ui.getByText("Заменить адрес")).toBeTruthy();
  expect(calls).toEqual(["status", "status"]);
});

test("EOF сбрасывает подтверждение замены и сохраняет выданный один раз адрес", async () => {
  const { step, server, calls, interrupt, reconnect, sync } = await fixture("webhook");
  server.intakeEnabled = false;
  const ui = render(step);
  await sync();
  await act(async () => {
    fireEvent.click(ui.getByText("Создать адрес"));
  });
  expect(ui.getByDisplayValue(url)).toBeTruthy();
  fireEvent.click(ui.getByText("Получить новый адрес"));
  expect(ui.getByText("Заменить адрес")).toBeTruthy();
  await interrupt();
  expect(ui.queryByText("Заменить адрес") === null).toBe(true);
  expect(ui.getByDisplayValue(url)).toBeTruthy();
  expect(await reconnect()).toEqual(["status", "rotate"]);
  expect(ui.getByDisplayValue(url)).toBeTruthy();
  fireEvent.click(ui.getByText("Получить новый адрес"));
  expect(ui.getByText("Заменить адрес")).toBeTruthy();
  expect(calls).toEqual(["status", "rotate", "status"]);
});

test("ответ rotate после EOF сохраняет URL, но не заменяет повторный status", async () => {
  const { step, server, calls, interrupt, reconnect, sync } = await fixture("form");
  server.intakeEnabled = false;
  const ui = render(step);
  await sync();
  const rotate = Promise.withResolvers<void>();
  server.pending = rotate.promise;
  fireEvent.click(ui.getByText("Создать адрес"));
  await interrupt();
  await reconnect();
  expect(calls).toEqual(["status", "rotate"]);
  await act(async () => rotate.resolve());
  expect(calls).toEqual(["status", "rotate", "status"]);
  expect(ui.getByDisplayValue(url)).toBeTruthy();
  expect(ui.getByText("Получить новый адрес").hasAttribute("disabled")).toBe(false);
});

for (const code of [404, 409]) {
  test(`status ${code} · обновление снимка не повторяет проверку и не разрешает rotate`, async () => {
    const status = Promise.withResolvers<void>();
    const { step, calls, sync } = await fixture("form", status.promise);
    const ui = render(step);
    await act(async () => status.reject(new ServerError("Ошибка", { status: code })));
    await sync();
    expect(ui.getByRole("alert").textContent).toContain("Не удалось проверить адрес");
    await act(async () => {
      fireEvent.click(ui.getByText("Создать адрес"));
    });
    expect(calls).toEqual(["status"]);
  });
}

for (const [type, method, option] of [
  ["notify", "recipients", "Работа"],
  ["request", "http-connections", "Склад"],
] as const) {
  test(`${type} · прерванный список загружается один раз после открытия SSE`, async () => {
    const pending = Promise.withResolvers<void>();
    const { step, calls, interrupt, reconnect, sync } = await fixture(type, pending.promise);
    const ui = render(step);
    expect(calls).toEqual([method]);
    await interrupt();
    await act(async () => pending.resolve());
    expect(await reconnect()).toEqual([method]);
    expect(calls).toEqual([method, method]);
    expect(ui.getByRole("option", { name: option })).toBeTruthy();
    expect(ui.queryByRole("alert")).toBeNull();
    await sync();
    expect(calls).toEqual([method, method]);
  });
}
