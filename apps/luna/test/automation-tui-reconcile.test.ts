import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { automationMenu } from "../src/tui/management/automations.ts";
import type { Host } from "../src/tui/management/host.ts";

async function exercise(
  answers: string[],
  {
    confirm = true,
    currentVersion = 3,
    conflict = false,
    status = "uncertain",
    finishedAt = null as number | null,
    hasUnknown = true,
  } = {},
) {
  const definition = {
    automationId: "a",
    sessionId: "s",
    title: "Сводка",
    state: "active",
    revision: 5,
    currentVersion,
    draftId: null,
    createdAt: 1,
    updatedAt: 2,
  };
  const run = {
    automationId: "a",
    runId: "r",
    version: 3,
    status,
    startedAt: 1,
    finishedAt,
    total: 3,
    succeeded: 0,
    failed: 0,
    skipped: 0,
  };
  const active = [
    { stepId: "other", nodeId: "mail", attempt: 1, status: "uncertain" },
    { stepId: "pending", nodeId: "wait", attempt: 1, status: "waiting" },
    { stepId: "chosen", nodeId: "mail", attempt: 2, status: "uncertain" },
  ];
  const writes: unknown[] = [];
  const screens: string[] = [];
  const keys = ["id:a", "history", "run:r", ...answers];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "fixture",
    async fetch(url, init) {
      const path = new URL(url).pathname;
      if (init.method === "POST") {
        writes.push([path.split("/automations/").at(-1), JSON.parse(String(init.body))]);
        if (conflict) return Response.json({ error: "changed" }, { status: 409 });
        return Response.json({ runId: "r", version: 3, status: "uncertain" });
      }
      if (path.endsWith("/automations")) return Response.json({ items: [definition], seq: 1 });
      if (path.endsWith("/history"))
        return Response.json({ items: [{ ...run, source: "start", seq: 1 }] });
      if (path.endsWith("/runs/r"))
        return Response.json({ ...run, active: hasUnknown ? active : [], items: [] });
      return Response.json({ definition, draft: null, published: null });
    },
  });
  const host = {
    client,
    sessionId: "s",
    async pick(title, options) {
      screens.push(title, ...options.map(([, label]) => label));
      const key = keys.shift() ?? null;
      if (key) expect(options.map(([value]) => value)).toContain(key);
      return key;
    },
    async review(title, body, action) {
      screens.push(title, body);
      return !!action && confirm;
    },
    notice(message) {
      screens.push(message);
    },
  } satisfies Pick<Host, "client" | "sessionId" | "pick" | "review" | "notice">;
  await automationMenu(host as Host, "s");
  expect(keys).toHaveLength(0);
  return { writes, text: screens.join("\n") };
}

for (const decision of ["verified", "abandon"]) {
  test(`Сверка · ${decision} закрывает только выбранную попытку без повтора`, async () => {
    const { writes, text } = await exercise(["resolve", "chosen", decision]);
    expect(writes).toEqual([
      [
        "a/runs/r/control",
        { action: "resolve", version: 3, stepId: "chosen", attempt: 2, decision },
      ],
    ]);
    expect(text).toContain("попытка 2");
    expect(text).toContain("chosen");
    expect(text).toContain(
      decision === "verified" ? "Доставка подтверждена" : "Исход не подтверждён",
    );
    expect(text).not.toContain("Повторить шаг");
    expect(text).not.toContain("pending");
  });
}
test("Отмена выбора шага, решения или подтверждения не пишет на сервер", async () => {
  for (const keys of [
    ["resolve"],
    ["resolve", "chosen"],
    ["resolve", "chosen", "verified"],
    ["resolve", "other", "abandon"],
  ]) {
    expect((await exercise(keys, { confirm: false })).writes).toEqual([]);
  }
});
test("Старую версию нельзя сверить", async () => {
  expect((await exercise([], { currentVersion: 4 })).text).not.toContain("Сверить исход");
});
test("Конфликт попытки не повторяет запись", async () => {
  const result = await exercise(["resolve", "chosen", "verified"], { conflict: true });
  expect(result.writes).toHaveLength(1);
  expect(result.text).toContain("Данные изменились");
});

test("Сверка недоступна на паузе, после завершения и без неопределённых шагов", async () => {
  for (const options of [
    { status: "paused" },
    { status: "cancelled", finishedAt: 2 },
    { hasUnknown: false },
  ]) {
    const result = await exercise([], options);
    expect(result.text).toContain("Шаги и результаты");
    expect(result.text).not.toContain("Сверить исход");
  }
});
