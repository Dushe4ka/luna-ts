/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { AutomationsStore } from "@luna/react";
import { render, within } from "@testing-library/react";
import { HttpApprovals } from "../../src/renderer/src/views/automation/HttpApprovals.tsx";
import { withDom } from "./setup.ts";

withDom();

test("HTTP · различаем запросы к одному узлу даже вне последней страницы запусков", async () => {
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
  const items = ["order-01", "order-02", "order-03"].map((runId, index) => ({
    runId,
    stepId: `step${index}`,
    nodeId: "send",
    reviewId: `review${index}`,
    revision: 1,
    method: "POST",
    host: "crm.lan",
    expiresAt: Date.now() + (index === 2 ? -1 : 60000),
  }));
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "fake",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/automations")) return Response.json({ seq: 1, items: [definition] });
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
              nodes: [
                {
                  nodeId: "send",
                  label: "В CRM",
                  type: "request",
                  version: 1,
                  config: {},
                  inputs: {},
                },
              ],
              edges: [],
            },
          },
        });
      if (path.endsWith("/runs")) return Response.json({ runs: [] });
      if (path.endsWith("/a/http-approvals")) return Response.json({ items });
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  try {
    await store.select("a");
    const ui = render(<HttpApprovals store={store} id="a" />);
    try {
      const first = await ui.findByRole("region", { name: /В CRM · запуск order-01/ });
      const second = ui.getByRole("region", { name: /В CRM · запуск order-02/ });
      expect(within(first).getByText("Разрешить один раз")).toBeDefined();
      expect(within(second).getByText("Отклонить")).toBeDefined();
      expect(ui.queryByText(/order-03/)).toBeNull();
      ui.rerender(<HttpApprovals store={store} id="b" />);
      expect(ui.queryByText(/order-01/)).toBeNull();
    } finally {
      ui.unmount();
    }
  } finally {
    store.dispose();
    client.close();
  }
});
