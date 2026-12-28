/** Управление через настоящий LunaClient с транспортом в памяти, без fetch в сеть. */
import { describe, expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import type { ChannelStatus, ScheduledTask, ScheduleInput, SessionStatusRow } from "@luna/protocol";
import { filterCommands } from "@luna/react";
import {
  builtins,
  type CommandEnv,
  commandKind,
  dispatch,
  listCommands,
} from "../src/commands/index.ts";
import { MANAGEMENT, terminalCommands } from "../src/commands/management.ts";
import { helpMarkdown } from "../src/tui/command-effects.ts";
import { allowedWhileBusy } from "../src/tui/input.tsx";
import { type Host, localServer } from "../src/tui/management/host.ts";
import { runManagement } from "../src/tui/management/index.ts";

const connected: ChannelStatus = {
  state: "connected",
  binding: "first",
  account: "@owner · 84",
  bot: "demo_bot",
  projects: [{ path: "/a", access: "read" }],
};
const row: SessionStatusRow = {
  id: "1",
  title: "Задача",
  workdir: "/a",
  updated: 1,
  status: "waiting",
};
const task: ScheduledTask = {
  id: "t",
  sessionId: "1",
  project: "a",
  profile: "Основной",
  access: "ask",
  title: "Проверка",
  text: "Сформировать отчёт",
  kind: "agent",
  rule: { type: "repeat", days: [2], time: "09:00" },
  zone: "UTC",
  miss: "skip",
  notify: false,
  state: "active",
  revision: 3,
  nextAt: null,
  running: false,
};
const project = {
  name: "a",
  workdir: "/a",
  kind: "project",
  exists: true,
  counts: { done: 0, running: 0, waiting: 0, queued: 0, error: 0 },
};
const settings = {
  provider: "internal",
  model: "selected",
  providers: [{ name: "internal", kind: "custom", has_key: true, default_model: "other" }],
  offline: false,
  access: "ask",
  max_concurrent: null,
  max_concurrent_effective: 1,
  max_cost: null,
  personal_dir: null,
};

function harness(
  answers: (string | null)[],
  respond: (path: string, body: Record<string, unknown>) => unknown,
) {
  const screens: string[] = [];
  const cancelled: (string | null)[] = [];
  const calls: {
    path: string;
    body: Record<string, unknown>;
    redirect?: RequestInit["redirect"];
  }[] = [];
  const opened: string[][] = [];
  const client = new LunaClient({
    baseUrl: "http://127.0.0.1:3500",
    token: "t",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/cancel")) cancelled.push(new URL(url).searchParams.get("expected_run"));
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      calls.push({ path, body, redirect: init.redirect });
      const response = respond(path, body);
      return response instanceof Response ? response : Response.json(response);
    },
  });
  const h: Host = {
    client,
    env: {},
    sessionId: "1",
    workdir: "/a",
    closed: false,
    offline: false,
    async pick(title, options) {
      screens.push(title, ...options.map((o) => o[1]));
      const answer = answers.shift() ?? null;
      if (answer !== null && !options.some(([id]) => id === answer)) throw Error("Нет действия");
      return answer;
    },
    async input(title) {
      screens.push(title);
      return answers.shift() ?? null;
    },
    async review(title, body, action) {
      screens.push(title, body);
      return !action || answers.shift() === "yes";
    },
    async secret(_provider, save) {
      await save("fake-token");
      return true;
    },
    open: (dir, sid) => {
      opened.push([dir, sid]);
    },
    notice: (text) => {
      screens.push(text);
    },
    command: async (line) => {
      screens.push(line);
    },
    refresh: async () => {},
    setOffline: () => {},
    setChannels: () => {},
  };
  return { h, screens, calls, opened, cancelled };
}

describe("Команды терминала", () => {
  test("справка /access не предлагает edits даже со старым списком команд", () => {
    const old = [{ name: "/access", help: "ask, edits, auto, full", kind: "mutate" as const }];
    for (const russian of [false, true]) {
      const commands = terminalCommands(old, false, russian);
      expect(commands[0]?.help).toContain("ask, auto, full");
      expect(commands[0]?.help).not.toContain("edits");
    }
  });

  test("реестр, справка и подсказки сохраняют 38 команд, новые имена не запускают шаблоны", async () => {
    const userCommands = new Map([
      ["channels", { name: "channels", body: "unsafe", description: "команда проекта" }],
    ]);
    const commands = terminalCommands(listCommands(userCommands), true, true);
    expect(builtins()).toHaveLength(38);
    expect(new Set(commands.map((c) => c.name)).size).toBe(38 + Object.keys(MANAGEMENT).length);
    const help = helpMarkdown(commands);
    for (const { name } of commands) {
      expect(filterCommands(name, commands).some((c) => c.name === name)).toBe(true);
      expect(help).toContain(`\`${name}\``);
    }
    expect(help).toContain("справка по командам");
    expect(commandKind("/channels", userCommands)).toBe("ui");
    const env = { userCommands } as unknown as CommandEnv;
    expect((await dispatch(env, "/channels hello")).prompt).toBeNull();
    expect((await dispatch(env, "/commands")).text).toContain("переименуйте");
    expect(terminalCommands(commands, false, true).some((c) => c.name === "/channels")).toBe(false);
    expect(allowedWhileBusy("/tasks", commands)).toBe(true);
    expect(allowedWhileBusy("/channels", commands)).toBe(false);
  });

  test("вне loopback, в офлайне и при закрытой политике не запрашиваем канал", async () => {
    for (const value of [
      "http://localhost.evil",
      "http://127.0.0.1@host",
      "https://user@localhost",
      "http://192.168.1.1",
    ])
      expect(localServer(value)).toBe(false);
    for (const flags of [{ offline: true }, { closed: true }]) {
      const { h, calls } = harness([], () => connected);
      await expect(runManagement({ ...h, ...flags }, "/channels")).rejects.toThrow("недоступен");
      expect(calls).toHaveLength(0);
    }
    const { h, calls, screens } = harness([], () => ({ state: "closed", projects: [] }));
    await expect(runManagement(h, "/channels")).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(screens).toEqual([]);
  });

  test("права выдаются только выбранной привязке и явным проектам", async () => {
    const { h, calls, screens } = harness(["projects", "0", "edit", "save", "yes"], (path) =>
      path === "/projects"
        ? { projects: [project, { ...project, kind: "personal", workdir: "/home" }] }
        : connected,
    );
    await runManagement(h, "/channels");
    expect(screens.join(" ")).not.toMatch(/Все проекты и чаты|\/home|Подключение ·/);
    expect(screens.join(" ")).toContain("Выбранные проекты");
    expect(calls.at(-1)?.body).toEqual({
      action: "projects",
      projectMode: "selected",
      binding: "first",
      projects: [{ path: "/a", access: "edit" }],
    });
  });
  test("/channels · смена управления требует проверки владельца и подтверждения", async () => {
    const status = { ...connected, control: "limited", revision: "shown" };
    const { h, calls, screens } = harness(
      ["control", "session", "no", "control", "limited", "control", "session", "yes"],
      (_, body) => (body.action ? { ...status, control: body.control, revision: "saved" } : status),
    );
    await runManagement(h, "/channels");
    expect(calls.map((c) => c.body)).toEqual([
      {},
      {
        action: "control",
        binding: connected.binding,
        control: "session",
        expectedRevision: "shown",
      },
    ]);
    for (const text of [
      "Подключение · Ограниченный",
      "Темы отвяжутся от чатов",
      "/access",
      "с телефона",
      "без подтверждения",
      "@owner · 84",
      "только на компьютере",
      "ограничения проектов",
      "Подключение · Как в Luna",
    ])
      expect(screens.join(" ")).toContain(text);
    expect(screens).not.toContain("Полный доступ");
    expect(screens).not.toContain("Управление с подтверждением");
  });

  test("/channels · после перехода со старого режима можно ограничить подключение", async () => {
    const { h, calls, screens } = harness(
      ["control", "session", "yes", "control", "limited", "yes"],
      (_, body) => ({ ...connected, control: body.control ?? "full", revision: "shown" }),
    );
    await runManagement(h, "/channels");
    expect(screens.join(" ")).toContain("Прежний");
    expect(calls.map((c) => c.body.control)).toEqual([undefined, "session", "limited"]);
  });

  test("/channels · смена режима в другом окне без ревизии отменяет сохранение", async () => {
    const statuses = [
      { ...connected, control: "ask" },
      { ...connected, control: "limited" },
    ];
    const { h, calls } = harness(["control", "session", "yes"], () => statuses.shift());
    await expect(runManagement(h, "/channels")).rejects.toThrow("изменились");
    expect(calls.map((c) => c.body)).toEqual([{}, {}]);
  });

  test("/channels · объём доступа виден до подтверждения, ограничение задаётся сразу", async () => {
    for (const answer of ["selected", null]) {
      const { h, screens, calls } = harness(["confirm", answer], (_path, body) =>
        body.action
          ? { ...connected, projectMode: "selected", projects: [] }
          : { ...connected, state: "confirm", revision: "shown", projects: [] },
      );
      await runManagement(h, "/channels");
      const prompt = screens.find((line) => line.includes("Привязать этот личный чат?"));
      for (const text of [
        "@owner · 84",
        "будущие",
        "Личное",
        "по запросу",
        "Как в Luna",
        "/access",
        "без подтверждения",
        "Выбранные проекты",
      ])
        expect(prompt).toContain(text);
      expect(screens.join(" ")).toContain("Все проекты и чаты");
      if (answer) {
        expect(calls.map((c) => c.body)).toEqual([
          {},
          {
            action: "confirm",
            account: connected.account,
            expectedRevision: "shown",
            projectMode: "selected",
          },
        ]);
        expect(screens.join(" ")).toContain("только личный чат бота");
      } else expect(calls).toHaveLength(1);
    }
  });

  test("/channels · ограничение из all начинает с пустого списка, новую папку можно добавить без чатов", async () => {
    const status = {
      ...connected,
      projectMode: "all",
      revision: "all-r",
      projects: ["/a", "/b"].map((path) => ({ path, access: "edit", chats: true })),
    };
    for (const steps of [[], ["1", "read", "1", "chats", "yes"]]) {
      const { h, calls, screens } = harness(["projects", ...steps, "save", "yes"], (path) =>
        path === "/projects"
          ? {
              projects: [
                project,
                { ...project, kind: "personal", workdir: "/personal" },
                { ...project, workdir: "/b" },
              ],
            }
          : status,
      );
      await runManagement(h, "/channels");
      expect(screens[0]).toContain("Все проекты и чаты");
      expect(screens).toContain("Нет · /a");
      expect(screens).toContain("Нет · /b");
      expect(screens.join(" ")).not.toContain("/personal");
      expect(calls.at(-1)?.body).toEqual({
        action: "projects",
        binding: "first",
        expectedRevision: "all-r",
        projectMode: "selected",
        projects: steps.length ? [{ path: "/b", access: "read", chats: false }] : [],
      });
    }
  });

  test("/channels · переход ко всем после согласия без загрузки или передачи списка папок", async () => {
    const status = { ...connected, projectMode: "selected", revision: "current" };
    for (const answer of ["yes", "no"]) {
      const { h, calls, screens } = harness(["all", answer], (_path, body) =>
        body.action ? { ...connected, projectMode: "all", projects: [] } : status,
      );
      await runManagement(h, "/channels");
      expect(screens.join(" ")).toContain("будущие");
      expect(calls.every((c) => c.path === "/channels")).toBe(true);
      if (answer === "yes") {
        expect(calls.at(-1)?.body).toEqual({
          action: "projects",
          binding: "first",
          expectedRevision: "current",
          projectMode: "all",
          projects: [],
        });
        expect(screens.filter((s) => s.includes("подключён")).at(-1)).toContain(
          "Все проекты и чаты",
        );
      } else expect(calls).toHaveLength(1);
    }
  });

  test("/channels · смена режима без ревизии блокирует подтверждённую запись", async () => {
    let reads = 0;
    const { h, calls } = harness(["all", "yes"], () => ({
      ...connected,
      projectMode: ++reads === 1 ? "selected" : "all",
    }));
    await expect(runManagement(h, "/channels")).rejects.toThrow("изменились");
    expect(calls.map((c) => c.body)).toEqual([{}, {}]);
  });
  test("/channels · Чаты проекта включаются для одной папки с явным подтверждением", async () => {
    const status = {
      ...connected,
      revision: "shown",
      projects: [
        { path: "/a", access: "read" },
        { path: "/b", access: "edit", chats: true },
      ],
    };
    const { h, calls, screens } = harness(
      ["projects", "0", "chats", "yes", "save", "yes"],
      (path) =>
        path === "/projects" ? { projects: [project, { ...project, workdir: "/b" }] } : status,
    );
    await runManagement(h, "/channels");
    const hint = screens.find((line) => line.includes("/chats"));
    for (const text of ["/a", "@owner", "владельцу бота", "текстовые сообщения", "без вложений"])
      expect(hint).toContain(text);
    expect(screens).toContain("Чаты проекта · выкл.");
    expect(screens.some((line) => line.includes("чаты вкл. · /a"))).toBe(true);
    expect(calls.at(-1)?.body).toEqual({
      action: "projects",
      projectMode: "selected",
      binding: "first",
      expectedRevision: "shown",
      projects: [
        { path: "/a", access: "read", chats: true },
        { path: "/b", access: "edit", chats: true },
      ],
    });
  });
  test("/channels · отказ, смена прав, выключение чатов и повторное добавление папки", async () => {
    const status = { ...connected, projects: [{ path: "/a", access: "read", chats: true }] };
    for (const [steps, expected] of [
      [["0", "chats", "no", "0", "edit"], { path: "/a", access: "edit", chats: true }],
      [["0", "chats", "yes"], { path: "/a", access: "read", chats: false }],
      [["0", "none", "0", "read"], { path: "/a", access: "read", chats: true }],
    ] as const) {
      const { h, calls } = harness(["projects", ...steps, "save", "yes"], (path) =>
        path === "/projects" ? { projects: [project] } : status,
      );
      await runManagement(h, "/channels");
      expect(calls.at(-1)?.body.projects).toEqual([expected]);
    }
  });
  test("/channels · у новой папки чаты включены в черновике, до сохранения нет записи", async () => {
    const { h, calls, screens } = harness(
      ["projects", "0", "edit", "0", null, "save", "yes"],
      (path) => (path === "/projects" ? { projects: [project] } : { ...connected, projects: [] }),
    );
    await runManagement(h, "/channels");
    expect(screens).toContain("Чаты проекта · вкл.");
    expect(calls.filter((c) => c.body.action)).toHaveLength(1);
    expect(calls.at(-1)?.body.projects).toEqual([{ path: "/a", access: "edit", chats: true }]);
  });
  test("/channels · без ревизии нельзя восстановить отозванные чаты другой папки", async () => {
    let reads = 0;
    const { h, calls } = harness(["projects", "0", "edit", "save", "yes"], (path) => {
      if (path === "/projects") return { projects: [project, { ...project, workdir: "/b" }] };
      return {
        ...connected,
        projects: [...connected.projects, { path: "/b", access: "read", chats: ++reads === 1 }],
      };
    });
    await expect(runManagement(h, "/channels")).rejects.toThrow("изменились");
    expect(calls.every((c) => !c.body.action)).toBe(true);
  });
  test("смена привязки во время проверки блокирует запись", async () => {
    let read = 0;
    const { h, calls } = harness(["projects", "none", "yes"], (path) =>
      path === "/projects" ? { projects: [project] } : { ...connected, binding: String(++read) },
    );
    await expect(runManagement(h, "/channels")).rejects.toThrow("изменились");
    expect(calls.every((c) => !c.body.action)).toBe(true);
  });
  test("конфликт ревизии /channels не повторяет операцию с новыми правами", async () => {
    for (const action of ["projects", "unlink", "disable", "test", "setup"]) {
      const answers = action === "projects" ? [action, "none", "yes"] : [action, "yes"];
      let revision = "shown";
      const { h, calls, screens } = harness(answers, (path, body) => {
        if (path === "/projects") {
          revision = "new";
          return { projects: [project] };
        }
        return body.action
          ? { ...connected, revision: "new", error: "Настройки Telegram изменились. fake-token" }
          : { ...connected, revision };
      });
      await expect(runManagement(h, "/channels")).rejects.toThrow("изменились");
      expect(calls.filter((c) => c.body.action).map((c) => c.body)).toEqual([
        {
          action,
          expectedRevision: "shown",
          ...(action === "projects"
            ? { binding: "first", projectMode: "selected", projects: [] }
            : {}),
          ...(action === "setup" ? { token: "fake-token" } : {}),
        },
      ]);
      expect(screens.join(" ")).not.toMatch(/fake-token|Тест отправлен/);
    }
  });
  test("/channels берёт ревизию показанного аккаунта после обновления и каждого изменения", async () => {
    const statuses = [
      { state: "off", projects: [], revision: "start" },
      { state: "pairing", bot: connected.bot, projects: [], revision: "link" },
      { ...connected, state: "confirm", revision: "candidate" },
      { ...connected, revision: "active" },
      { ...connected, state: "disabled", revision: "paused" },
      { ...connected, revision: "resumed" },
    ];
    const { h, calls, screens } = harness(
      ["setup", "refresh", "confirm", "all", "disable", "yes", "enable"],
      () => statuses.shift(),
    );
    await runManagement(h, "/channels");
    const active = screens.findIndex((text) => text.startsWith("Telegram · подключён"));
    expect(screens[active]).toContain("Выбранные проекты");
    expect(screens.slice(active).join(" ")).not.toContain("Все проекты и чаты");
    expect(calls.filter((c) => c.body.action).map((c) => c.body)).toEqual([
      { action: "setup", token: "fake-token", expectedRevision: "start" },
      { action: "confirm", account: connected.account, expectedRevision: "candidate" },
      { action: "disable", expectedRevision: "active" },
      { action: "enable", expectedRevision: "paused" },
    ]);
  });
  test("отказ от отвязки и истёкшая ссылка не меняют канал", async () => {
    const a = harness(["unlink", "no"], () => connected);
    await runManagement(a.h, "/channels");
    expect(a.calls).toHaveLength(1);
    const b = harness([], () => ({ ...connected, state: "confirm", expiresAt: 1 }));
    await runManagement(b.h, "/channels");
    expect(b.screens.join(" ")).toContain("Срок истёк");
    expect(b.screens).not.toContain("Сверить аккаунт и доступ");
    expect(b.calls).toHaveLength(1);
  });
  test("ввод токена остаётся в теле POST, redirect запрещён, текст внешней ошибки скрыт", async () => {
    const { h, calls, screens } = harness(["setup"], (_path, body) => ({
      state: "off",
      projects: [],
      ...(body.token ? { error: "fake-token webhook" } : {}),
    }));
    await runManagement(h, "/channels");
    expect(calls.at(-1)).toEqual({
      path: "/channels",
      body: { action: "setup", token: "fake-token" },
      redirect: "error",
    });
    expect(screens.join(" ")).not.toContain("fake-token");
    expect(screens.join(" ")).toContain("Бот уже занят");
  });
  test("отзыв доверия и подключение папки требуют отдельного согласия", async () => {
    const a = harness(["0", "remove", "yes"], (path) =>
      path === "/projects" ? { projects: [{ ...project, workdir: "/b" }] } : { sessions: [] },
    );
    await runManagement(a.h, "/projects");
    expect(a.calls.map((c) => c.path)).toEqual(["/projects", "/sessions", "/projects"]);
    const b = harness(["add", "/tmp/project", "no"], () => ({ projects: [] }));
    await runManagement(b.h, "/projects");
    expect(b.calls).toHaveLength(1);
  });
  test("новый личный чат не доверяет HOME, USERPROFILE или корню", async () => {
    for (const dir of ["/tmp/home", "/tmp/profile", "/"]) {
      const { h, calls, opened } = harness(["personal", "yes"], (path) => {
        if (path === "/projects") return { projects: [] };
        if (path === "/settings")
          return { ...settings, personal_dir: dir, personal_dir_source: "env" };
        return { workdir: dir, id: "p" };
      });
      h.env = { HOME: "/tmp/home", USERPROFILE: "/tmp/profile", LUNA_PERSONAL_DIR: dir };
      await expect(runManagement(h, "/projects")).rejects.toThrow("отдельную папку");
      expect(calls.map((c) => c.path)).toEqual(["/projects", "/settings"]);
      expect(opened).toEqual([]);
    }
  });
  test("для своей личной папки проверяем согласие и неизменность пути", async () => {
    for (const mode of ["refuse", "changed", "ok"]) {
      const dir = "/tmp/chats";
      let reads = 0;
      const { h, calls, screens, opened } = harness(
        ["personal", mode === "refuse" ? "no" : "yes"],
        (path) => {
          if (path === "/projects") return { projects: [] };
          if (path === "/settings")
            return {
              ...settings,
              personal_dir: ++reads > 1 && mode === "changed" ? "/tmp/other" : dir,
              personal_dir_source: "config",
            };
          return { workdir: dir, id: "p" };
        },
      );
      if (mode === "changed")
        await expect(runManagement(h, "/projects")).rejects.toThrow("изменил");
      else await runManagement(h, "/projects");
      expect(screens.join(" ")).toContain("chats");
      expect(calls.filter((c) => c.path === "/sessions")).toHaveLength(mode === "ok" ? 1 : 0);
      expect(opened).toEqual(mode === "ok" ? [[dir, "p"]] : []);
    }
  });
  test("личная папка сменилась после подтверждения: передаём показанный путь и не открываем чат", async () => {
    const dir = "/tmp/chats";
    const { h, calls, opened } = harness(["personal", "yes"], (path) => {
      if (path === "/projects") return { projects: [] };
      if (path === "/settings")
        return { ...settings, personal_dir: dir, personal_dir_source: "config" };
      return Response.json({ error: "personal_dir_changed" }, { status: 409 });
    });
    await expect(runManagement(h, "/projects")).rejects.toThrow("изменилась");
    expect(calls.at(-1)?.body).toEqual({ personal: true, expected_personal_dir: toAbsPath(dir) });
    expect(opened).toEqual([]);
  });
  test("профиль проверяет reviewId и повторно спрашивает о доступе к истории", async () => {
    const ref = { id: "editor", scope: "user" };
    const card = {
      record: {
        ref,
        revision: "r",
        spec: {
          name: "Редактор",
          instructions: "",
          target: "inherit",
          capabilities: ["read"],
          components: [],
          plugins: [],
          delegates: [],
        },
      },
      recipients: [{ role: "model", provider: "local", model: "test", address: "local" }],
      missing: [],
      blocked: [],
      available: [],
      reviewId: "next",
    };
    let count = 0;
    const { h, calls } = harness(["0", "yes", "yes"], (path) => {
      if (path.endsWith("/state"))
        return {
          lead_profile: {
            ref,
            revision: "prev",
            name: "Текущий",
            reviewId: "old",
            status: "ready",
          },
        };
      if (path.endsWith("/profiles"))
        return { cards: [card], components: [], delegates: [], providers: [] };
      return count++ === 0
        ? Response.json({ error: "profile_confirm_history" }, { status: 409 })
        : card;
    });
    await runManagement(h, "/profiles");
    expect(calls.filter((c) => c.path.endsWith("/apply")).map((c) => c.body)).toEqual(
      [false, true].map((confirmHistory) => ({
        expected: "old",
        choice: { ref, revision: "r", reviewId: "next" },
        confirmHistory,
      })),
    );
  });
  test("настройки не запрашивают каталог и не проверяют модель автоматически", async () => {
    const offline = { ...settings, offline: true };
    const { h, calls, screens } = harness(
      ["providers", "internal", "catalog", "0", "yes"],
      () => offline,
    );
    await runManagement({ ...h, closed: true }, "/settings");
    expect(calls.map((c) => c.path)).toEqual(["/settings"]);
    expect(screens).toContain("/model internal selected");
    expect(screens.join(" ")).not.toContain("Проверить подключение");
    const b = harness(["yes"], () => offline);
    await runManagement(b.h, "/network");
    expect(b.calls.at(-1)?.body).toEqual({ offline: false });
  });
  test("успешный каталог не маскирует отказ генерации, текст ошибки не раскрывается", async () => {
    for (const error of ["chat: HTTP 401 fake-token", null]) {
      const { h, screens, calls } = harness(["providers", "internal", "test", "yes"], (path) =>
        path === "/settings"
          ? settings
          : {
              ok: true,
              error,
              latency_ms: 31,
              models: ["selected"],
              tools: "unknown",
              context: null,
            },
      );
      await runManagement(h, "/settings");
      expect(calls.at(-1)?.path).toBe("/providers/check");
      expect(screens.includes("Проверка прошла.")).toBe(error === null);
      if (error) expect(screens.at(-1)).toContain("ключ");
      expect(screens.join(" ")).not.toContain("fake-token");
    }
  });
  test("запрос подтверждения открывает исходный чат, отмена касается только выбранной задачи", async () => {
    const sessions = [
      row,
      { ...row, id: "2", workdir: "/b", status: "running", activeRunId: "run-1" },
    ];
    const a = harness(["1"], () => ({ sessions }));
    await runManagement(a.h, "/approvals");
    expect(a.opened).toEqual([["/a", "1"]]);
    const b = harness(["2", "stop", "yes"], (path) =>
      path.endsWith("/cancel") ? { cancelled: true } : { sessions },
    );
    await runManagement(b.h, "/tasks");
    expect(b.cancelled).toEqual(["run-1"]);
    expect(b.calls.map((c) => c.path)).toEqual(["/sessions", "/sessions/2/cancel"]);
  });
  test("/stop без ID запуска не посылает безусловную отмену", async () => {
    const { h, calls } = harness(["1", "yes"], () => ({ sessions: [row] }));
    await expect(runManagement(h, "/stop")).rejects.toThrow("запуска");
    expect(calls.map((c) => c.path)).toEqual(["/sessions"]);
  });
});

describe("Планировщик TUI", () => {
  const scheduled = {
    ...task,
    delivery: "both",
    binding: { id: "first", version: 1, projectKey: "/a" },
  };
  test("получатель в просмотре и перед запуском, подтверждением и возобновлением", async () => {
    for (const [action, state] of [
      ["view", "active"],
      ["run", "active"],
      ["approve", "draft"],
      ["resume", "paused"],
    ] as const) {
      const { h, calls, screens } = harness(["0", action, "yes"], (path) => {
        if (path === "/channels") return connected;
        if (path === "/planner") return { tasks: [{ ...scheduled, state }], history: [] };
        return { ok: true };
      });
      await runManagement(h, "/planner");
      expect(screens.find((text) => text.includes(task.text))).toContain(
        "Luna и Telegram · @owner · 84",
      );
      expect(screens.join(" ")).not.toContain("first");
      if (action !== "view") expect(calls.at(-1)?.body).toEqual({ action, revision: 3 });
    }
  });
  test("смена привязки за время подтверждения не запускает задачу", async () => {
    let reads = 0;
    const { h, calls, screens } = harness(["0", "run", "yes"], (path) =>
      path === "/planner"
        ? { tasks: [{ ...scheduled, delivery: "telegram" }], history: [] }
        : ++reads === 1
          ? connected
          : { ...connected, binding: "new", account: "@another" },
    );
    await expect(runManagement(h, "/planner")).rejects.toThrow("Получатель изменился");
    expect(screens.find((text) => text.includes(task.text))).toContain("В Telegram · @owner · 84");
    expect(screens.join(" ")).not.toContain("@another");
    expect(calls.some((c) => c.body.action)).toBe(false);
  });
  test("старая привязка не показывает нового владельца и не допускает запуск", async () => {
    for (const closed of [false, true]) {
      const { h, calls, screens } = harness(["0", "view"], (path) =>
        path === "/planner"
          ? { tasks: [scheduled], history: [] }
          : { ...connected, binding: "second" },
      );
      await runManagement({ ...h, closed }, "/planner");
      expect(screens.join(" ")).not.toMatch(/@owner|Запустить сейчас/);
      expect(screens.find((text) => text.includes(task.text))).toContain("недоступ");
      if (closed) {
        expect(calls.map((c) => c.path)).toEqual(["/planner"]);
        expect(screens.join(" ")).not.toContain("Telegram");
      }
    }
  });
  const create = ["new", "reminder", "Название", "Текст", "once", "2099-01-01", "09:00"];
  const server = (path: string, body: Record<string, unknown>) => {
    if (path === "/channels") return connected;
    if (path === "/planner") return { tasks: [task], history: [] };
    const { expectedBinding: _, ...input } = body;
    return { ...task, ...input };
  };
  test("D9.3 · сигнал сохраняется после подтверждения без пробы и без запроса интервала", async () => {
    const { h, calls, screens } = harness(
      [
        "new",
        "reminder",
        "Релиз",
        "Вышла версия",
        "event",
        "signal",
        "Release",
        "always",
        "save",
        "yes",
      ],
      server,
    );
    await runManagement(h, "/planner");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/sessions/1/schedules"]);
    expect(calls[1]?.body).toMatchObject({
      kind: "reminder",
      delivery: "local",
      notify: true,
      rule: {
        type: "event",
        source: { type: "signal", name: "Release" },
        intervalSeconds: 60,
        condition: { type: "always" },
      },
    });
    expect(screens.find((s) => s.includes("Вышла версия"))).toContain("Release");
    expect(screens.join(" ")).not.toContain("Интервал проверки");
  });
  test("D9.3 · смысловая проба с предупреждением, без запуска задачи и уведомлений", async () => {
    const url = "https://example.com/posts";
    const text = "Вышла модель, исключи слухи";
    const { h, calls, screens } = harness(
      [
        "new",
        "reminder",
        "Релиз",
        "Новая модель",
        "event",
        "web",
        url,
        "posts",
        "900",
        "semantic",
        "а".repeat(513),
        text,
        "preview",
        "save",
        "no",
        null,
      ],
      (path, body) =>
        path.endsWith("/preview")
          ? { status: "match", detail: "Есть совпадение", examples: ["Релиз состоялся"] }
          : server(path, body),
    );
    await runManagement(h, "/planner");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/sessions/1/schedules/preview"]);
    expect(calls[1]?.body).toEqual({
      type: "event",
      source: { type: "web", url, mode: "posts" },
      condition: { type: "semantic", text },
      intervalSeconds: 900,
    });
    const before = screens.slice(0, screens.indexOf("Проба с моделью")).join(" ");
    for (const part of [
      "до 512",
      "фрагменты новых данных",
      "без истории и инструментов",
      "только при наличии данных",
      text,
    ])
      expect(before).toContain(part);
    expect(screens.join(" ")).toContain("Релиз состоялся");
    const review = screens[screens.indexOf("Сохранить расписание?") + 1];
    expect(review).toContain("Один запрос");
    expect(review).not.toContain("без модели");
  });
  test("D9.3 · в закрытой сети смысловое условие файла меняется без проверки и смены источника", async () => {
    const source = {
      type: "file",
      folder: "inbox",
      pattern: "*.txt",
      event: "created",
      recursive: true,
    };
    const old = {
      type: "event",
      source,
      intervalSeconds: 30,
      condition: { type: "semantic", text: "Изменился план" },
    };
    const text = "Поставки отложены";
    const { h, calls, screens } = harness(
      ["0", "edit", "condition", "semantic", text, "save", "yes"],
      (path) =>
        path === "/planner" ? { tasks: [{ ...task, rule: old }], history: [] } : { ok: true },
    );
    await runManagement({ ...h, closed: true, offline: true }, "/planner");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/planner/t"]);
    expect(calls[1]?.body).toMatchObject({
      revision: 3,
      action: "edit",
      input: { rule: { ...old, condition: { type: "semantic", text } } },
    });
    expect(screens.join(" ")).toContain("только при совпадении");
    expect(screens.join(" ")).not.toMatch(/Публичный сайт|Telegram|Интервал проверки/);
  });
  test("D9.3 · в офлайне смысловое условие сигнала даёт только пример API", async () => {
    const { h, calls, screens } = harness(
      [
        "new",
        "agent",
        "Сборки",
        "Проверь отчёт",
        "event",
        "signal",
        "Build",
        "semantic",
        "Сборка провалилась",
        "preview",
        null,
      ],
      (path, body) =>
        path.endsWith("/preview")
          ? {
              status: "empty",
              detail: "Передайте сигнал",
              examples: ["POST /sessions/1/schedules/emit"],
            }
          : server(path, body),
    );
    await runManagement({ ...h, offline: true }, "/planner");
    expect(screens).toContain("Пример запроса API");
    expect(screens.join(" ")).toContain("POST /sessions/1/schedules/emit");
    expect(screens.join(" ")).not.toMatch(
      /Проба с моделью|Публичный сайт|Нет событий для проверки/,
    );
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/sessions/1/schedules/preview"]);
  });
  test("D9.3 · только явная проба CSV в чате исходной задачи, отмена ничего не сохраняет", async () => {
    const { h, calls, screens } = harness(
      [
        "0",
        "edit",
        "when",
        "event",
        "file",
        ".",
        "*.csv",
        "written",
        "tree",
        "15",
        "csv",
        "10,5",
        "preview",
        "save",
        "no",
        null,
      ],
      (path) =>
        path === "/planner"
          ? { tasks: [{ ...task, sessionId: "another" }], history: [] }
          : { status: "match", detail: "Есть совпадение", examples: ["Москва · 15%"] },
    );
    await runManagement(h, "/planner");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/sessions/another/schedules/preview"]);
    expect(calls[1]?.body).toEqual({
      type: "event",
      source: { type: "file", folder: ".", pattern: "*.csv", event: "written", recursive: true },
      intervalSeconds: 15,
      condition: { type: "csv", threshold: 10.5 },
    });
    expect(screens.join(" ")).toContain("Москва · 15%");
  });
  test("D9.3 · подтверждение сайта показывает страницу и получателя, правка сохраняет правило", async () => {
    const url = "https://example.com/posts";
    const rule = {
      type: "event",
      source: { type: "web", url, mode: "posts" },
      intervalSeconds: 180,
      condition: { type: "contains", text: "Луна" },
    };
    const { h, calls, screens } = harness(
      ["0", "edit", "text", "Опиши пост", "save", "yes"],
      (path, body) =>
        path === "/planner"
          ? { tasks: [{ ...scheduled, rule }], history: [] }
          : path.endsWith("/t")
            ? { ok: true }
            : server(path, body),
    );
    await runManagement(h, "/planner");
    const review = screens.find((s) => s.includes("Опиши пост"));
    for (const part of [url, "180 с", "Луна", "@owner"]) expect(review).toContain(part);
    expect(calls.some((c) => c.path.endsWith("/preview"))).toBe(false);
    expect(calls.at(-1)?.body).toMatchObject({
      revision: 3,
      action: "edit",
      input: { rule, expectedBinding: "first", notify: false, delivery: "both" },
    });
  });
  test("D9.3 · создание правила для страницы и отказ от непубличного адреса без пробы", async () => {
    const start = ["new", "agent", "Обзор", "Опиши разницу", "event", "web"];
    const url = "https://example.com/updates";
    const good = harness(
      [...start, url, "change", "60", "any", "Луна, Марс", "save", "yes"],
      server,
    );
    await runManagement(good.h, "/planner");
    expect(good.calls.at(-1)?.body.rule).toEqual({
      type: "event",
      source: { type: "web", url, mode: "change" },
      intervalSeconds: 60,
      condition: { type: "any", text: "Луна, Марс" },
    });
    const bad = harness([...start, "https://localhost/"], server);
    await runManagement(bad.h, "/planner");
    expect(bad.calls).toHaveLength(1);
    expect(bad.screens).toContain("Проверьте адрес");
  });
  test("по умолчанию только локально, даже с активной привязкой", async () => {
    const { h, calls } = harness([...create, "save", "yes"], server);
    await runManagement(h, "/planner");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/sessions/1/schedules"]);
    expect(calls.at(-1)?.body.delivery).toBe("local");
    expect(calls.at(-1)?.body.expectedBinding).toBeUndefined();
  });
  test("внешняя доставка с проверкой binding, напоминание нельзя оставить только в журнале", async () => {
    const { h, calls, screens } = harness([...create, "delivery", "both", "save", "yes"], server);
    await runManagement(h, "/planner");
    expect(calls.at(-1)?.body).toMatchObject({
      expectedBinding: "first",
      delivery: "both",
      kind: "reminder",
    });
    expect(screens).not.toContain("Только в журнал");
  });
  test("в закрытом контуре даже меню доставки не читает привязку", async () => {
    const { h, calls, screens } = harness([...create, "delivery"], server);
    await runManagement({ ...h, closed: true }, "/planner");
    expect(calls).toHaveLength(1);
    expect(screens.join(" ")).not.toMatch(/Telegram|\/channels/);
  });
  test("смена привязки перед сохранением требует заново выбрать получателя", async () => {
    let read = 0;
    const { h, calls, screens } = harness(
      [...create, "delivery", "telegram", "save"],
      (path, body) =>
        path === "/channels" ? { ...connected, binding: String(++read) } : server(path, body),
    );
    await runManagement(h, "/planner");
    expect(calls.some((c) => c.path.endsWith("schedules"))).toBe(false);
    expect(screens).toContain("Выберите получателя");
  });
  test("перенос старой задачи не меняет notify и адрес, сохраняется revision", async () => {
    const { h, calls } = harness(
      ["0", "edit", "when", "repeat", "1,7", "13:15", "save", "yes"],
      (p, b) => (p.endsWith("/t") ? { ok: true } : server(p, b)),
    );
    await runManagement(h, "/planner");
    const change = calls.at(-1)?.body;
    expect(change).toMatchObject({
      revision: 3,
      action: "edit",
      input: { notify: false, rule: { days: [1, 0], time: "13:15" } },
    });
    expect((change?.input as ScheduleInput | undefined)?.delivery).toBeUndefined();
  });
  test("повтор неизвестной доставки не вызывает повторного запуска", async () => {
    const run = {
      id: "result",
      taskId: "t",
      sessionId: "1",
      title: "Отчёт",
      project: "a",
      profile: "Основной",
      at: 1,
      status: "ok",
      detail: "готово",
      deliveries: { local: "sent", telegram: "unknown", attempt: 2 },
    };
    const { h, calls, screens } = harness(["history", "result", "retry", "yes"], (p) =>
      p === "/planner" ? { tasks: [], history: [run] } : { ok: true },
    );
    await runManagement(h, "/planner");
    expect(screens.join(" ")).toContain("возможен дубль");
    expect(calls.map((c) => c.path)).toEqual(["/planner", "/planner/runs/result/retry"]);
    expect(calls.at(-1)?.body).toEqual({ attempt: 2 });
  });
});
