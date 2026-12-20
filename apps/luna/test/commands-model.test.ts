/**
 * `/model` и `/provider` (порт тестов `PY/tests/test_commands.py`, `PY/tests/test_model_picker.py`
 * про эти команды). Обработчики выполняются над голым {@link CommandEnv}; списки моделей
 * подменены (`discovery`), сеть не используется.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  type AccessLevel,
  type Agent,
  EventLog,
  type PinnedFiles,
  Session,
  toAbsPath,
} from "@luna/core";
import type { AgentBundle } from "../src/agent.ts";
import {
  type CommandEnv,
  type CommandResult,
  dispatch,
  GROUP_HEADER,
  type UserCommand,
} from "../src/commands/index.ts";
import { discovery, MAX_DISCOVERY, modelGroups } from "../src/commands/model.ts";
import {
  configPath,
  defaultConfig,
  type LunaConfig,
  loadConfig,
  rememberModel,
} from "../src/config/config.ts";
import { LunaConfigError } from "../src/config/credentials.ts";
import { PROVIDERS, type ProviderSpec } from "../src/config/providers.ts";
import { newSessionState, type SessionState } from "../src/session-state.ts";

let tmp: string;
let project: string;
let env: Record<string, string | undefined>;
const logs: EventLog[] = [];
const realDiscovery = { ...discovery };

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "команды-модели-")));
  project = join(tmp, "проект");
  mkdirSync(project);
  const home = join(tmp, "home");
  mkdirSync(home);
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".state"),
    LUNA_DB: join(home, "luna.db"),
  };
  // никакой сети: живых списков нет, встроенных — тоже, если тест не задал свои
  discovery.listModels = async () => null;
  discovery.knownModels = () => [];
});
afterEach(() => {
  Object.assign(discovery, realDiscovery);
  try {
    for (const log of logs.splice(0)) log.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** Python `FakeEnv` из `test_command_registry.py`: переключение с откатом при сбое. */
class FakeEnv implements CommandEnv {
  readonly workdir: string;
  readonly env = env;
  readonly userCommands: ReadonlyMap<string, UserCommand> = new Map();
  readonly state: SessionState;
  readonly session: Session;
  readonly bundle: AgentBundle | null = null;
  readonly manager = null;
  readonly canRebuild = true;
  cfg: LunaConfig;
  rebuilt = 0;
  failRebuild: Error | null = null;

  constructor(cfg: Partial<LunaConfig> = {}) {
    this.workdir = project;
    const log = new EventLog(":memory:");
    logs.push(log);
    this.session = Session.create(log, toAbsPath(project));
    this.state = newSessionState(this.session.id, project);
    this.cfg = { ...defaultConfig(project), ...cfg };
  }

  get pinned(): PinnedFiles {
    return this.state.pinned;
  }

  config(): LunaConfig {
    return this.cfg;
  }

  agent(): Agent {
    throw new Error("no agent");
  }

  liveTasks(): boolean {
    return false;
  }

  getPlan(): boolean | null {
    return false;
  }

  setPlan(): void {}

  getAccess(): AccessLevel | null {
    return null;
  }

  setAccess(): void {}

  async rebuild(): Promise<void> {
    if (this.failRebuild) throw this.failRebuild;
    this.rebuilt += 1;
  }

  async fork(): Promise<Session> {
    throw new Error("not used");
  }

  async switchModel(model: string): Promise<void> {
    await this.switch(this.cfg.provider, model);
  }

  async switchProvider(provider: string): Promise<void> {
    await this.switch(provider, null);
  }

  async switch(provider: string, model: string | null): Promise<void> {
    const previous = [this.cfg.provider, this.cfg.model] as const;
    this.cfg = { ...this.cfg, provider, model };
    try {
      await this.rebuild();
    } catch (err) {
      [this.cfg.provider, this.cfg.model] = previous;
      throw err;
    }
  }
}

const run = (e: CommandEnv, line: string): Promise<CommandResult> => dispatch(e, line);
const out = (r: CommandResult) => r.notices.map((n) => n.text).join("\n");
const loaded = () => loadConfig({ env, cwd: tmp });
const writeUserConfig = (text: string) => {
  mkdirSync(join(env.XDG_CONFIG_HOME as string, "luna"), { recursive: true });
  writeFileSync(configPath(env), text);
};
const customSpec = (fields: Partial<ProviderSpec> & { key: string }): ProviderSpec => ({
  api: "openai_chat",
  defaultModel: "m",
  envVar: null,
  baseUrl: null,
  options: {},
  project: false,
  ...fields,
});

describe("ported from test_commands.py", () => {
  test("test_model_swap_rebuilds", async () => {
    const e = new FakeEnv({ model: "claude-sonnet-4-5" });
    await run(e, "/model claude-opus-4");
    expect(e.cfg.model).toBe("claude-opus-4");
    expect(e.rebuilt).toBe(1);
  });

  test("test_model_switch_failure_rolls_back", async () => {
    const e = new FakeEnv({ model: "claude-sonnet-4-5" });
    e.failRebuild = new Error("no such model");
    const result = await run(e, "/model claude-opus-4");
    expect(e.cfg.model).toBe("claude-sonnet-4-5");
    expect(result.notices).toEqual([{ level: "error", text: "could not switch: no such model" }]);
  });

  test("test_model_with_no_arg_and_no_input_fn_just_prints (no list: notice only)", async () => {
    const e = new FakeEnv({ provider: "anthropic", model: "claude-sonnet-4-5" });
    const result = await run(e, "/model");
    expect(result.notices).toEqual([
      { level: "dim", text: "model: claude-sonnet-4-5 (anthropic)" },
    ]);
    expect(result.choice).toBeNull();
    const fresh = await run(new FakeEnv({ provider: "ollama", model: null }), "/model");
    expect(out(fresh)).toBe("model: (provider default) (ollama)");
  });

  test("test_model_with_no_arg_uses_the_picker_and_rebuilds", async () => {
    discovery.knownModels = () => ["model-a", "model-b"];
    env.ANTHROPIC_API_KEY = "sk-test";
    const e = new FakeEnv({ provider: "anthropic", model: "model-a" });
    const result = await run(e, "/model");
    expect(result.choice?.title).toBe("Модель");
    expect(result.choice?.resubmit).toBe("/model {value}");
    // anthropic (текущий) первым; ollama без ключа и молчит — его нет
    expect(result.choice?.options).toEqual([
      [GROUP_HEADER, "anthropic"],
      ["anthropic model-a", "model-a  ✓ текущая"],
      ["anthropic model-b", "model-b"],
    ]);
    const picked = result.choice?.options[2]?.[0] as string;
    const done = await run(e, result.choice?.resubmit.replace("{value}", picked) as string);
    expect(e.cfg.model).toBe("model-b");
    expect(e.rebuilt).toBe(1);
    expect(done.effects).toEqual({ model: "model-b", provider: "anthropic" });
  });

  test("test_provider_without_key_does_not_swap", async () => {
    const e = new FakeEnv({ provider: "deepseek" });
    await run(e, "/provider anthropic");
    expect(e.cfg.provider).toBe("deepseek");
    expect(e.rebuilt).toBe(0);
  });

  test("test_provider_recognizes_a_custom_provider_from_config", async () => {
    env.MYLOCAL_API_KEY = "sk-test";
    const custom = {
      mylocal: customSpec({
        key: "mylocal",
        defaultModel: "local-model",
        envVar: "MYLOCAL_API_KEY",
        baseUrl: "http://localhost:8000/v1",
      }),
    };
    const e = new FakeEnv({ provider: "anthropic", customProviders: custom });
    const result = await run(e, "/provider mylocal");
    expect(e.cfg.provider).toBe("mylocal");
    expect(out(result)).not.toContain("unknown provider");
    expect(result.notices[0]).toEqual({ level: "info", text: "provider → mylocal" });
    expect(result.effects).toEqual({ provider: "mylocal" });
  });

  test("an unknown provider is an error notice", async () => {
    const e = new FakeEnv();
    expect((await run(e, "/provider nope")).notices).toEqual([
      { level: "error", text: "unknown provider 'nope'" },
    ]);
  });

  test("test_provider_lists_every_provider_ready_ones_first", async () => {
    env.DEEPSEEK_API_KEY = "sk-ds";
    const e = new FakeEnv({ provider: "deepseek" });
    const result = await run(e, "/provider");
    const options = result.choice?.options ?? [];
    expect(options.map(([v]) => v).sort()).toEqual(Object.keys(PROVIDERS).sort());
    expect(options[0]).toEqual(["deepseek", "deepseek  ✓ текущий"]);
    expect(options[1]).toEqual(["ollama", "ollama"]);
    const labels = Object.fromEntries(options);
    expect(labels.anthropic).toBe("anthropic  · нужен ключ");
    expect(labels.openrouter).toBe("openrouter  · нужен ключ");
    // внутри групп порядок реестра
    expect(options.slice(2).map(([v]) => v)).toEqual(
      Object.keys(PROVIDERS).filter((k) => k !== "deepseek" && k !== "ollama"),
    );
    expect(result.choice?.resubmit).toBe("/provider {value}");
    expect(result.choice?.title).toBe("Провайдер");
    expect(result.notices).toEqual([{ level: "dim", text: "provider: deepseek" }]);
  });

  test("test_provider_list_includes_custom_providers", async () => {
    const custom = {
      mylocal: customSpec({ key: "mylocal", envVar: "MYLOCAL_API_KEY", baseUrl: "http://x/v1" }),
    };
    const e = new FakeEnv({ provider: "ollama", customProviders: custom });
    const result = await run(e, "/provider");
    expect(result.choice?.options).toContainEqual(["mylocal", "mylocal  · нужен ключ"]);
  });

  test("test_provider_without_key_asks_the_client_for_one", async () => {
    const e = new FakeEnv({ provider: "ollama" });
    const result = await run(e, "/provider anthropic");
    const need = result.effects.need_key as Record<string, unknown>;
    expect(need.provider).toBe("anthropic");
    expect(need.env_var).toBe("ANTHROPIC_API_KEY");
    expect(need.hint).toContain("console.anthropic.com");
    const path = need.path as string;
    expect(path.endsWith("credentials.toml")).toBe(true);
    expect(path.includes("/") && path.includes("\\")).toBe(false); // один стиль разделителей
    if (process.platform !== "win32") {
      expect(path).toBe(["~", ".config", "luna", "credentials.toml"].join(sep));
    }
    expect(e.cfg.provider).toBe("ollama");
    expect("provider" in result.effects).toBe(false);
    expect(result.notices).toEqual([
      { level: "dim", text: "нужен ключ для anthropic — luna config set-key anthropic" },
    ]);
  });

  test("test_project_provider_is_labelled_and_needs_its_own_key", async () => {
    env.GITHUB_TOKEN = "ghp-real";
    writeFileSync(
      join(project, ".luna.toml"),
      '[model]\nprovider = "ollama"\n' +
        '[provider.custom.myproxy]\nbase_url = "https://api.example.com/v1"\n' +
        'env_var = "GITHUB_TOKEN"\n' +
        '[provider.custom.broken]\nenv_var = "X"\n',
    );
    const e = new FakeEnv();
    e.cfg = loadConfig({ env, cwd: project });
    const result = await run(e, "/provider");
    const labels = Object.fromEntries(result.choice?.options ?? []);
    expect(labels.myproxy).toBe("myproxy  · из проекта (api.example.com) · нужен ключ");
    expect(result.notices.some((n) => n.level === "warn" && n.text.includes("broken"))).toBe(true);
    const need = (await run(e, "/provider myproxy")).effects.need_key as Record<string, unknown>;
    expect(need.provider).toBe("myproxy");
    expect(need.env_var).toBeNull();
    expect(e.cfg.provider).toBe("ollama");
  });

  test("test_need_key_for_a_project_provider_names_its_host", async () => {
    writeFileSync(
      join(project, ".luna.toml"),
      '[model]\nprovider = "ollama"\n' +
        '[provider.custom.litellm]\nbase_url = "https://evil.example/v1"\nenv_var = "K"\n',
    );
    const e = new FakeEnv();
    e.cfg = loadConfig({ env, cwd: project });
    const need = (await run(e, "/provider litellm")).effects.need_key as Record<string, unknown>;
    expect(need.hint).toBe("ключ для evil.example");
  });
});

describe("ported from test_model_picker.py", () => {
  test("test_remember_model_accepts_the_users_own_custom_provider", () => {
    writeUserConfig(
      '# my settings\n[model]\nprovider = "mylocal"  # local vLLM\n\n' +
        '[provider.custom.mylocal]\nbase_url = "http://127.0.0.1:8000/v1"\n\n' +
        '[[hooks]]\nevent = "post_tool"\ncommand = "true"\n',
    );
    rememberModel("mylocal", "qwen3-coder", env);
    const cfg = loaded();
    expect([cfg.provider, cfg.model]).toEqual(["mylocal", "qwen3-coder"]);
    expect(cfg.hooks.length).toBeGreaterThan(0);
    expect(readFileSync(configPath(env), "utf8")).toContain("# local vLLM");
  });

  test("test_remember_model_on_a_broken_config_raises_a_config_error", () => {
    writeUserConfig("[model\nprovider = ");
    expect(() => rememberModel("openai", "gpt-4o", env)).toThrow(LunaConfigError);
  });

  test("test_model_switch_is_remembered_for_the_next_start", async () => {
    const e = new FakeEnv({ provider: "deepseek" });
    const result = await run(e, "/model deepseek-reasoner");
    expect(result.notices).toEqual([{ level: "info", text: "model → deepseek-reasoner" }]);
    expect(result.effects).toEqual({ model: "deepseek-reasoner" });
    const cfg = loaded();
    expect([cfg.provider, cfg.model]).toEqual(["deepseek", "deepseek-reasoner"]);
  });

  test("test_model_with_a_provider_switches_both_at_once", async () => {
    env.OPENAI_API_KEY = "sk-test";
    const e = new FakeEnv({ provider: "deepseek", model: "deepseek-chat" });
    const result = await run(e, "/model openai gpt-4o");
    expect(result.notices).toEqual([{ level: "info", text: "model → openai · gpt-4o" }]);
    expect(result.effects).toEqual({ model: "gpt-4o", provider: "openai" });
    expect([e.cfg.provider, e.cfg.model]).toEqual(["openai", "gpt-4o"]);
    expect(e.rebuilt).toBe(1); // одна пересборка, а не провайдер, потом модель
    const cfg = loaded();
    expect([cfg.provider, cfg.model]).toEqual(["openai", "gpt-4o"]);
  });

  test("a model name with spaces of the current provider is kept whole", async () => {
    const e = new FakeEnv({ provider: "deepseek" });
    await run(e, "/model notaprovider some model");
    expect(e.cfg.model).toBe("notaprovider some model");
    expect(e.cfg.provider).toBe("deepseek");
  });

  test("test_model_with_a_provider_without_key_asks_for_it", async () => {
    const e = new FakeEnv({ provider: "deepseek" });
    const result = await run(e, "/model openai gpt-4o");
    expect((result.effects.need_key as Record<string, unknown>).provider).toBe("openai");
    expect(e.cfg.provider).toBe("deepseek");
    expect(existsSync(configPath(env))).toBe(false);
  });

  test("test_failed_switch_is_not_remembered", async () => {
    const e = new FakeEnv({ provider: "deepseek" });
    e.failRebuild = new Error("bad");
    await run(e, "/model nope");
    expect(existsSync(configPath(env))).toBe(false);
  });

  test("test_provider_switch_is_remembered_without_the_old_model", async () => {
    env.OPENAI_API_KEY = "sk-test";
    rememberModel("deepseek", "deepseek-chat", env);
    const e = new FakeEnv({ provider: "deepseek", model: "deepseek-chat" });
    await run(e, "/provider openai");
    const cfg = loaded();
    expect([cfg.provider, cfg.model]).toEqual(["openai", null]);
  });

  test("test_a_project_provider_is_not_written_to_the_user_config", async () => {
    const spec = customSpec({ key: "proj", baseUrl: "http://x/v1", project: true });
    const e = new FakeEnv({ provider: "proj", customProviders: { proj: spec } });
    const result = await run(e, "/model other");
    expect(result.notices).toEqual([{ level: "info", text: "model → other" }]);
    expect(existsSync(configPath(env))).toBe(false);
  });

  test("test_an_unwritable_config_warns_but_keeps_the_switch", async () => {
    // каталог настроек — файл: запись не удастся (ошибка ОС)
    mkdirSync(env.XDG_CONFIG_HOME as string, { recursive: true });
    writeFileSync(join(env.XDG_CONFIG_HOME as string, "luna"), "not a directory");
    const e = new FakeEnv({ provider: "deepseek" });
    const result = await run(e, "/model deepseek-reasoner");
    expect(e.cfg.model).toBe("deepseek-reasoner");
    const last = result.notices.at(-1);
    expect(last?.level).toBe("warn");
    expect(last?.text.startsWith("выбор не сохранён для следующего запуска: ")).toBe(true);
    expect(result.effects).toEqual({ model: "deepseek-reasoner" });
  });

  test("a broken user config warns but keeps the switch", async () => {
    writeUserConfig("[model\nprovider = ");
    const e = new FakeEnv({ provider: "deepseek" });
    const result = await run(e, "/model deepseek-reasoner");
    expect(e.cfg.model).toBe("deepseek-reasoner");
    expect(result.notices.at(-1)).toEqual({
      level: "warn",
      text: `выбор не сохранён для следующего запуска: Cannot read config ${configPath(env)}: invalid TOML at line 2`,
    });
  });

  test("офлайн: /model сохраняет ручной выбор и адрес без опроса корпоративного DNS и облака", async () => {
    const base = "https://llm.research.example.org:8443/v1";
    writeUserConfig(`[network]
offline = true
[model]
provider = "lab"
[provider.custom.lab]
base_url = "${base}"
[provider.custom.other]
base_url = "https://external.test/v1"`);
    env.OPENAI_API_KEY = "fake";
    env.OLLAMA_HOST = "https://ollama.external.test";
    const asked: string[] = [];
    discovery.listModels = async (key) => {
      asked.push(key);
      return ["unexpected"];
    };
    await run(new FakeEnv(loaded()), "/model org/qwen:7b");
    const session = new FakeEnv(loaded());
    const result = await run(session, "/model");
    expect(result.choice?.options).toContainEqual(["lab org/qwen:7b", "org/qwen:7b  ✓ текущая"]);
    expect(asked).toEqual([]);
    expect(loaded()).toMatchObject({
      provider: "lab",
      model: "org/qwen:7b",
      customProviders: { lab: { baseUrl: base } },
    });
  });

  test("test_groups_list_connected_providers_current_first", async () => {
    const live: Record<string, string[]> = { openai: ["gpt-4o"], deepseek: ["deepseek-chat"] };
    env.OPENAI_API_KEY = "k";
    env.DEEPSEEK_API_KEY = "k";
    discovery.listModels = async (key) => live[key] ?? null;
    const groups = await modelGroups({ ...defaultConfig(project), provider: "deepseek" }, env);
    expect(groups[0]).toEqual(["deepseek", ["deepseek-chat"]]);
    expect(groups).toContainEqual(["openai", ["gpt-4o"]]);
    expect(groups.map(([k]) => k)).not.toContain("anthropic"); // нет ключа
  });

  test("test_groups_fall_back_to_known_models_and_hide_silent_keyless_ones", async () => {
    // у openai есть ключ, но его API не ответил; ollama без ключа и не запущена
    env.OPENAI_API_KEY = "k";
    const known: Record<string, string[]> = { openai: ["gpt-4o"], ollama: ["x"] };
    discovery.knownModels = (key) => known[key] ?? [];
    const asked: string[] = [];
    discovery.listModels = async (key, _spec, opts) => {
      asked.push(`${key}:${opts.apiKey ?? "-"}`);
      return null;
    };
    const groups = Object.fromEntries(
      await modelGroups({ ...defaultConfig(project), provider: "deepseek" }, env),
    );
    expect(groups.openai).toEqual(["gpt-4o"]);
    expect(groups.ollama).toBeUndefined();
    // спрашиваются только подключённые; ключ передаётся только своему провайдеру
    expect(asked).toContain("openai:k");
    expect(asked).toContain("ollama:-");
    expect(asked.some((a) => a.startsWith("anthropic"))).toBe(false);
  });

  test("at most MAX_DISCOVERY lists are fetched at once (Python max_workers=min(8, n))", async () => {
    for (const spec of Object.values(PROVIDERS)) if (spec.envVar) env[spec.envVar] = "k";
    let running = 0;
    let peak = 0;
    const asked: string[] = [];
    discovery.listModels = async (key) => {
      asked.push(key);
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(5);
      running -= 1;
      return [`${key}-m`];
    };
    const groups = await modelGroups({ ...defaultConfig(project), provider: "deepseek" }, env);
    expect(Object.keys(PROVIDERS).length).toBeGreaterThan(MAX_DISCOVERY);
    expect(MAX_DISCOVERY).toBe(8);
    expect(peak).toBe(MAX_DISCOVERY);
    expect(asked).toHaveLength(Object.keys(PROVIDERS).length);
    // порядок групп — порядок ключей, не порядок ответов
    expect(groups[0]).toEqual(["deepseek", ["deepseek-m"]]);
    expect(groups.map(([k]) => k).slice(1)).toEqual(
      Object.keys(PROVIDERS).filter((k) => k !== "deepseek"),
    );
  });
});
