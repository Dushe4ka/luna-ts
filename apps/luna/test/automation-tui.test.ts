import { expect, test } from "bun:test";
import { type AutomationSave, LunaClient } from "@luna/client";
import { testRender } from "@opentui/react/test-utils";
import { act, createElement } from "react";
import { shutdown } from "../src/server/app.ts";
import { automationMenu } from "../src/tui/management/automations.ts";
import type { Host } from "../src/tui/management/host.ts";
import { planner } from "../src/tui/management/planner.ts";
import { ChoiceModal } from "../src/tui/modals/choice.tsx";
import { ModalLayer } from "../src/tui/modals/layer.tsx";
import { buildTuiTheme, ThemeContext } from "../src/tui/theme.ts";
import { resolveTheme } from "../src/ui/themes/index.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

const content = {
  schemaVersion: 1,
  settings: {},
  dependencies: [],
  permissions: [],
  graph: {
    nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
    edges: [],
  },
};
function item(automationId: string) {
  return {
    sessionId: "s",
    automationId,
    title: "Сводка",
    state: "active",
    revision: 4,
    currentVersion: 3,
    draftId: null,
    createdAt: 1,
    updatedAt: 2,
  };
}
function fixture(
  answers: (string | null)[],
  fetch: NonNullable<ConstructorParameters<typeof LunaClient>[0]["fetch"]>,
) {
  const screens: string[] = [];
  const client = new LunaClient({ baseUrl: "http://localhost", token: "t", fetch });
  const host: Host = {
    client,
    env: {},
    sessionId: "s",
    workdir: "/fixture",
    offline: true,
    closed: true,
    async pick(title, options) {
      screens.push(title, ...options.map(([, label]) => label));
      const key = answers.shift() ?? null;
      if (key !== null) expect(options.map(([id]) => id)).toContain(key);
      return key;
    },
    async input() {
      return answers.shift() ?? null;
    },
    async review(title, body, action) {
      screens.push(title, body);
      return !!action && answers.shift() === "yes";
    },
    notice(text) {
      screens.push(text);
    },
    async secret() {
      return false;
    },
    open() {},
    async command() {
      throw Error("slash");
    },
    async refresh() {},
    setOffline() {},
    setChannels() {},
  };
  return { host, screens };
}

test("SSH 36×12 · одинаковые названия, конфликт и повторное чтение без записи", async () => {
  let selectedId = "",
    writes = 0,
    reads = 0;
  const { host, screens } = fixture(["id:second", "pause", "yes"], async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/automations"))
      return Response.json({ seq: 1, items: [item("first"), item("second")] });
    if (path.endsWith("/actions")) {
      writes++;
      expect(JSON.parse(String(init.body))).toMatchObject({ expectedRevision: 4, action: "pause" });
      return Response.json({ error: "changed" }, { status: 409 });
    }
    reads++;
    selectedId = path.split("/").at(-1) ?? "";
    return Response.json({
      definition: { ...item(selectedId), revision: reads === 1 ? 4 : 5 },
      draft: null,
      published: content,
    });
  });
  await automationMenu(host, "s");
  const hiddenActions = ["Запустить", "Приостановить", "Изменить", "История", "Удалить"].filter(
    (key) => !screens.some((s) => s.slice(0, 28).includes(key)),
  ).length;
  const staleOverwrite = writes > 1;
  expect([selectedId, hiddenActions, staleOverwrite]).toEqual(["second", 0, false]);
  expect(writes).toBe(1);
  expect(reads).toBeGreaterThan(1);
  expect(screens.join(" ")).toContain("изменил");
});
test("отмена подтверждения и повторный вход сохраняют ревизию черновика", async () => {
  const calls: string[] = [];
  const { host } = fixture(["id:second", "publish", "no"], async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/automations")) return Response.json({ seq: 1, items: [item("second")] });
    if (path.endsWith("/validate")) {
      expect(JSON.parse(String(init.body))).toMatchObject({
        expectedDraftRevision: 7,
        expectedRevision: 4,
        baseVersion: 3,
      });
      return Response.json({ valid: true, issues: [], steps: ["start"], requirements: [] });
    }
    return Response.json({
      definition: { ...item("second"), draftId: "d" },
      draft: {
        draftId: "d",
        automationId: "second",
        sessionId: "s",
        revision: 7,
        definitionRevision: 4,
        baseVersion: 3,
        title: "Сводка",
        content,
        updatedAt: 1,
      },
      published: content,
    });
  });
  await automationMenu(host, "s");
  expect(calls.some((p) => p.endsWith("/d/validate"))).toBe(true);
  expect(calls.some((p) => p.endsWith("/publish"))).toBe(false);
});

for (const theme of ["moonlight", "daymoon"])
  test(`36×12 · ${theme} · Tab показывает каждое действие`, async () => {
    const { tmp, env } = makeEnv();
    const { host } = fixture([], async (url) => {
      if (new URL(url).pathname.endsWith("/automations"))
        return Response.json({ items: [item("second")], seq: 3 });
      return Response.json({
        definition: { ...item("second"), draftId: "d" },
        draft: {
          draftId: "d",
          automationId: "second",
          sessionId: "s",
          revision: 7,
          definitionRevision: 4,
          baseVersion: 3,
          title: "Сводка",
          content,
          updatedAt: 1,
        },
        published: content,
      });
    });
    let picks = 0,
      checked = 0;
    host.pick = async (title, options) => {
      if (picks++ === 0) return "id:second";
      if (picks > 2) return null;
      const value = buildTuiTheme(
        resolveTheme(theme, { env, darkTerminal: theme === "moonlight" }).theme,
      );
      const screen = await testRender(
        createElement(
          ThemeContext.Provider,
          { value },
          createElement(
            ModalLayer,
            {},
            createElement(ChoiceModal, {
              title,
              items: options.map(([value, label]) => ({ value, label })),
              onPick: () => {},
            }),
          ),
        ),
        { width: 36, height: 12 },
      );
      try {
        for (const [, label] of options) {
          await act(async () => {
            await Bun.sleep(12);
            await screen.renderOnce();
          });
          expect(screen.captureCharFrame()).toContain(label);
          checked++;
          await act(async () => {
            screen.mockInput.pressTab();
            await Bun.sleep(12);
          });
        }
      } finally {
        act(() => screen.renderer.destroy());
      }
      return null;
    };
    try {
      await automationMenu(host, "s");
      expect(checked).toBeGreaterThan(9);
    } finally {
      cleanup(tmp);
    }
  });

test("поиск на всех страницах, фильтр и повторное подключение не дублируют запуск", async () => {
  let runs = 0,
    failed = false;
  const offsets: number[] = [];
  const { host, screens } = fixture(
    ["search", "Сводка", "filter", "paused", "id:second", "run", "yes"],
    async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/automations")) {
        if (!searchParams.get("search")) return Response.json({ items: [], seq: 4 });
        const offset = Number(searchParams.get("offset"));
        offsets.push(offset);
        return Response.json({
          items:
            offset === 0
              ? Array.from({ length: 50 }, (_, i) => item(String(i)))
              : [{ ...item("second"), state: "paused" }],
          seq: 4,
        });
      }
      if (pathname.endsWith("/actions")) {
        runs++;
        failed = true;
        throw Error("sensitive-value");
      }
      return Response.json({
        definition: { ...item("second"), state: "paused" },
        published: content,
        draft: null,
      });
    },
  );
  await automationMenu(host, "s");
  expect(failed).toBe(true);
  expect(runs).toBe(1);
  expect(offsets).toEqual([0, 50, 0, 50, 0, 50]);
  expect(screens.join(" ")).not.toContain("sensitive-value");
});

test("локальная схема от создания до журнала без модели и без рабочих эффектов пробы", async () => {
  const { tmp, env } = makeEnv();
  env.LUNA_PLUGIN_MODE = "local";
  env.LUNA_AUTOMATIONS_V1 = "1";
  const built: string[] = [];
  const app = makeApp(env, { built });
  try {
    seed(app.state.log, tmp, "Планировщик", "s");
    const calls: string[] = [];
    const commands: unknown[] = [];
    const { host, screens } = fixture(
      [
        "new",
        "Сводка",
        "notify",
        "Отчёт готов",
        "settings",
        "maxConcurrent",
        "3",
        "save",
        "validate",
        "preview",
        null, // Esc закрывает пробу и возвращает в карточку.
        "publish",
        "yes",
        "run",
        "yes",
        "history",
        "stats",
      ],
      async (url, init) => {
        const path = new URL(url).pathname;
        if (init.method === "POST") {
          calls.push(path.split("/").at(-1) ?? "");
          if (path.endsWith("/debug")) commands.push(JSON.parse(String(init.body)));
          if (path.endsWith("/publish"))
            expect(
              app.state.log.automationStore((db) =>
                db.query("SELECT runId FROM automation_runs").all(),
              ),
            ).toEqual([]);
        }
        return app.fetch(new Request(url, init));
      },
    );
    await automationMenu(host, "s");
    expect(calls).toEqual([
      "drafts",
      "validate",
      "debug",
      "debug",
      "validate",
      "publish",
      "actions",
    ]);
    expect(commands).toEqual([
      { action: "run", version: 0, draftRevision: 1 },
      { action: "exit", version: 0, draftRevision: 1, id: expect.any(String) },
    ]);
    expect(screens.join(" ")).toContain("Проверка пройдена");
    expect(screens.join(" ")).toContain("· имитация");
    const api = host.client.automations("s");
    const a = (await api.snapshot()).items[0];
    if (!a) throw Error(screens.join("\n"));
    expect(screens).toContain("Статистика");
    expect(a.currentVersion).toBe(1);
    expect((await api.details(a.automationId)).published?.settings.maxConcurrent).toBe(3);
    for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await api.runs(a.automationId)).toMatchObject([{ status: "ok", version: 1 }]);
    expect(built).toEqual([]);
    expect(
      app.state.log.automationStore((db) =>
        db.query("SELECT payload FROM events WHERE session_id='s' AND type='luna_notice'").all(),
      ),
    ).toHaveLength(1);
    await host.client.close();
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("после разрыва при записи явно повторяется только тот же запрос", async () => {
  const writes: string[] = [];
  const { host } = fixture(["new", "Чек", "save", "yes"], async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/automations")) return Response.json({ items: [], seq: 1 });
    if (path.endsWith("/drafts")) {
      writes.push(String(init.body));
      if (writes.length === 1) throw Error("dropped");
      return Response.json({
        sessionId: "s",
        automationId: "new",
        draftId: "d",
        revision: 1,
        definitionRevision: 1,
        baseVersion: 0,
        updatedAt: 0,
        content,
        title: "Чек",
      });
    }
    return Response.json({ definition: item("new"), draft: null, published: content });
  });
  await automationMenu(host, "s");
  expect(writes.length).toBe(2);
  expect(writes[0]).toBe(writes[1]);
});

test("TUI берёт возможности службы одним запросом, старый сервер не показывает сценарии", async () => {
  for (const automationsV1 of [true, false, undefined]) {
    const paths: string[] = [];
    const { host, screens } = fixture([], async (url) => {
      const request = new URL(url);
      paths.push(request.pathname + request.search);
      return Response.json({ tasks: [], history: [], automationsV1 });
    });
    host.env.LUNA_AUTOMATIONS_V1 = automationsV1 ? "0" : "1";
    await planner(host);
    expect(paths).toEqual(["/planner?features=1"]);
    expect(screens.includes("Сценарии")).toBe(automationsV1 === true);
  }
});

for (const action of ["pause", "resume", "cancel", "step", "retry"])
  test(`история · ${action} отправляет точную версию запуска после подтверждения`, async () => {
    const run = {
      runId: "r",
      automationId: "second",
      version: 3,
      status: action === "retry" ? "failed" : action === "pause" ? "running" : "paused",
      startedAt: 1,
      finishedAt: null,
      total: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    };
    const failed = {
      sessionId: "s",
      automationId: "second",
      runId: "r",
      version: 3,
      source: "start",
      stepId: "lost",
      nodeId: "start",
      seq: 3,
      at: 2,
      status: "failed",
      attempt: 1,
      preview: false,
    };
    const input = { id: "example", fields: {}, version: 1 };
    const commands: unknown[] = [];
    const { host } = fixture(
      [
        "id:second",
        "history",
        "run:r",
        action,
        ...(action === "retry" ? ["step:3", JSON.stringify(input)] : []),
        "yes",
      ],
      async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/automations"))
          return Response.json({ items: [item("second")], seq: 3 });
        if (path.endsWith("/history"))
          return Response.json({ items: [{ ...run, source: "start", seq: 7 }] });
        if (path.endsWith("/runs/r")) return Response.json({ ...run, active: [], items: [failed] });
        if (path.endsWith("/control")) {
          commands.push(JSON.parse(String(init.body)));
          return Response.json({
            runId: action === "retry" ? "r2" : "r",
            version: 3,
            status: "running",
            ...(action === "retry" ? { parentRunId: "r" } : {}),
          });
        }
        return Response.json({ definition: item("second"), draft: null, published: content });
      },
    );
    await automationMenu(host, "s");
    expect(commands).toEqual([
      {
        action,
        version: 3,
        ...(action === "retry" ? { replaceStep: "lost", items: [input] } : {}),
      },
    ]);
  });

test("проба до выбранного шага, выход освобождает только песочницу", async () => {
  const commands: unknown[] = [];
  const { host } = fixture(["id:second", "debug", "until", "start", "exit"], async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/automations")) return Response.json({ items: [item("second")], seq: 3 });
    if (path.endsWith("/debug")) {
      commands.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "trial",
        status: commands.length === 1 ? "paused" : "cancelled",
        steps: [],
        next: "start",
      });
    }
    return Response.json({ definition: item("second"), draft: null, published: content });
  });
  await automationMenu(host, "s");
  expect(commands).toEqual([
    { action: "until", version: 3, target: "start" },
    { action: "exit", version: 3, id: "trial" },
  ]);
});

test("конфликт только в параметрах показывает значения сервера и свои до создания копии", async () => {
  let writes = 0;
  const { host, screens } = fixture(
    ["id:second", "edit", "node:0", "config", '{"threshold":300}', "save", "no", null, "yes"],
    async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/automations")) return Response.json({ seq: 1, items: [item("second")] });
      if (path.includes("/drafts")) {
        if (path.endsWith("/drafts")) throw new Error("unexpected fork");
        writes++;
        return Response.json({ error: "changed" }, { status: 409 });
      }
      const version = {
        ...content,
        graph: {
          ...content.graph,
          nodes: content.graph.nodes.map((n) => ({
            ...n,
            config: { threshold: writes ? 200 : 100 },
          })),
        },
      };
      return Response.json({
        definition: { ...item("second"), draftId: "d" },
        draft: {
          draftId: "d",
          automationId: "second",
          sessionId: "s",
          revision: 1 + writes,
          definitionRevision: 4,
          baseVersion: 3,
          title: "Сводка",
          content: version,
          updatedAt: 1,
        },
        published: version,
      });
    },
  );
  await automationMenu(host, "s");
  const body = screens[screens.indexOf("Черновик изменился") + 1];
  expect(body).toMatch(/− .*"threshold":200/);
  expect(body).toMatch(/\+ .*"threshold":300/);
  expect(body).not.toContain('"threshold":100');
  expect(writes).toBe(1);
});

for (const retry of [true, false])
  test(`обрыв чтения после 409 · ${retry ? "повтор только чтения" : "возврат к правкам"}`, async () => {
    const writes: AutomationSave[] = [];
    let reads = 0;
    const { host, screens } = fixture(
      [
        "id:second",
        "edit",
        "node:0",
        "config",
        '{"threshold":300}',
        "save",
        ...(retry ? ["yes"] : ["no", "name", "Моя сводка", "save"]),
        "yes",
      ],
      async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/automations"))
          return Response.json({ seq: 1, items: [item("second")] });
        if (path.endsWith("/drafts")) {
          const body: AutomationSave = JSON.parse(String(init.body));
          writes.push(body);
          if (body.automationId) return Response.json({ error: "changed" }, { status: 409 });
          return Response.json({
            sessionId: "s",
            automationId: "copy",
            draftId: "d",
            revision: 1,
            definitionRevision: 1,
            baseVersion: 0,
            updatedAt: 1,
            title: body.title,
            content: body.content,
          });
        }
        if (path.endsWith("/copy"))
          return Response.json({ definition: item("copy"), draft: null, published: content });
        if (++reads === 2) throw Error("private-transport-detail");
        return Response.json({
          definition: { ...item("second"), revision: reads === 1 ? 4 : 5 },
          draft: null,
          published: content,
        });
      },
    );
    await automationMenu(host, "s");
    expect(reads).toBe(3);
    expect(writes.map((w) => w.automationId)).toEqual(
      retry ? ["second", undefined] : ["second", "second", undefined],
    );
    const copy = writes.at(-1);
    expect(copy?.title).toBe(retry ? "Сводка" : "Моя сводка");
    expect(copy?.content.graph.nodes[0]?.config).toEqual({ threshold: 300 });
    expect(copy?.expectedRevision).toBe(0);
    expect(screens[screens.indexOf("Черновик изменился") + 1]).toContain('"threshold":300');
    expect(screens.join(" ")).not.toContain("private-transport-detail");
  });
