/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationNode } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { fireEvent, render } from "@testing-library/react";
import { StepOptions } from "../../src/renderer/src/views/automation/StepOptions.tsx";
import { withDom } from "./setup.ts";

withDom();
test("Telegram · источник без чата требует явного выбора, переименование сбрасывает выбор", async () => {
  const recipient = { kind: "recipient", ref: "chat_1_sales" };
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "fake",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/recipients"))
        return Response.json({ items: [{ recipient, title: "Продажи" }] });
      if (path.endsWith("/automations")) return Response.json({ seq: 1, items: [] });
      if (path.endsWith("/events")) return new Response(new ReadableStream<Uint8Array>());
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "auto_owner" });
  await store.sync();
  const ctx = { store, automationId: "a", version: 1, published: false };
  let node: AutomationNode = {
    nodeId: "msg",
    type: "signal",
    version: 1,
    inputs: {},
    config: { name: "telegram" },
  };
  function change(next: AutomationNode) {
    node = next;
    ui.rerender(<StepOptions ctx={ctx} node={node} change={change} />);
  }
  const ui = render(<StepOptions ctx={ctx} node={node} change={change} />);
  try {
    const select = await ui.findByLabelText("Чат для входящих сообщений Telegram");
    expect(node.config.recipient).toBeUndefined();
    fireEvent.change(select, { target: { value: recipient.ref } });
    expect(node.config.recipient).toEqual(recipient);
    fireEvent.input(ui.getByLabelText("Название сигнала"), { target: { value: "order" } });
    expect(node.config).toEqual({ name: "order" });
    expect(ui.queryByText("Продажи")).toBeNull();
  } finally {
    ui.unmount();
    store.dispose();
    client.close();
  }
});
