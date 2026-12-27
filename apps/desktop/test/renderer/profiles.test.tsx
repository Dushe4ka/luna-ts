/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { ProfilePicker } from "../../src/renderer/src/components/ProfilePicker.tsx";
import { withDom } from "./setup.ts";

withDom();
test("Профили загружаются по запросу. Отмена сохраняет историю и профиль", async () => {
  let loaded = 0;
  let applied = 0;
  const client = {
    profiles: async () => {
      loaded++;
      return {
        cards: [
          {
            record: {
              ref: { id: "a", scope: "user" },
              revision: "r",
              spec: { name: "Аналитик", capabilities: ["read"], components: [] },
            },
            recipients: [],
            reviewId: "v",
            blocked: [],
            missing: [],
          },
        ],
      };
    },
    applyProfile: async () => {
      applied++;
      throw new ServerError("history", { code: "profile_confirm_history" });
    },
  } as unknown as LunaClient;
  const view = render(
    <ProfilePicker
      client={client}
      sessionId="s"
      disabled={false}
      ready={true}
      reload={() => {}}
      onBusy={() => {}}
      onSettings={() => {}}
    />,
  );
  expect(loaded).toBe(0);
  fireEvent.click(view.getByLabelText("Профиль агента"));
  fireEvent.click(await view.findByText("Аналитик"));
  fireEvent.click(await view.findByText("Отмена"));
  expect(applied).toBe(1);
  expect(view.queryByRole("alertdialog")).toBeNull();
});

const card = {
  record: {
    ref: { scope: "user", id: "analyst" },
    revision: "rev",
    spec: { name: "Аналитик", avatar: 4, capabilities: ["read"], components: [] },
  },
  recipients: [
    { role: "main, fast", provider: "local", model: "model-a", address: "https://local.test" },
    { role: "vision", provider: "local", model: "model-b", address: "https://local.test" },
  ],
  reviewId: "new",
  blocked: [],
  missing: [],
};

function picker(newChat = false) {
  const calls: unknown[][] = [];
  const client = {
    profiles: async () => ({
      cards: [
        card,
        {
          ...card,
          record: {
            ...card.record,
            ref: { scope: "user", id: "blocked" },
            spec: { ...card.record.spec, name: "Закрытый" },
          },
          blocked: ["Нет доступа"],
        },
        {
          ...card,
          reviewId: "old",
          record: {
            ...card.record,
            ref: { scope: "user", id: "writer" },
            spec: { ...card.record.spec, name: "Автор", avatar: 0 },
          },
        },
      ],
    }),
    applyProfile: async (...args: unknown[]) => {
      calls.push(args);
      if (newChat) throw new ServerError("recipient", { code: "profile_new_chat_required" });
      return card;
    },
  } as unknown as LunaClient;
  const view = render(
    <ProfilePicker
      client={client}
      sessionId="s"
      current={{
        name: "Автор",
        avatar: 0,
        ref: { scope: "user", id: "writer" },
        revision: "r",
        reviewId: "old",
        status: "ready",
      }}
      ready
      disabled={false}
      reload={() => calls.push(["reload"])}
      onBusy={() => {}}
      onSettings={() => {}}
      startProfileChat={async (...args) => {
        calls.push(["new", ...args]);
      }}
    />,
  );
  const trigger = view.getByLabelText("Профиль агента");
  trigger.focus();
  fireEvent.click(trigger);
  return { view, calls, trigger };
}

test("Смена в открытом чате сразу применяет профиль без подтверждения и возвращает фокус", async () => {
  const { view, calls, trigger } = picker();
  const button = await view.findByRole("button", { name: /^Аналитик/ });
  expect(button.textContent).toContain("model-a");
  expect(button.textContent).not.toContain("https://");
  expect(button.textContent).not.toContain("model-b");
  fireEvent.click(button);
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls).toEqual([
    ["s", { ref: card.record.ref, revision: "rev", reviewId: "new" }, "old"],
    ["reload"],
  ]);
  // reload вызывается до завершения эффекта, возвращающего фокус после закрытия меню.
  await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  expect(view.queryByRole("alertdialog")).toBeNull();
});

test("Смена получателя не подтверждает историю и создаёт пустой чат только по выбору", async () => {
  const { view, calls } = picker(true);
  fireEvent.click(await view.findByText("Аналитик"));
  const start = await view.findByText("Начать пустой чат");
  expect(view.queryByText("Применить к чату")).toBeNull();
  expect(calls).toHaveLength(1);
  fireEvent.click(start);
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toEqual([
    "new",
    { ref: card.record.ref, revision: "rev", reviewId: "new" },
    undefined,
  ]);
});

test("Портреты различают профили, подробности доступны до применения", async () => {
  const { view, calls, trigger } = picker();
  const button = await view.findByRole("button", { name: /^Аналитик/ });
  const photo = button.querySelector("img")?.getAttribute("src");
  expect(photo).toBeTruthy();
  expect(trigger.querySelector("img")?.getAttribute("src")).toBeTruthy();
  expect(photo).not.toBe(trigger.querySelector("img")?.getAttribute("src"));
  fireEvent.click(view.getByText("Подробности"));
  expect(view.getByLabelText("Профили агентов").textContent).toContain("https://local.test");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(calls).toHaveLength(0);
  expect(document.activeElement === trigger).toBe(true);
});

test("Стрелки пропускают недоступные профили, выбор активного просто закрывает меню", async () => {
  const { view, calls, trigger } = picker();
  const active = await view.findByRole("button", { name: /^Автор/ });
  await waitFor(() => expect(document.activeElement === active).toBe(true));
  fireEvent.keyDown(active, { key: "ArrowUp" });
  const next = view.getByRole("button", { name: /^Аналитик/ });
  expect(document.activeElement === next).toBe(true);
  fireEvent.keyDown(next, { key: "ArrowDown" });
  expect(document.activeElement === active).toBe(true);
  fireEvent.click(active);
  expect(calls).toHaveLength(0);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement === trigger).toBe(true);
});
