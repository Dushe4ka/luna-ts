/** Установка и интерактивный запуск. Вместо сокета запросы клиента принимает локальный Hono. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EventLog, ProjectIndex, toAbsPath, userStateDir } from "@luna/core";
import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import { profile, ready } from "../src/cli/setup-profile.ts";
import { type CliDeps, main } from "../src/cli.ts";
import { discovery, modelGroups } from "../src/commands/model.ts";
import { configPath } from "../src/config/config.ts";
import { credentialsPath, getApiKey } from "../src/config/credentials.ts";
import { fallbackModels, knownModels } from "../src/config/model-discovery.ts";
import { PROVIDERS } from "../src/config/providers.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import type { TuiLaunch } from "../src/tui/run.tsx";
import { makeApp, makeEnv } from "./support/server.ts";

let root: string;
let deps: CliDeps;
let app: LunaApp | undefined;
let prompts: string[];
let replies: string[];
let secrets: string[];
let output: string;
let errors: string;
let requests: string[];
let launches: TuiLaunch[];
const fake = "dummy-value-for-setup";
const escaped = "\u001b";
const original = discovery.listModels;
const read = async (prompt: string, inputs: string[]) => {
  prompts.push(prompt);
  const answer = inputs.shift();
  if (answer === undefined) throw new Error("end");
  return answer;
};

beforeEach(() => {
  const { tmp, env } = makeEnv("luna-d91-");
  root = tmp;
  prompts = [];
  replies = [];
  secrets = [];
  requests = [];
  launches = [];
  output = errors = "";
  const cwd = join(tmp, "unknown");
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".luna.toml"), "[broken");
  deps = {
    env,
    cwd,
    isTty: true,
    ask: (q) => read(q, replies),
    readSecret: (q) => read(q, secrets),
    out: (s) => {
      output += s;
    },
    err: (s) => {
      errors += s;
    },
    detectDark: async () => false,
    tuiLaunch: async (launch) => {
      launches.push(launch);
      return 0;
    },
    connect: async () => ({ url: "http://127.0.0.1:6543", token: "t" }),
    fetch: async (url, init) => {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      expect(init.redirect).toBe("manual");
      app ??= makeApp(env, {
        providerFetch: async () => {
          throw new Error("network disabled");
        },
      });
      return app.fetch(new Request(url, init));
    },
  };
});
afterEach(async () => {
  discovery.listModels = original;
  if (app) await shutdown(app);
  app = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
function config(text: string) {
  const file = configPath(deps.env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function checkTrust(path: string) {
  const index = new ProjectIndex(String(deps.env.LUNA_DB), { readonly: true });
  try {
    return index.isTrusted(toAbsPath(path));
  } finally {
    index.close();
  }
}

test("до доверия: Esc после ввода ключа не трогает файлы, сервер и проект", async () => {
  const before = "# keep\n[ui]\ntheme='daymoon'\n";
  config(before);
  replies.push("key", "model", "test-model", escaped);
  secrets.push(fake);
  expect(await main([], deps)).toBe(130);
  expect(prompts[0]).toContain("Провайдер");
  expect(prompts.join("")).not.toContain("Доверять");
  expect(prompts.join("") + errors + output).not.toContain(fake);
  expect(requests).toEqual([]);
  expect(readFileSync(configPath(deps.env), "utf8")).toBe(before);
  expect(existsSync(credentialsPath(deps.env))).toBe(false);
  expect(existsSync(String(deps.env.LUNA_DB))).toBe(false);
});

test("первый запуск без проекта: ключ через credentials, чат в Личном, повтор без мастера", async () => {
  config("# keep\n[ui]\ntheme='daymoon'\n");
  replies.push("provider", "openai", "openai_chat", "model", "manual-id", "key", "open");
  secrets.push(fake);
  expect(await main([], deps)).toBe(0);
  const personal = toAbsPath(join(userStateDir(deps.env), "personal"));
  expect(launches[0]?.props).toMatchObject({
    workdir: personal,
    provider: "openai_chat",
    model: "manual-id",
    themeChoice: "daymoon",
  });
  expect(checkTrust(deps.cwd)).toBe(false);
  expect(getApiKey("openai_chat", deps.env) === fake).toBe(true);
  if (process.platform !== "win32")
    expect(statSync(credentialsPath(deps.env)).mode & 0o777).toBe(0o600);
  const saved = readFileSync(configPath(deps.env), "utf8");
  expect(saved).toContain("# keep");
  expect(output + errors + saved + prompts.join("")).not.toContain(fake);
  expect(requests).toContain("POST /credentials");
  expect(requests.some((r) => r.includes("/providers/"))).toBe(false);
  prompts = [];
  replies.push("p");
  expect(await main([], deps)).toBe(0);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("чат без проекта");
  expect(launches[1]?.props.model).toBe("manual-id");
});

test("готовая модель из профиля не читает проект в HOME, даже при доверии", async () => {
  config("[model]\nprovider='ollama'");
  deps.cwd = String(deps.env.HOME);
  writeFileSync(join(deps.cwd, ".luna.toml"), "[broken");
  const index = new ProjectIndex(String(deps.env.LUNA_DB));
  index.trust(toAbsPath(deps.cwd));
  index.close();
  expect(await main([], deps)).toBe(0);
  expect(prompts).toEqual([]);
  expect(launches[0]?.props.workdir).toBe(toAbsPath(join(userStateDir(deps.env), "personal")));
  deps.env.LUNA_PERSONAL_DIR = deps.cwd;
  expect(await main([], deps)).toBe(2);
  expect(launches).toHaveLength(1);
});

test("личный чат через p продолжает работу по ID без доверия и чтения текущего проекта", async () => {
  config("[model]\nprovider='ollama'");
  replies.push("p");
  expect(await main([], deps)).toBe(0);
  const first = launches[0]?.props;
  if (!first) throw new Error("нет личного чата");
  prompts = [];
  const before = [...requests];
  expect(await main(["--resume", first.sessionId], deps)).toBe(0);
  expect(prompts).toEqual([]);
  expect(checkTrust(deps.cwd)).toBe(false);
  expect(requests).toEqual(before);
  expect(launches[1]?.props).toMatchObject({
    sessionId: first.sessionId,
    workdir: first.workdir,
    provider: "ollama",
  });
});

test("LUNA_PERSONAL_DIR=HOME: старт из HOME, выбор p и --resume не выдают доверие", async () => {
  config("[model]\nprovider='ollama'");
  const home = String(deps.env.HOME);
  deps.env.LUNA_PERSONAL_DIR = home;
  writeFileSync(join(home, ".luna.toml"), "[broken");
  replies.push("p");
  expect(await main([], deps)).toBe(2);
  expect(await main([], { ...deps, cwd: home })).toBe(2);
  const log = new EventLog(String(deps.env.LUNA_DB));
  const id = log.create(toAbsPath(home));
  log.close();
  expect(await main(["--resume", id], deps)).toBe(2);
  expect(prompts).toHaveLength(1);
  expect(checkTrust(home)).toBe(false);
  expect(checkTrust(deps.cwd)).toBe(false);
  expect(launches).toEqual([]);
  expect(requests).toEqual([]);
});

test("LUNA_PERSONAL_DIR=HOME только на сервере: запрос создания чата не уходит", async () => {
  config("[model]\nprovider='ollama'");
  const home = String(deps.env.HOME);
  app = makeApp({ ...deps.env, LUNA_PERSONAL_DIR: home });
  replies.push("p");
  expect(await main([], deps)).toBe(1);
  expect(requests).toEqual(["GET /settings"]);
  expect(checkTrust(home)).toBe(false);
  expect(launches).toEqual([]);
});

test("смена папки на сервере после GET /settings не создаёт чат и не выдаёт доверие", async () => {
  config("[model]\nprovider='ollama'");
  const changed = join(root, "другой каталог");
  const send = deps.fetch;
  if (!send) throw new Error("missing transport");
  deps.fetch = async (url, init) => {
    if (url.endsWith("/sessions") && init.method === "POST") {
      config(`[model]\nprovider='ollama'\n[personal]\ndir=${JSON.stringify(changed)}`);
    }
    return send(url, init);
  };
  replies.push("p");
  expect(await main([], deps)).toBe(1);
  expect(requests).toEqual(["GET /settings", "POST /sessions"]);
  expect(errors).toContain("изменилась");
  expect(launches).toEqual([]);
  expect(existsSync(changed)).toBe(false);
  expect(checkTrust(changed)).toBe(false);
});

test("язык из настроек доходит до TUI, даже если LANG отличается", async () => {
  config("[model]\nprovider='ollama'\n[agent]\nlanguage='ru'");
  deps.env.LANG = "en_US.UTF-8";
  replies.push("p");
  expect(await main([], deps)).toBe(0);
  expect(launches[0]?.props.language).toBe("ru");
});

test("offline: доверенный проект с ключом публичной модели требует настройки", async () => {
  config("[network]\noffline=true\n[model]\nprovider='anthropic'");
  deps.env.ANTHROPIC_API_KEY = fake;
  writeFileSync(join(deps.cwd, ".luna.toml"), "[model]\nprovider='anthropic'");
  const index = new ProjectIndex(String(deps.env.LUNA_DB));
  index.trust(toAbsPath(deps.cwd));
  index.close();
  expect(await main(["setup", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({ state: "setup" });
  replies.push(escaped);
  expect(await main([], deps)).toBe(130);
  expect(prompts[0]).toContain("Провайдер");
  expect(await main(["--provider", "anthropic"], deps)).toBe(2);
  expect(launches).toEqual([]);
  expect(requests).toEqual([]);
  expect(await main(["--provider", "ollama"], deps)).toBe(0);
  expect(launches[0]?.props.provider).toBe("ollama");
});

test("intranet: список и пробный запрос доступны только для разрешённого DNS и пути", async () => {
  const base = "https://model.corp:8443/internal/v1";
  const policy = join(root, "policy.json");
  deps.env.LUNA_PLUGIN_POLICY_FILE = policy;
  writeFileSync(policy, JSON.stringify({ mode: "intranet", targets: { model: [base] } }));
  const expected = [`${base}/models`, `${base}/models`, `${base}/chat/completions`];
  const calls: string[] = [];
  const transport: unknown[] = [];
  app = makeApp(deps.env, {
    providerFetch: async (url, init) => {
      calls.push(url);
      transport.push(init);
      return url.endsWith("/models")
        ? Response.json({ data: [{ id: "demo" }] })
        : Response.json({ choices: [{ message: { content: "ok" } }] });
    },
  });
  replies.push(
    "url",
    base,
    "list",
    "model",
    "demo",
    "test",
    "url",
    `${base}/other`,
    "list",
    "test",
    escaped,
  );
  expect(await main(["setup"], deps)).toBe(130);
  expect(calls).toEqual(expected);
  expect(requests).toEqual(["POST /providers/models", "POST /providers/check"]);
  expect(prompts.join("")).toContain("Модель ответила");
  expect(prompts.join("")).not.toContain("Telegram");
  expect(existsSync(credentialsPath(deps.env))).toBe(false);

  config(`[model]
provider='office'
[provider.custom.office]
base_url='${base}'
default_model='demo'`);
  calls.length = 0;
  prompts = [];
  replies.push("list", "test", escaped);
  expect(await main(["setup"], deps)).toBe(130);
  expect(calls).toEqual(expected);
  for (const init of transport) expect(init).toMatchObject({ redirect: "manual", proxy: false });
  expect(prompts.join("")).toContain("Модель ответила");
});

test("offline: свой сервер без ключа, каталог не обязателен, смена адреса удаляет черновик ключа", async () => {
  config("[network]\noffline=true");
  replies.push(
    "url",
    "http://localhost:9999/v1",
    "key",
    "url",
    "https://example.invalid/v1",
    "model",
    "internal-42",
    "list",
    "save",
  );
  secrets.push(fake);
  expect(await main(["setup"], deps)).toBe(0);
  const cfg = profile(deps.env);
  expect(ready(cfg, deps.env)).toBe(true);
  expect(cfg.customProviders[cfg.provider]).toMatchObject({
    baseUrl: "https://example.invalid/v1",
    envVar: null,
  });
  expect(cfg.model).toBe("internal-42");
  expect(requests.some((r) => r.includes("/providers/"))).toBe(false);
  expect(existsSync(credentialsPath(deps.env))).toBe(false);
  expect(prompts.join("")).not.toContain("Telegram");
  expect(launches).toHaveLength(0);
});

test("неизвестный провайдер восстанавливается локально, остальные настройки сохранены", async () => {
  config("[model]\nprovider='old'\n[ui]\ntheme='daymoon'");
  replies.push("provider", "ollama", "model", "one", "save");
  expect(await main(["setup"], deps)).toBe(0);
  expect(profile(deps.env)).toMatchObject({ theme: "daymoon", model: "one", provider: "ollama" });
  expect(requests).toEqual([]);
});

test("сбой явной проверки не затирает конфиг и не печатает ошибку с ключом", async () => {
  const before = "[model]\nprovider='ollama'\nname='old'";
  config(before);
  replies.push("model", "new", "test", escaped);
  deps.fetch = async (url, init) => {
    requests.push(new URL(url).pathname);
    expect(init.redirect).toBe("manual");
    return Response.json({ error: fake }, { status: 403 });
  };
  expect(await main(["setup"], deps)).toBe(130);
  expect(requests).toEqual(["/providers/check"]);
  expect(prompts.at(-1)).toContain("new");
  expect(readFileSync(configPath(deps.env), "utf8")).toBe(before);
  expect(output + errors + prompts.join("")).not.toContain(fake);
});

test("нет TTY: безопасный статус, секрет в argv отвергается и не повторяется в ошибке", async () => {
  deps.isTty = false;
  expect(await main(["setup"], deps)).toBe(2);
  expect(JSON.parse(output)).toEqual({ state: "setup" });
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(2);
  expect(await main(["channels", "setup", "telegram", fake], deps)).toBe(2);
  expect(await main(["setup", fake], deps)).toBe(2);
  expect(errors + output).not.toContain(fake);
  expect(prompts).toEqual([]);
  expect(requests).toEqual([]);
});

test("закрытая политика убирает Telegram до любых запросов и ввода", async () => {
  deps.env.LUNA_PLUGIN_MODE = "local";
  expect(await main(["--help"], deps)).toBe(0);
  expect(output).not.toContain("channels");
  replies.push(escaped);
  expect(await main(["setup"], deps)).toBe(130);
  expect(prompts[0]).toContain("Base URL");
  expect(prompts[0]).not.toContain("Telegram");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(2);
  expect(await main(["channels", "list"], deps)).toBe(0);
  expect(output).toContain('"state":"closed"');
  expect(requests).toEqual([]);
  expect(prompts).toHaveLength(1);
});

test("служба: справка доступна через CLI, мастер в исходниках не регистрирует службу", async () => {
  expect(await main(["service", "--help"], deps)).toBe(0);
  expect(output).toContain("--auto");
  expect(requests).toEqual([]);
});

test("fallback сохраняет ID, пресет и старый каталог без дубликатов при пустом ответе", async () => {
  for (const [name, spec] of Object.entries(PROVIDERS)) {
    const ids = fallbackModels(name, spec, "manual");
    expect(ids[0]).toBe("manual");
    expect(ids).toContain(spec.defaultModel);
    for (const id of knownModels(name)) expect(ids).toContain(id);
    expect(ids).toEqual([...new Set(ids)]);
  }
  discovery.listModels = async () => [];
  const groups = await modelGroups({ ...profile(deps.env), model: "manual" }, deps.env);
  expect(groups[0]?.[1][0]).toBe("manual");
  expect(groups[0]?.[1]).toContain(PROVIDERS.anthropic?.defaultModel);
});

test("CLI привязывает только подтверждённый аккаунт и передаёт его binding при выдаче прав", async () => {
  const changes: [string, string | undefined][] = [];
  const path = "/project";
  let status: ChannelStatus = { state: "off", projects: [], revision: "start" };
  const token = "123:fakeToken";
  secrets.push(token);
  replies.push("refresh", "confirm", "projects", "0", "read", "save", "test", "done");
  deps.fetch = async (url, init) => {
    expect(init.redirect).toBe("manual");
    if (url.endsWith("/projects"))
      return Response.json({
        projects: [
          {
            name: "project",
            kind: "project",
            exists: true,
            workdir: path,
            counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
          },
        ],
      });
    if (init.method === "POST") {
      const change: ChannelChange = JSON.parse(String(init.body));
      changes.push([change.action, change.expectedRevision]);
      if (change.action === "setup") {
        expect(change.token === token).toBe(true);
        status = {
          revision: "link",
          state: "pairing",
          bot: "DemoBot",
          link: "https://t.me/DemoBot?start=once",
          projects: [],
        };
      }
      if (change.action === "confirm") {
        expect(change.account).toBe("@demo · 22");
        expect(change.projectMode).toBeUndefined();
        status = {
          state: "connected",
          account: change.account,
          bot: "DemoBot",
          binding: "generation",
          revision: "active",
          projectMode: "all",
          projects: [{ path, access: "edit", chats: true }],
        };
      }
      if (change.action === "projects") {
        expect(change.binding).toBe("generation");
        expect(change.projectMode).toBe("selected");
        expect(change.projects).toEqual([{ path, access: "read", chats: true }]);
        status.projectMode = change.projectMode;
        status.projects = change.projects;
        status.revision = "saved";
      }
    } else if (status.state === "pairing")
      status = {
        state: "confirm",
        bot: "DemoBot",
        account: "@demo · 22",
        projects: [],
        revision: "candidate",
      };
    return Response.json(status);
  };
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  const confirm = prompts.find((text) => text.includes("[confirm]"));
  for (const text of [
    "@demo · 22",
    "Все проекты и чаты",
    "будущие",
    "Личное",
    "по запросу",
    "Как в Luna",
    "/access",
    "без подтверждения",
    "Выбранные проекты",
  ])
    expect(confirm).toContain(text);
  expect(output).toContain("Выбранные проекты");
  expect(changes).toEqual([
    ["setup", "start"],
    ["confirm", "candidate"],
    ["projects", "active"],
    ["test", "saved"],
  ]);
  expect(output + errors).not.toContain("once");
  expect(output + errors + prompts.join("")).not.toContain(token);
});

function mockProjectAccess(
  projects: ChannelStatus["projects"],
  projectMode?: ChannelStatus["projectMode"],
) {
  const changes: ChannelChange[] = [];
  const status: ChannelStatus = {
    state: "connected",
    bot: "DemoBot",
    account: "@demo · 22",
    binding: "first",
    revision: "r0",
    projectMode,
    projects,
  };
  deps.fetch = async (url, init) => {
    requests.push(new URL(url).pathname);
    if (url.endsWith("/projects"))
      return Response.json({
        projects: ["/a", "/b"].map((workdir) => ({
          name: workdir.slice(1),
          kind: "project",
          exists: true,
          workdir,
          counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
        })),
      });
    if (init.body) {
      const change: ChannelChange = JSON.parse(String(init.body));
      changes.push(change);
      if (change.action === "projects") {
        status.projects = change.projects;
        if (status.projectMode) status.projectMode = change.projectMode;
      }
      status.revision = `r${changes.length}`;
    }
    return Response.json(status);
  };
  return changes;
}

test("CLI · English, ограничение в момент привязки не открывает проекты даже временно", async () => {
  deps.env.LC_ALL = "en_US";
  const sent: ChannelChange[] = [];
  deps.fetch = async (url, init) => {
    requests.push(new URL(url).pathname);
    if (init.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({
      bot: "DemoBot",
      account: "@demo · 22",
      projects: [],
      ...(sent.length
        ? { state: "connected", binding: "first", projectMode: "selected" }
        : { state: "confirm", revision: "shown" }),
    });
  };
  replies.push("selected", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  expect(requests).toEqual(["/channels", "/channels"]);
  expect(sent).toEqual([
    {
      action: "confirm",
      account: "@demo · 22",
      expectedRevision: "shown",
      projectMode: "selected",
    },
  ]);
  for (const text of [
    "All projects and chats",
    "future trusted projects",
    "Personal",
    "on request",
    "/access",
    "without confirmation",
    "Selected projects",
  ])
    expect(prompts[0]).toContain(text);
  expect(prompts[1]).toContain("bot chat only");
  expect(output).toContain("Selected projects");
  expect(prompts.join("") + output).not.toMatch(/[а-яё]/i);
});

test("CLI · режим управления сохраняется отдельно от папок и только после согласия", async () => {
  const sent: ChannelChange[] = [];
  deps.fetch = async (_url, init) => {
    if (init.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({
      state: "connected",
      bot: "DemoBot",
      account: "42",
      binding: "first",
      projectMode: "selected",
      projects: [],
      revision: sent.length ? "next" : "shown",
      control: sent.length ? "session" : "limited",
    });
  };
  replies.push("control", "session", "cancel", "control", "session", "save", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  expect(sent).toEqual([
    { action: "control", binding: "first", control: "session", expectedRevision: "shown" },
  ]);
  expect(prompts[0]).toContain("Подключение · Ограниченный");
  expect(prompts[1]).toContain("[session] Как в Luna");
  expect(prompts[1]).toContain("[limited] Ограниченный");
  expect(prompts[1]).not.toMatch(/\[(ask|full)\]/);
  expect(prompts[1]).toContain("/access");
  expect(prompts[5]).toContain("с телефона");
  expect(prompts[5]).toContain("без подтверждения");
  expect(prompts[5]).toContain("только на компьютере");
  expect(prompts[5]).toContain("Темы отвяжутся от чатов");
  expect(output).toContain("Как в Luna");
  output = "";
  expect(await main(["channels", "status", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({
    state: "connected",
    bot: "DemoBot",
    projects: 0,
    projectMode: "selected",
    control: "session",
  });
});

for (const control of ["ask", "full"] as const) {
  test(`CLI · прежнее подключение ${control} можно заменить, но нельзя выбрать заново`, async () => {
    const sent: ChannelChange[] = [];
    deps.fetch = async (_url, init) => {
      if (init.body) sent.push(JSON.parse(String(init.body)));
      return Response.json({
        state: "connected",
        bot: "DemoBot",
        binding: "first",
        projects: [],
        revision: sent.length ? "next" : "shown",
        control: sent.length ? "session" : control,
      });
    };
    replies.push(
      "control",
      control === "ask" ? "full" : "ask",
      "control",
      "session",
      "save",
      "done",
    );
    expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
    expect(prompts[0]).toContain("Прежний");
    expect(prompts[1]).not.toMatch(/\[(ask|full)\]/);
    expect(sent).toEqual([
      { action: "control", binding: "first", control: "session", expectedRevision: "shown" },
    ]);
  });
}

test("CLI · после привязки сервер без projectMode оставляет выбранные проекты и не предлагает все", async () => {
  const sent: ChannelChange[] = [];
  deps.fetch = async (url, init) => {
    requests.push(new URL(url).pathname);
    if (init.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({
      bot: "DemoBot",
      account: "42",
      projects: [],
      ...(sent.length ? { state: "connected", binding: "old" } : { state: "confirm" }),
    });
  };
  replies.push("confirm", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  expect(sent).toEqual([{ action: "confirm", account: "42" }]);
  expect(requests).toEqual(["/channels", "/channels"]);
  expect(prompts[1]).toContain("Выбранные проекты");
  expect(prompts[1]).toContain("только личный чат бота");
  expect(prompts[1]).not.toContain("[control]");
  expect(prompts.slice(1).join("") + output).not.toContain("Все проекты и чаты");
});

test("CLI · из всех проектов в пустой список и обратно без копирования прав или повторной загрузки папок", async () => {
  const changes = mockProjectAccess([{ path: "/a", access: "edit", chats: true }], "all");
  replies.push("projects", "save", "all", escaped, "all", "save", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  expect(prompts[0]).toContain("Все проекты и чаты");
  expect(prompts[1]).not.toContain("чаты вкл.");
  expect(prompts[2]).toContain("только личный чат бота");
  expect(prompts[3]).toContain("будущие");
  expect(requests.filter((path) => path === "/projects")).toHaveLength(1);
  expect(changes).toEqual([
    {
      action: "projects",
      binding: "first",
      expectedRevision: "r0",
      projectMode: "selected",
      projects: [],
    },
    {
      action: "projects",
      binding: "first",
      expectedRevision: "r1",
      projectMode: "all",
      projects: [],
    },
  ]);
  expect(output).toContain("Все проекты и чаты");
  output = "";
  expect(await main(["channels", "status", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({
    state: "connected",
    bot: "DemoBot",
    projects: 0,
    projectMode: "all",
  });
});

test("CLI · запретить запись при смене режима без ревизии даже с тем же списком", async () => {
  let reads = 0;
  deps.fetch = async (url, init) => {
    if (url.endsWith("/projects")) return Response.json({ projects: [] });
    if (init.body) requests.push("POST");
    return Response.json({
      state: "connected",
      bot: "DemoBot",
      account: "42",
      binding: "same",
      projects: [],
      projectMode: ++reads === 1 ? "all" : "selected",
    });
  };
  replies.push("projects", "save", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(1);
  expect(errors).toContain("изменились");
  expect(requests).toEqual([]);
});

test("CLI · старый сервер, чаты новой папки можно отключить до сохранения, отмена сохраняет прежние права", async () => {
  deps.env.LC_ALL = "en";
  const changes = mockProjectAccess([{ path: "/a", access: "edit", chats: false }]);
  replies.push("projects", "1", "read", "1", "chats", "off", "0", "chats", escaped, "save", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  const menus = prompts.filter((text) => text.startsWith("Project access"));
  expect(menus).toHaveLength(3);
  expect(menus[0]).not.toContain("Project chats");
  expect(menus[1]).toContain("Project chats · on");
  expect(menus[2]).toContain("Project chats · off");
  const hint = prompts.find((text) => text.includes("/chats"));
  expect(hint).toContain("recent text messages without attachments");
  expect(prompts.join(" ")).not.toContain("All projects and chats");
  expect(output).toContain("Selected projects");
  expect(output).not.toMatch(/[а-яё]/i);
  expect(changes).toEqual([
    {
      action: "projects",
      projectMode: "selected",
      binding: "first",
      expectedRevision: "r0",
      projects: [
        { path: "/a", access: "edit", chats: false },
        { path: "/b", access: "read", chats: false },
      ],
    },
  ]);
});

test("CLI · Чаты проекта сохраняются при смене прав и включены при новом добавлении", async () => {
  const changes = mockProjectAccess(
    [
      { path: "/a", access: "read" },
      { path: "/b", access: "edit", chats: true },
    ],
    "selected",
  );
  replies.push("projects", "0", "chats", "on", "save");
  replies.push("projects", "0", "chats", "off", "1", "read", "save");
  replies.push("projects", "1", "none", "1", "edit", "save", "done");
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(0);
  const hint = prompts.find((text) => text.includes("/chats"));
  for (const text of ["Чаты проекта · выкл.", "/a", "@demo", "владельцу бота", "без вложений"])
    expect(hint).toContain(text);
  expect(prompts.join(" ")).toContain("Чаты проекта · вкл.");
  const base = { action: "projects", projectMode: "selected", binding: "first" } as const;
  const a = { path: "/a", access: "read" } as const;
  const b = { path: "/b", access: "edit" } as const;
  expect(changes).toEqual([
    {
      ...base,
      expectedRevision: "r0",
      projects: [
        { ...a, chats: true },
        { ...b, chats: true },
      ],
    },
    {
      ...base,
      expectedRevision: "r1",
      projects: [
        { ...a, chats: false },
        { ...b, access: "read", chats: true },
      ],
    },
    {
      ...base,
      expectedRevision: "r2",
      projects: [
        { ...a, chats: false },
        { ...b, chats: true },
      ],
    },
  ]);
});

test("CLI сверяет ревизию до подтверждения отключения и отвязки, конфликт не повторяет", async () => {
  const changes: ChannelChange[] = [];
  let revision = "shown";
  deps.ask = async (prompt) => {
    revision = "other";
    return read(prompt, replies);
  };
  deps.fetch = async (_url, init) => {
    if (init.body) changes.push(JSON.parse(String(init.body)));
    return Response.json({
      state: "connected",
      bot: "DemoBot",
      account: "@demo · 22",
      projects: [],
      revision: init.body ? "other" : revision,
      ...(init.body ? { error: fake } : {}),
    });
  };
  for (const action of ["disable", "unlink"]) {
    revision = "shown";
    replies.push(action);
    expect(await main(["channels", action], deps)).toBe(1);
    expect(prompts.at(-1)).toContain("@demo · 22");
  }
  deps.isTty = false;
  revision = "noninteractive";
  expect(await main(["channels", "unlink", "--yes"], deps)).toBe(1);
  expect(changes).toEqual([
    { action: "disable", expectedRevision: "shown" },
    { action: "unlink", expectedRevision: "shown" },
    { action: "unlink", expectedRevision: "noninteractive" },
  ]);
  expect(errors).toMatch(/изменились|changed/i);
  expect(output + errors).not.toContain(fake);
});

test("отзыв и отключение требуют явного решения, безопасный JSON не показывает секреты", async () => {
  const sent: string[] = [];
  deps.fetch = async (_url, init) => {
    if (init.body) sent.push(JSON.parse(String(init.body)).action);
    return Response.json({
      state: "disabled",
      account: fake,
      link: fake,
      binding: fake,
      projects: [{ path: fake, access: "read" }],
    });
  };
  replies.push("cancel", "disable");
  expect(await main(["channels", "unlink"], deps)).toBe(130);
  expect(await main(["channels", "disable"], deps)).toBe(0);
  deps.isTty = false;
  output = "";
  expect(await main(["channels", "status"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({ state: "disabled", projects: 1 });
  expect(await main(["channels", "unlink", "--yes"], deps)).toBe(0);
  expect(sent).toEqual(["disable", "unlink"]);
  expect(output + errors).not.toContain(fake);
});

test("запрет пересылки токена на другой адрес, смена привязки блокирует сохранение", async () => {
  deps.connect = async () => ({ url: "https://remote.invalid", token: fake });
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(1);
  expect(requests).toEqual([]);
  expect(prompts).toEqual([]);
  deps.connect = async () => ({ url: "http://127.0.0.1:1234", token: "t" });
  replies.push("projects", "save");
  let count = 0;
  deps.fetch = async (url, init) => {
    requests.push(String(init.method));
    if (url.endsWith("/projects")) return Response.json({ projects: [] });
    return Response.json({
      state: "connected",
      bot: "DemoBot",
      account: "42",
      projects: [],
      binding: String(++count),
    });
  };
  expect(await main(["channels", "setup", "telegram"], deps)).toBe(1);
  expect(requests).toEqual(["GET", "GET", "GET"]);
});
test("отказ сервера при записи откатывает замену ключа и сохраняет рабочую модель", async () => {
  config("[model]\nprovider='anthropic'\nname='old'");
  writeFileSync(credentialsPath(deps.env), "[anthropic]\napi_key='previous-fixture'", {
    mode: 0o600,
  });
  const route = deps.fetch;
  if (!route) throw new Error("missing transport");
  deps.fetch = async (url, init) =>
    init.method === "PATCH" ? Response.json({ error: fake }, { status: 409 }) : route(url, init);
  replies.push("model", "other", "key", "save", escaped);
  secrets.push(fake);
  expect(await main(["setup"], deps)).toBe(130);
  expect(requests).toContain("POST /credentials");
  expect(profile(deps.env).model).toBe("old");
  expect(getApiKey("anthropic", deps.env) === "previous-fixture").toBe(true);
  expect(output + errors + prompts.join("")).not.toContain(fake);
});
for (const revision of ["own", "other", undefined]) {
  test(`новая привязка отменена, токен удаляется только для своей ссылки · ${revision ?? "без ревизии"}`, async () => {
    const changes: ChannelChange[] = [];
    const expiresAt = Date.now() + 60_000;
    deps.fetch = async (_url, init) => {
      if (init.body) changes.push(JSON.parse(String(init.body)));
      if (changes.length !== 1) return Response.json({ state: "off", projects: [] });
      return Response.json({
        state: "pairing",
        bot: "test",
        revision: init.body && revision ? "own" : revision,
        expiresAt,
        link: "https://t.me/test?start=once",
        projects: [],
      });
    };
    replies.push(escaped);
    secrets.push("123:dummy");
    expect(await main(["channels", "setup", "telegram"], deps)).toBe(130);
    const expected: ChannelChange[] = [{ action: "setup", token: "123:dummy" }];
    if (revision === "own") expected.push({ action: "unlink", expectedRevision: "own" });
    if (revision === undefined) expected.push({ action: "unlink" });
    expect(changes).toEqual(expected);
  });
}
test("список моделей опрашивает только выбранный адрес", async () => {
  const seen: string[] = [];
  deps.env.ANTHROPIC_API_KEY = "test-a";
  deps.env.OPENAI_API_KEY = "test-b";
  discovery.listModels = async (name) => {
    seen.push(name);
    return ["current"];
  };
  const groups = await modelGroups(profile(deps.env), deps.env, "current");
  expect(seen).toEqual(["anthropic"]);
  expect(groups[0]).toEqual(["anthropic", ["current"]]);
  expect(groups.some(([provider]) => provider === "openai")).toBe(true);
});
test("битый TOML не переписывается при отмене, содержимое строки не показывается", async () => {
  const before = `[broken\n${fake}`;
  config(before);
  replies.push("cancel");
  expect(await main([], deps)).toBe(130);
  expect(output + errors + prompts.join("")).not.toContain(fake);
  expect(readFileSync(configPath(deps.env), "utf8")).toBe(before);
  expect(requests).toEqual([]);
});
