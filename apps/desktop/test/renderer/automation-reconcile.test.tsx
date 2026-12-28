/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render, within } from "@testing-library/react";
import { RunDetails } from "../../src/renderer/src/views/automation/Runs.tsx";
import { withDom } from "./setup.ts";

withDom();

const step = { stepId: "x7", nodeId: "send", attempt: 3, status: "uncertain" };
async function fixture(
  active = [step],
  conflict = false,
  currentVersion = 2,
  status = "uncertain",
) {
  const writes: unknown[] = [];
  let resolved = false;
  let reads = 0;
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const p = new URL(url).pathname;
      const definition = {
        automationId: "a",
        sessionId: "s",
        title: "Отчёт",
        revision: 2,
        currentVersion,
        draftId: null,
        state: "active",
        createdAt: 0,
        updatedAt: 0,
      };
      const run = {
        automationId: "a",
        runId: "r",
        version: 2,
        status: resolved ? "ok" : status,
        startedAt: 1,
        finishedAt: resolved ? 3 : null,
      };
      if (init.method === "POST") {
        writes.push([p, JSON.parse(String(init.body))]);
        if (conflict) return Response.json({ error: "private" }, { status: 409 });
        resolved = true;
        return Response.json({ runId: "r", version: 2, status: "ok" });
      }
      if (p.endsWith("/automations")) return Response.json({ seq: 2, items: [definition] });
      if (p.endsWith("/catalog")) return Response.json({ items: [] });
      if (p.endsWith("/events")) return new Response(new ReadableStream<Uint8Array>());
      if (p.endsWith("/runs")) return Response.json({ runs: [run] });
      if (p.endsWith("/a")) return Response.json({ definition, draft: null, published: null });
      if (p.endsWith("/runs/r")) {
        reads++;
        return Response.json({
          ...run,
          total: 1,
          succeeded: 0,
          skipped: 0,
          failed: 0,
          items: [],
          active: resolved ? [] : active,
        });
      }
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.select("a");
  await store.sync();
  const ui = render(<RunDetails store={store} runId="r" />);
  await ui.findByLabelText("Версия запуска");
  return {
    ui,
    writes,
    reads: () => reads,
    close() {
      ui.unmount();
      store.dispose();
    },
  };
}
for (const [decision, label] of [
  ["verified", "Доставлено, я проверил"],
  ["abandon", "Завершить без повтора"],
] as const) {
  test(`сверка ${decision} только для выбранной попытки после подтверждения`, async () => {
    const { ui, writes, close } = await fixture([{ ...step, stepId: "other", attempt: 1 }, step]);
    try {
      const choose = () =>
        fireEvent.click(within(ui.getByRole("group", { name: /x7/ })).getByText(label));
      choose();
      fireEvent.click(within(ui.getByRole("alertdialog")).getByText("Отмена"));
      choose();
      const dialog = ui.getByRole("alertdialog");
      expect(dialog.textContent).toContain("x7");
      expect(dialog.textContent).toContain("Попытка 3");
      expect(dialog.textContent).toContain("Повторной отправки не будет");
      expect(writes).toEqual([]);
      const confirm = within(dialog).getByText("Подтвердить");
      await act(async () => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });
      expect(writes).toEqual([
        [
          expect.stringMatching(/\/automations\/a\/runs\/r\/control$/),
          { action: "resolve", version: 2, stepId: "x7", attempt: 3, decision },
        ],
      ]);
      await ui.findByText(/Решение сохранено/);
      expect(ui.queryByText(label)).toBeNull();
    } finally {
      close();
    }
  });
}
test("конфликт перечитывает запуск без повтора команды", async () => {
  const { ui, writes, reads, close } = await fixture([step], true);
  try {
    fireEvent.click(ui.getByText("Завершить без повтора"));
    await act(async () => {
      fireEvent.click(ui.getByText("Подтвердить"));
    });
    await ui.findByText(/Не удалось подтвердить решение/);
    expect(reads()).toBeGreaterThan(1);
    expect(writes).toHaveLength(1);
    expect(ui.container.textContent).not.toContain("private");
  } finally {
    close();
  }
});
test("без активной неопределённой попытки или при смене версии сверка недоступна", async () => {
  for (const [active, version] of [
    [[{ ...step, status: "waiting" }], 2],
    [[], 2],
    [[step], 3],
  ] as const) {
    const { ui, close } = await fixture([...active], false, version);
    try {
      expect(ui.queryByText("Доставлено, я проверил")).toBeNull();
      expect(ui.queryByText("Завершить без повтора")).toBeNull();
    } finally {
      close();
    }
  }
});
test("на паузе доступно возобновление, но сверку сервер не принимает", async () => {
  const { ui, close } = await fixture([step], false, 2, "paused");
  try {
    expect(ui.queryByText("Завершить без повтора")).toBeNull();
    expect(ui.getByRole("button", { name: "Возобновить запуск" })).toBeDefined();
  } finally {
    close();
  }
});
