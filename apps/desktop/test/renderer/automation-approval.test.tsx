/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { type AutomationNode, type StepApproval, stepApprovalTicket } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render } from "@testing-library/react";
import { ApprovalInbox } from "../../src/renderer/src/views/automation/ApprovalInbox.tsx";
import { ApprovalSettings } from "../../src/renderer/src/views/automation/ApprovalSettings.tsx";
import { withDom } from "./setup.ts";

withDom();

test("параметры шага сохраняют входы и разрешают запрос обязательного поля", () => {
  const initial: AutomationNode = {
    nodeId: "ask",
    type: "approval",
    version: 1,
    config: {},
    inputs: { сумма: { kind: "literal", value: 12 } },
  };
  let current = initial;
  function change(next: AutomationNode) {
    current = next;
    ui.rerender(<ApprovalSettings node={next} change={change} />);
  }
  const ui = render(<ApprovalSettings node={initial} change={change} />);
  fireEvent.input(ui.getByLabelText("Вопрос"), { target: { value: "Проверить договор?" } });
  fireEvent.input(ui.getByLabelText("Срок ожидания в секундах"), { target: { value: "120" } });
  fireEvent.click(ui.getByLabelText("Разрешить ответ в Telegram"));
  fireEvent.click(ui.getByLabelText("Можно изменить"));
  fireEvent.input(ui.getByLabelText("Имя нового поля"), { target: { value: "сумма" } });
  fireEvent.click(ui.getByText("Добавить поле"));
  expect(ui.getByRole("alert").textContent).toContain("уже есть");
  fireEvent.input(ui.getByLabelText("Имя нового поля"), { target: { value: "ответ" } });
  fireEvent.change(ui.getByLabelText("Тип нового поля"), { target: { value: "boolean" } });
  fireEvent.click(ui.getByText("Добавить поле"));
  fireEvent.change(ui.getByLabelText("Ответ в пробе"), { target: { value: "timeout" } });
  expect(current.inputs).toEqual(initial.inputs);
  expect(current.config).toEqual({
    seconds: 120,
    prompt: "Проверить договор?",
    telegram: true,
    preview: "timeout",
    fields: [
      { name: "сумма", type: "number", editable: false },
      { name: "ответ", type: "boolean", editable: true },
    ],
  });
  fireEvent.click(ui.getByLabelText("Удалить поле ответ"));
  expect(current.config.fields).toHaveLength(1);
});

async function fixture() {
  const request: StepApproval = {
    sessionId: "s",
    automationId: "a",
    requestId: crypto.randomUUID(),
    nodeId: "check",
    runId: "r",
    stepId: "step",
    version: 1,
    revision: 2,
    expiresAt: Date.now() + 60000,
    prompt: "Проверить счёт?",
    fields: [
      { name: "заказ", type: "string", editable: false, value: "А-7" },
      { name: "сумма", type: "number", editable: true, value: 720 },
      { name: "проверен", type: "boolean", editable: true, value: null },
    ],
  };
  const writes: unknown[] = [];
  let seq = 1;
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const definition = {
        sessionId: "s",
        automationId: "a",
        title: "Счета",
        revision: 2,
        currentVersion: 1,
        state: "active",
        draftId: null,
        createdAt: 1,
        updatedAt: 2,
      };
      if (path.endsWith("/automations")) return Response.json({ seq, items: [definition] });
      if (path.endsWith("/events")) return new Response(new ReadableStream<Uint8Array>());
      if (path.endsWith("/a"))
        return Response.json({
          definition,
          draft: null,
          published: {
            schemaVersion: 1,
            settings: {},
            permissions: [],
            dependencies: [],
            graph: {
              nodes: [{ nodeId: "check", type: "approval", version: 1, config: {}, inputs: {} }],
              edges: [],
            },
          },
        });
      if (path.endsWith("/runs"))
        return Response.json({
          runs: [
            {
              automationId: "a",
              runId: "r",
              version: 1,
              startedAt: 3,
              finishedAt: null,
              status: "waiting",
            },
          ],
        });
      if (path.endsWith("/a/step-approvals")) {
        if (init.method === "POST") {
          writes.push(JSON.parse(String(init.body)));
          seq++;
          return Response.json({ ok: true, requestId: request.requestId });
        }
        return Response.json({ items: writes.length ? [] : [request] });
      }
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.select("a");
  const ui = render(<ApprovalInbox store={store} automationId="a" />);
  fireEvent.click(await ui.findByText(/На согласовании/));
  return {
    request,
    writes,
    ui,
    async refresh() {
      seq++;
      await act(() => store.sync());
    },
    close() {
      ui.unmount();
      store.dispose();
      client.close();
    },
  };
}

test("решение сохраняет числовой тип, запрещает двойное нажатие и переживает обновление списка", async () => {
  const { ui, writes, request, refresh, close } = await fixture();
  try {
    expect(ui.queryByLabelText("заказ")).toBeNull();
    expect(ui.getByText("Одобрить").hasAttribute("disabled")).toBeTrue();
    const amount = ui.getByLabelText("сумма");
    fireEvent.input(amount, { target: { value: "--" } });
    fireEvent.blur(amount);
    expect(ui.getByRole("alert").textContent).toContain("число");
    fireEvent.input(amount, { target: { value: "710,5" } });
    fireEvent.change(ui.getByLabelText("проверен"), { target: { value: "Нет" } });
    await refresh();
    expect(ui.getByText("720")).toBeTruthy();
    const approve = ui.getByText("Одобрить с правками");
    fireEvent.click(approve);
    fireEvent.click(approve);
    await ui.findByText("Данные одобрены.");
    expect(writes).toEqual([
      {
        ...stepApprovalTicket(request),
        decision: "approve",
        edits: { сумма: 710.5, проверен: false },
      },
    ]);
    expect(ui.queryByText(/На согласовании/)).toBeNull();
  } finally {
    close();
  }
});
test("отказ доступен при незаполненных полях и не отправляет правки", async () => {
  const { ui, writes, request, close } = await fixture();
  try {
    fireEvent.input(ui.getByLabelText("сумма"), { target: { value: "30" } });
    fireEvent.click(ui.getByText("Отклонить"));
    await ui.findByText("Запрос отклонён.");
    expect(writes).toEqual([{ ...stepApprovalTicket(request), decision: "reject" }]);
  } finally {
    close();
  }
});

test("auto_ · Telegram требует явного выбора чата из recipients и очищает его при отключении", async () => {
  const sessionId = `auto_${"a".repeat(64)}`;
  const items = ["chat_100_abcdefgh", "chat_200_ijklmnop"].map((ref) => ({
    title: "Счета",
    recipient: { kind: "recipient", ref },
  }));
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "fake",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      const root = `/sessions/${sessionId}/automations`;
      if (path === root) return Response.json({ seq: 1, items: [] });
      if (path === `${root}/recipients`) return Response.json({ items });
      throw Error(path);
    },
  });
  const store = new AutomationsStore({ client, sessionId });
  await store.sync();
  let node: AutomationNode = {
    nodeId: "ask",
    type: "approval",
    version: 1,
    config: { telegram: true },
    inputs: {},
  };
  function change(next: AutomationNode) {
    node = next;
    ui.rerender(<ApprovalSettings node={node} store={store} change={change} />);
  }
  const ui = render(<ApprovalSettings node={node} store={store} change={change} />);
  try {
    const select = await ui.findByLabelText("Чат для согласования в Telegram");
    expect(select.getAttribute("aria-invalid")).toBe("true");
    expect(node.config.recipient).toBeUndefined();
    expect(ui.getByText("Счета · ijklmnop")).toBeTruthy();
    fireEvent.change(select, { target: { value: items[1]?.recipient.ref } });
    expect(node.config.recipient).toEqual(items[1]?.recipient);
    expect(select.getAttribute("aria-invalid")).toBe("false");
    fireEvent.click(ui.getByLabelText("Разрешить ответ в Telegram"));
    expect(node.config.recipient).toBeUndefined();
    expect(ui.queryByLabelText("Чат для согласования в Telegram")).toBeNull();
  } finally {
    ui.unmount();
    store.dispose();
    client.close();
  }
});
