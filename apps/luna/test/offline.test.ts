import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventLog,
  FakeProvider,
  LocalSandbox,
  newToolState,
  type Provider,
  type Role,
  runArgv,
  type Tool,
  type ToolContext,
  toAbsPath,
  Workspace,
} from "@luna/core";
import { userMessage } from "@luna/protocol";
import { type AgentBundle, buildAgent, type LiveExtensions } from "../src/agent.ts";
import { main } from "../src/cli.ts";
import { discovery, modelGroups } from "../src/commands/model.ts";
import { defaultConfig, type LunaConfig, loadConfig } from "../src/config/config.ts";
import { buildProvider, mergeProviders } from "../src/config/providers.ts";
import { rolesFromConfig } from "../src/config/roles.ts";
import { collect } from "../src/doctor.ts";
import { makeExtensionTools } from "../src/extensions/tools.ts";
import {
  isRemoteSource,
  mcpOfflineWarning,
  OFFLINE_REFUSAL,
  offlineWarnings,
} from "../src/offline.ts";
import { cleanup, makeApp, makeEnv, serve } from "./support/server.ts";

let tmp: string;
let env: Record<string, string | undefined>;
let log: EventLog;
const bundles: AgentBundle[] = [];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "офлайн-")));
  env = {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, ".config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
    PATH: process.env.PATH,
  };
  mkdirSync(join(tmp, ".config", "luna"), { recursive: true });
  log = new EventLog(":memory:");
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close();
  log.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Пользовательский конфиг с режимом «Без интернета». */
function setOffline(): void {
  writeFileSync(join(tmp, ".config", "luna", "config.toml"), "[network]\noffline = true\n");
}

function config(over: Partial<LunaConfig> = {}): LunaConfig {
  return { ...loadConfig({ env, cwd: tmp }), workdir: tmp, ...over };
}

describe("isRemoteSource", () => {
  test.each([
    ["https://github.com/a/b", true],
    ["git@github.com:a/b.git", true],
    ["review", true], // имя из реестра — клон по сети
    ["./skills/review", false],
    ["/Users/me/skills/review", false],
    ["C:\\skills\\review", false],
  ])("%s → %p", (source, remote) => expect(isRemoteSource(source, tmp)).toBe(remote));

  test.each([
    ["owner/repo", true],
    ["owner/repo/sub", true],
    ["file:///x", false],
    ["~/skills/review", false],
    ["\\\\server\\share\\review", false],
  ])("%s → %p (сеть для owner/repo, file:// и ~ — локально)", (source, remote) =>
    expect(isRemoteSource(source, tmp)).toBe(remote),
  );

  test("существующая относительная папка — локальная", () => {
    mkdirSync(join(tmp, "skills", "review"), { recursive: true });
    expect(isRemoteSource("skills/review", tmp)).toBe(false);
    expect(isRemoteSource("skills/other", tmp)).toBe(true);
  });
});

test("offline: агенту не даётся web_search", async () => {
  const names = async (offline: boolean) => {
    const bundle = await buildAgent(config({ offline }), { provider: new FakeProvider([]), env });
    bundles.push(bundle);
    return new Set(bundle.agent.toolNames);
  };
  const off = await names(true);
  expect(off.has("web_search")).toBe(false);
  expect(off.has("manage_skills")).toBe(true);
  expect((await names(false)).has("web_search")).toBe(true);
});

test("закрытая политика блокирует веб-поиск при регистрации и в уже открытой сессии", async () => {
  let calls = 0;
  const fetch = Object.assign(
    async () => {
      calls++;
      throw new Error("unexpected request");
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  const search = () =>
    makeExtensionTools(live, { env, fetch }).find((t) => t.name === "web_search");
  const online = search();
  if (!online) throw new Error("missing online search");
  for (const mode of ["local", "intranet"]) {
    env.LUNA_PLUGIN_MODE = mode;
    expect(search()).toBeUndefined();
    const result = await online.invoke(ctx(tmp), { query: "погода" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("offline");
  }
  expect(calls).toBe(0);
});

function ctx(work: string): ToolContext {
  return {
    workspace: new Workspace(work),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
    sandbox: new LocalSandbox(),
    emit: () => {},
  };
}

const live: LiveExtensions = {
  mcpAdded: async () => ({ tools: ["t"], skipped: [] }),
  mcpRemoved: async () => undefined,
  skillsChanged: () => {},
};

async function call(tools: Map<string, Tool>, name: string, args: Record<string, unknown>) {
  const out = await (tools.get(name) as Tool).invoke(ctx(join(tmp, "work")), args);
  const part = out.content[0];
  return { text: part?.type === "text" ? part.text : "", isError: out.isError };
}

describe("offline: manage_skills / manage_mcp", () => {
  const git = Bun.which("git") !== null;

  test("manage_skills add по URL — отказ с префиксом OFFLINE_REFUSAL", async () => {
    mkdirSync(join(tmp, "work"));
    const tools = new Map(makeExtensionTools(live, { env, offline: true }).map((t) => [t.name, t]));
    const out = await call(tools, "manage_skills", {
      action: "add",
      source: "https://github.com/a/b",
    });
    expect(out.isError).toBe(true);
    expect(out.text).toStartWith(OFFLINE_REFUSAL);
    expect(out.text).toContain("install from a local folder");
    expect(tools.has("web_search")).toBe(false);
  });

  test.skipIf(!git)("manage_skills add из папки работает", async () => {
    mkdirSync(join(tmp, "work"));
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "greet"), { recursive: true });
    writeFileSync(
      join(repo, "greet", "SKILL.md"),
      "---\nname: greet\ndescription: say hi\n---\n\nSay hi.\n",
    );
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      ["commit", "-qm", "x"],
    ]) {
      const r = await runArgv(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: toAbsPath(repo),
        timeoutMs: 30_000,
        env: { ...process.env },
      });
      expect(r.exitCode).toBe(0);
    }
    const tools = new Map(makeExtensionTools(live, { env, offline: true }).map((t) => [t.name, t]));
    const out = await call(tools, "manage_skills", { action: "add", source: join(repo, "greet") });
    expect(out).toEqual({ text: "installed skill 'greet' (user).", isError: false });
  });

  test("manage_mcp add через npx добавляется с предупреждением", async () => {
    mkdirSync(join(tmp, "work"));
    const tools = new Map(makeExtensionTools(live, { env, offline: true }).map((t) => [t.name, t]));
    const out = await call(tools, "manage_mcp", {
      action: "add",
      name: "gh",
      command: "npx",
      command_args: ["-y", "pkg"],
    });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("added MCP server 'gh'");
    expect(out.text).toContain('MCP server command "npx -y pkg" needs the internet');
  });
});

describe("offline: CLI", () => {
  let stdout: string[];
  let stderr: string[];
  const deps = () => ({
    env,
    out: (t: string) => stdout.push(t),
    err: (t: string) => stderr.push(t),
    cwd: tmp,
    fetch: (() => Promise.reject(new Error("no network in tests"))) as never,
  });
  beforeEach(() => {
    stdout = [];
    stderr = [];
  });

  test("luna models update — выход 2 и сообщение про offline", async () => {
    setOffline();
    expect(await main(["models", "update"], deps())).toBe(2);
    expect(stderr.join("")).toBe(`luna: ${OFFLINE_REFUSAL}price updates are off\n`);
  });

  test("luna skills add по URL — выход 2", async () => {
    setOffline();
    expect(await main(["skills", "add", "https://github.com/a/b"], deps())).toBe(2);
    expect(stderr.join("")).toStartWith(`luna: ${OFFLINE_REFUSAL}`);
  });

  test("luna mcp add npx — добавлен, с предупреждением", async () => {
    setOffline();
    const code = await main(["mcp", "add", "gh", "--", "npx", "-y", "pkg"], deps());
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("added 'gh'");
    expect(stdout.join("")).toContain('warning: MCP server command "npx -y pkg"');
  });

  test("luna doctor: строка offline", async () => {
    expect((await collect({ env })).find((c) => c.name === "offline")?.detail).toBe("выкл");
    setOffline();
    const rows = (await collect({ env })).filter((c) => c.name === "offline");
    expect(rows[0]?.detail).toBe("вкл");
    expect(rows.slice(1).every((c) => c.info === true)).toBe(true);
    expect(rows.length).toBeGreaterThan(1); // провайдер по умолчанию — облачный
  });
});

test("офлайн: фактические адреса основной модели, ролей и запроса при сбое", async () => {
  const main = "https://llm.research.example.org/v1";
  const other = "https://vision.research.example.org/v1";
  writeFileSync(
    join(tmp, ".config", "luna", "config.toml"),
    `[network]
offline = true
[model]
provider = "lab"
name = "main"
fast = "qwen:7b"
plan = "lab:planner"
vision = "images:viewer"
summarize = "summary"
[provider.custom.lab]
base_url = "${main}"
[provider.custom.images]
base_url = "${other}"`,
  );
  const cfg = config();
  expect(offlineWarnings(cfg, []).join(" ")).not.toContain("will not work offline");
  const registry = mergeProviders(cfg.customProviders);
  const base = buildProvider(cfg.provider, cfg.model, { env, registry });
  const roles = rolesFromConfig(cfg, registry, env);
  const urls: string[] = [];
  const original = globalThis.fetch;
  let unavailable = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    if (unavailable) throw new Error("unavailable");
    return new Response("data: [DONE]\n\n");
  }) as typeof fetch;
  const send = async ({ provider, model }: { provider: Provider; model: string }) => {
    const events = [];
    for await (const event of provider.stream({
      model,
      messages: [userMessage("синтетический документ")],
      system: "",
      tools: [],
      signal: new AbortController().signal,
      cache: false,
    }))
      events.push(event.type);
    expect(events).toContain("stop");
  };
  try {
    await send(base);
    expect(urls.splice(0)).toEqual([`${main}/chat/completions`]);
    const cases: [Role, string, string][] = [
      ["fast", "qwen:7b", main],
      ["plan", "planner", main],
      ["vision", "viewer", other],
      ["summarize", "summary", main],
      ["strong", "planner", main],
    ];
    for (const [role, model, url] of cases) {
      const target = roles.get(role, base.provider, base.model);
      expect(target.model).toBe(model);
      await send(target);
      expect(urls.splice(0)).toEqual([`${url}/chat/completions`]);
    }
    const empty = rolesFromConfig({ roles: {}, fastModel: null }, registry, env);
    await send(empty.get("fast", base.provider, base.model));
    expect(urls.splice(0)).toEqual([`${main}/chat/completions`]);
    unavailable = true;
    if (!base.provider.withRetry) throw new Error("expected an HTTP provider");
    const provider = base.provider.withRetry({
      attempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      rateLimit: true,
    });
    await expect(send({ provider, model: base.model })).rejects.toThrow("unavailable");
    expect(urls).toEqual([`${main}/chat/completions`, `${main}/chat/completions`]);
  } finally {
    globalThis.fetch = original;
  }
});

describe("offlineWarnings", () => {
  test("предупреждения совпадают с явными провайдерами ролей без ключей и id моделей", () => {
    const cfg = config({
      offline: true,
      provider: "ollama",
      fastModel: "deepseek:private-marker",
      roles: {
        fast: "google:old",
        plan: "ollama:m",
        vision: "qwen:7b",
        summarize: "org:model",
        strong: "openai:gpt",
      },
    });
    const warnings = offlineWarnings(cfg, []);
    expect(warnings).toHaveLength(2);
    expect(warnings.join(" ")).toMatch(/fast.*deepseek/);
    expect(warnings.join(" ")).toMatch(/strong.*openai/);
    expect(warnings.join(" ")).not.toContain("private-marker");
    expect(offlineWarnings({ ...cfg, offline: false }, [])).toEqual([]);
  });

  test("облачный провайдер и npx", () => {
    const cfg = { offline: true, provider: "anthropic", customProviders: {} } as never;
    expect(offlineWarnings(cfg, ["npx -y @modelcontextprotocol/server-github"])).toEqual([
      'provider "anthropic" is not on the local network — it will not work offline',
      'MCP server command "npx -y @modelcontextprotocol/server-github" needs the internet unless the package is already downloaded',
    ]);
  });

  test("без режима — пусто; локальный провайдер без предупреждения", () => {
    expect(offlineWarnings({ offline: false, provider: "anthropic" } as never, ["npx x"])).toEqual(
      [],
    );
    const local = {
      offline: true,
      provider: "lab",
      customProviders: { lab: { baseUrl: "http://192.168.1.5:8000/v1" } },
    } as never;
    expect(offlineWarnings(local, ["node server.js"])).toEqual([]);
    expect(mcpOfflineWarning("uvx tool")).not.toBeNull();
  });
});

describe("offline: /model", () => {
  const saved = { ...discovery };
  afterEach(() => Object.assign(discovery, saved));

  test("облачный провайдер с ключом — сеть не трогается, известные модели", async () => {
    const asked: string[] = [];
    discovery.listModels = async (key) => {
      asked.push(key);
      return ["live"];
    };
    discovery.knownModels = (key) => [`${key}-known`];
    const cfg = { ...defaultConfig(tmp), provider: "openai", offline: true };
    const groups = Object.fromEntries(await modelGroups(cfg, { ...env, OPENAI_API_KEY: "k" }));
    expect(asked).toEqual(["ollama"]); // локальный Ollama — единственный опрос
    expect(groups.openai).toEqual(["openai-known"]);
  });

  test("офлайн: /model не опрашивает внешний OLLAMA_HOST", async () => {
    setOffline();
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return Response.json({ models: [] });
    }) as typeof fetch;
    try {
      await modelGroups(config({ provider: "ollama" }), {
        ...env,
        OLLAMA_HOST: "https://external.test",
      });
      expect(urls).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("локальный свой провайдер опрашивается", async () => {
    const asked: string[] = [];
    discovery.listModels = async (key) => {
      asked.push(key);
      return ["m1"];
    };
    const cfg = {
      ...defaultConfig(tmp),
      provider: "lab",
      offline: true,
      customProviders: {
        lab: { baseUrl: "http://10.0.0.12:8000/v1", envVar: "", adapter: "openai" },
      } as never,
    };
    const groups = Object.fromEntries(await modelGroups(cfg, env));
    expect(asked).toContain("lab");
    expect(groups.lab).toEqual(["m1"]);
  });
});

describe("offline: /state", () => {
  test("offline и предупреждение о провайдере видны в /state", async () => {
    const { tmp: t, env: e } = makeEnv("офлайн-state-");
    const wd = join(t, "проект");
    mkdirSync(wd);
    mkdirSync(join(e.XDG_CONFIG_HOME as string, "luna"), { recursive: true });
    writeFileSync(
      join(e.XDG_CONFIG_HOME as string, "luna", "config.toml"),
      '[network]\noffline = true\n\n[model]\nprovider = "anthropic"\nvision = "images:private-id"\n' +
        '[provider.custom.images]\nbase_url = "https://user:secret@images.company.org/v1?key=hidden"\n',
    );
    writeFileSync(
      join(e.XDG_CONFIG_HOME as string, "luna", "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { command: "npx", args: ["--key", "private-demo-value"] } },
      }),
    );
    const s = serve(makeApp(e, {}));
    try {
      const created = await s.fetch("/sessions", {
        method: "POST",
        body: JSON.stringify({ workdir: wd }),
      });
      const { id } = (await created.json()) as { id: string };
      const resp = await s.fetch(`/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`);
      const body = (await resp.json()) as { offline: boolean; warnings: string[] };
      expect(body.warnings.join(" ")).toContain("npx");
      expect(body.warnings.join(" ")).toMatch(/vision.*images/);
      expect(body.warnings.join(" ")).not.toMatch(/private-id|secret|hidden/);
      expect(JSON.stringify(body)).not.toContain("private-demo-value");
      expect(body.offline).toBe(true);
      expect(body.warnings).toContain(
        'provider "anthropic" is not on the local network — it will not work offline',
      );
    } finally {
      await s.close();
      cleanup(t);
    }
  });
});

test("offline: CLI test старой записи не запускает неразрешённую программу", async () => {
  setOffline();
  const stdout: string[] = [];
  const spec = {
    command: process.execPath,
    args: [join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts")],
  };
  writeFileSync(
    join(tmp, ".config", "luna", "mcp.json"),
    JSON.stringify({ mcpServers: { old: spec } }),
  );
  expect(
    await main(["mcp", "test", "old"], {
      env,
      cwd: tmp,
      out: (t) => stdout.push(t),
      err: () => {},
    }),
  ).toBe(1);
  expect(stdout.join("")).toContain("администратор");
});

test("offline: предупреждение не повторяет аргументы с секретом", () => {
  expect(mcpOfflineWarning("npx --token=private-demo-value")).not.toContain("private-demo-value");
});

test("offline: manage_mcp повторно проверяет запуск после добавления", async () => {
  const work = join(tmp, "work");
  mkdirSync(work);
  setOffline();
  const bundle = await buildAgent(config({ workdir: work }), {
    provider: new FakeProvider([]),
    env,
    onWarn: () => {},
  });
  bundles.push(bundle);
  const tools = new Map(
    makeExtensionTools(bundle.live, { env, offline: true }).map((t) => [t.name, t]),
  );
  for (let i = 0; i < 2; i++) {
    const result = await call(tools, "manage_mcp", {
      action: "add",
      name: "demo",
      command: process.execPath,
      command_args: [
        join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts"),
      ],
    });
    expect(result.text).toContain("администратор");
    expect(bundle.agent.tool("demo_echo")).toBeUndefined();
  }
});
