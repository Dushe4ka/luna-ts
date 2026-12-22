/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { PluginAction, PluginCard, PluginInspect, ProbeRequest } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { StoreConnection } from "../../src/renderer/src/views/settings/StoreConnection.tsx";
import { withDom } from "./setup.ts";

withDom();

function service(name: string, oauth: boolean): PluginCard {
  return {
    curated: name,
    name,
    version: "1.0.0",
    format: "portable",
    id: "luna:" + name,
    origin: "Luna / Каталог",
    scope: "user",
    enabled: false,
    installed: false,
    profiles: [],
    favorite: false,
    rollback: false,
    description: "Тест",
    issues: [],
    revision: "r1",
    parts: [
      { kind: "mcp", name, server: { type: "http", url: "https://example.invalid/mcp", oauth } },
    ],
  };
}

function mount(card: PluginCard) {
  const probes: ProbeRequest[] = [];
  const inspections: PluginInspect[] = [];
  const changes: PluginAction[] = [];
  const client = {
    async inspectPlugin(_id: string, request: PluginInspect) {
      inspections.push(request);
      const verified = request.source.kind === "review";
      return {
        ...card,
        reviewId: verified ? "verified" : "review",
        parts: card.parts.map((part) => (verified ? { ...part, fingerprint: "checked" } : part)),
      };
    },
    async probeMcp(_id: string, request: ProbeRequest) {
      probes.push(request);
      return { status: "connected", probeId: "proof", fingerprint: "checked", tools: ["search"] };
    },
    async previewPluginChange(_id: string, action: PluginAction) {
      changes.push(action);
      return { message: "test", profiles: [], issues: [], confirmation: "confirm" };
    },
    async profiles() {
      return {
        cards: [{ record: { spec: { name: "Основной" }, ref: { id: "main", scope: "builtin" } } }],
      };
    },
  } as unknown as LunaClient;
  const ui = render(
    <StoreConnection
      initial={card}
      connect
      starred={false}
      lead={undefined}
      sessionId="s"
      close={() => {}}
      manage={() => {}}
      tryChat={() => false}
      client={client}
    />,
  );
  return { ui, probes, inspections, changes };
}

test.each([
  ["notion", true],
  ["github", false],
  ["exa", false],
] as const)(
  "витрина %s · только явная проверка, подтверждение состава и отмена",
  async (id, oauth) => {
    const { ui, probes, changes, inspections } = mount(service(id, oauth));
    expect(probes).toHaveLength(0);
    expect(inspections).toHaveLength(0);
    const value = "fake-test-token";
    if (id === "github")
      fireEvent.change(ui.getByLabelText(/Персональный токен/), { target: { value } });
    await act(async () => {
      fireEvent.click(ui.getByText(oauth ? /Войти через/ : /Проверить подключение/));
    });
    expect(probes).toHaveLength(1);
    expect(probes[0]?.login).toBe(oauth ? true : undefined);
    expect(probes[0]?.token).toBe(id === "github" ? value : undefined);
    expect(inspections[1]?.source).toEqual({
      kind: "review",
      reviewId: "review",
      name: id,
      probeId: "proof",
    });
    expect(changes).toEqual([{ action: "install", reviewId: "verified", parts: ["mcp:" + id] }]);
    expect(JSON.stringify([inspections, changes])).not.toContain(value);
    expect(ui.getByText("Установить")).toBeTruthy();
    ui.unmount();
    if (oauth || id === "github") {
      expect(probes[1]).toMatchObject({ draftId: "proof", logout: true });
      expect(probes[1]?.token).toBeUndefined();
    }
  },
);
test("если профиль чата неизвестен, доступ не предлагается выдать автоматически Основному", async () => {
  const { ui, changes } = mount({ ...service("github", false), installed: true });
  await act(async () => {
    await Promise.resolve();
  });
  expect(changes).toHaveLength(0);
  const picker = ui.getByLabelText("Профиль") as HTMLSelectElement;
  expect(picker.value).toBe("");
  await act(async () => {
    fireEvent.change(picker, { target: { value: "builtin:main" } });
  });
  expect(changes[0]).toMatchObject({ action: "enable", profile: { scope: "builtin", id: "main" } });
});
