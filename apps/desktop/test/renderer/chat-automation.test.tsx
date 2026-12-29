/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import { type AutomationSave, AutomationSuggestion } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import ChatAutomation from "../../src/renderer/src/components/ChatAutomation.tsx";
import { withDom } from "./setup.ts";

withDom();

function setup(sessionId: string, available: boolean) {
  const saved: AutomationSave[] = [];
  const opened: string[] = [];
  let connected = available;
  const client = {
    automationScope: async () => ({ sessionId: "auto_local" }),
    automations: (id: string) => ({
      async currentRecipient() {
        expect(id).toBe(sessionId);
        return {
          recipient: { kind: "recipient", ref: `chat_123_${id}` },
          telegramNotify: connected,
          telegram: false,
        };
      },
      async createDraft(input: AutomationSave) {
        expect(id).toBe("auto_local");
        saved.push(input);
        return { automationId: "draft" };
      },
    }),
  } as unknown as LunaClient;
  const base = { version: 1, inputs: {} };
  const suggestion = AutomationSuggestion.parse({
    title: "Заявки",
    summary: "Оповещать о новых заявках",
    content: {
      schemaVersion: 1,
      settings: {},
      permissions: [],
      dependencies: [],
      graph: {
        nodes: [
          { ...base, type: "manual", nodeId: "start", config: {} },
          {
            ...base,
            type: "notify",
            nodeId: "send",
            label: "В Luna",
            config: { target: "chat", text: "Новая заявка" },
          },
        ],
        edges: [{ from: { nodeId: "start" }, to: { nodeId: "send" } }],
      },
    },
  });
  const ui = render(
    <ChatAutomation
      client={client}
      sessionId={sessionId}
      turnId="one"
      workdir="/test"
      suggestion={suggestion}
      open={(id) => opened.push(id)}
    />,
  );
  const click = async (name: string | RegExp) =>
    act(async () => {
      fireEvent.click(ui.getByRole("button", { name }));
    });
  return {
    saved,
    opened,
    ui,
    click,
    revoke: () => {
      connected = false;
    },
  };
}

test("предложение в ветке чата имеет отдельный черновик, локальная доставка не даёт прав Telegram", async () => {
  const ids = new Set<string>();
  for (const id of ["origin", "branch"]) {
    const f = setup(id, false);
    await f.click(/Заявки/);
    expect(f.ui.queryByRole("button", { name: "В Telegram" })).toBeNull();
    expect(f.saved).toHaveLength(0);
    await f.click("Открыть в редакторе");
    expect(f.opened).toEqual(["draft"]);
    expect(f.saved[0]?.content.graph.nodes[1]?.config.target).toBe("chat");
    ids.add(f.saved[0]?.requestId ?? "");
    f.ui.unmount();
  }
  expect(ids.size).toBe(2);
});
test("переключение уведомления на Telegram явно меняет только целевой блок", async () => {
  const f = setup("linked", true);
  await f.click(/Заявки/);
  await f.click("В Telegram");
  expect(f.saved).toHaveLength(0);
  await f.click("Открыть в редакторе");
  expect(f.saved[0]?.content.permissions).toEqual([]);
  expect(f.saved[0]?.content.graph.nodes[1]?.config).toEqual({
    target: "telegram",
    text: "Новая заявка",
    recipient: { kind: "recipient", ref: "chat_123_linked" },
  });
});
test("отзыв Telegram при открытом предпросмотре не меняет канал молча", async () => {
  const f = setup("changed", true);
  await f.click(/Заявки/);
  await f.click("В Telegram");
  f.revoke();
  await f.click("Открыть в редакторе");
  expect(f.saved).toHaveLength(0);
  expect(f.ui.getByRole("alert").textContent).toContain("Telegram недоступен");
  await f.click("В Luna");
  await f.click("Открыть в редакторе");
  expect(f.saved[0]?.content.graph.nodes[1]?.config.target).toBe("chat");
});
