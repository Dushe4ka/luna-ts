import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { AutomationVersion } from "@luna/protocol";
import { expect, test } from "@playwright/test";
import { alive, cleanup, launchApp, makeEnv, serverPid, stubFolderDialog } from "./fixtures.ts";

test("D9.4 · правка общего черновика в Desktop и единственная локальная доставка", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "acceptance.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await stubFolderDialog(app, env.site);
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: "Открыть папку" })
        .click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await button("Новая задача").click();
      await page.getByRole("combobox", { name: "Сообщение для Luna" }).fill("Партия договоров");
      await button("Отправить").click();
      await expect(page.getByText("Ответ Luna: Партия договоров", { exact: true })).toBeVisible();
      const { port, token } = JSON.parse(
        readFileSync(join(env.config, "luna/server.json"), "utf8"),
      );
      const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      const [chat] = await client.listSessions(env.site);
      if (typeof chat?.id !== "string") throw Error("Нет чата тестового проекта");
      const api = client.automations(chat.id);
      const requests = env.fake.requests();
      const text = "Сводка D9.4 готова";
      const draft = await api.createDraft({
        title: "Договоры",
        requestId: "seed",
        expectedRevision: 0,
        expectedDraftRevision: 0,
        baseVersion: 0,
        content: AutomationVersion.parse({
          schemaVersion: 1,
          settings: {},
          dependencies: [],
          permissions: [],
          graph: {
            nodes: [
              { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
              {
                nodeId: "message",
                type: "notify",
                version: 1,
                config: { target: "chat", text },
                inputs: {},
              },
            ],
            edges: [
              { from: { nodeId: "start", port: "out" }, to: { nodeId: "message", port: "in" } },
            ],
          },
        }),
      });
      const id = draft.automationId;
      await button("Планировщик").click();
      await button("Договоры · Черновик").click();
      const title = page.getByLabel("Название сценария", { exact: true });
      await expect(title).toHaveValue("Договоры");
      await button("Конструктор").click();
      await title.fill("Итоги проверки");
      await button("Схема").click();
      await expect(title).toHaveValue("Итоги проверки");
      await button("Сохранить черновик").click();
      await expect.poll(async () => (await api.details(id)).draft?.title).toBe("Итоги проверки");
      await button("Проверить и опубликовать").click();
      await expect(page.getByRole("alertdialog", { name: "Опубликовать сценарий?" })).toContainText(
        "Итоги проверки",
      );
      expect(await api.runs(id)).toEqual([]);
      await button("Опубликовать").click();
      await expect.poll(async () => (await api.details(id)).definition.state).toBe("active");
      const { definition } = await api.details(id);
      const input = {
        action: "run",
        expectedRevision: definition.revision,
        requestId: "first",
      } as const;
      const first = await api.action(id, input);
      expect(await api.action(id, input)).toEqual(first);
      await expect.poll(() => api.runs(id)).toMatchObject([{ status: "ok", version: 1 }]);
      expect(await api.versions(id)).toHaveLength(1);
      await button("К чату").click();
      await expect
        .poll(
          async () =>
            (await client.history(chat.id as string, env.site)).filter(
              (i) => i.role === "notice" && i.text === text,
            ).length,
        )
        .toBe(1);

      await expect(page.getByText(text, { exact: true })).toHaveCount(1);
      expect(env.fake.requests()).toBe(requests);
    } finally {
      const pid = serverPid(env);
      await app.close();
      if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});
