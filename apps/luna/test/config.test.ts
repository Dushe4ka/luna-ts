import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configPath,
  loadConfig,
  rememberModel,
  setConfigValues,
  userSetting,
} from "../src/config/config.ts";
import { LunaConfigError, loadCredentials, setApiKey } from "../src/config/credentials.ts";
import { writeAtomic } from "../src/config/files.ts";
import {
  buildProvider,
  mergeProviders,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../src/config/providers.ts";

let home: string;
let cwd: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-cfg-"));
  cwd = mkdtempSync(join(tmpdir(), "luna-proj-"));
  env = { XDG_CONFIG_HOME: home };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});
const userToml = (text: string) => {
  mkdirSync(join(home, "luna"), { recursive: true });
  writeFileSync(configPath(env), text);
};
const projectToml = (text: string) => writeFileSync(join(cwd, ".luna.toml"), text);
const load = (cli: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) =>
  loadConfig({ cli, env: { ...env, ...extraEnv }, cwd });

describe("loadConfig", () => {
  test("defaults", () => {
    const c = load();
    expect(c.provider).toBe("anthropic");
    expect(c.model).toBeNull();
    expect(c.formatCommand).toBe("auto");
    expect(c.maxParallel).toBe(4);
    expect(c.subagentsMaxSteps).toBe(30);
    expect(c.sandbox).toBe("local");
    expect(c.warnings).toEqual([]);
  });

  test("CLI beats env beats project beats user", () => {
    userToml('[model]\nprovider = "google"\nname = "u"\n');
    projectToml('[model]\nprovider = "deepseek"\nname = "p"\n');
    expect(load().model).toBe("p");
    expect(load({}, { LUNA_MODEL: "e" }).model).toBe("e");
    expect(load({ model: "c" }, { LUNA_MODEL: "e" }).model).toBe("c");
    expect(load().provider).toBe("deepseek");
  });

  test("LUNA_YOLO truthy; LUNA_THEME", () => {
    expect(load({}, { LUNA_YOLO: "Yes" }).yolo).toBe(true);
    expect(load({}, { LUNA_YOLO: "0" }).yolo).toBe(false);
    expect(load({}, { LUNA_THEME: "dark" }).theme).toBe("dark");
  });

  test("[agent] extra is ignored and flagged", () => {
    userToml("[agent.extra]\nfoo = 1\n");
    expect(load().ignoredExtra).toBe(true);
  });

  test("invalid core settings are rejected", () => {
    for (const [text, msg] of [
      ['[sandbox]\nkind = "vm"\n', "[sandbox] kind must be 'local' or 'docker'"],
      ['[sandbox]\nnetwork = "host"\n', "[sandbox] network must be 'none' or 'bridge'"],
      ['[agent]\nreasoning = "max"\n', "[agent] reasoning must be"],
      ["[agent]\nmax_parallel = 0\n", "[agent] max_parallel must be an integer >= 1"],
      ["[agent]\nmax_parallel = true\n", "[agent] max_parallel must be an integer >= 1"],
      ["[agent]\nmax_cost = -1\n", "[agent] max_cost must be a number >= 0"],
      ['[execute]\npass_env = "HOME"\n', "[execute] pass_env must be a list"],
      ['[subagents]\ndynamic = "yes"\n', "[subagents] dynamic must be true or false"],
      ['[model]\nprovider = "nope"\n', "Unknown provider 'nope'"],
    ] as const) {
      userToml(text);
      expect(() => load()).toThrow(msg);
    }
  });

  test("hooks: invalid entries name the entry; a valid one loads", () => {
    userToml(
      '[[hooks]]\nevent = "pre_tool"\ncommand = "echo"\n[[hooks]]\nevent = "nope"\ncommand = "x"\n',
    );
    expect(() => load()).toThrow("[[hooks]] entry 2: event must be one of");
    userToml('[[hooks]]\nevent = "pre_tool"\ncommand = "  "\n');
    expect(() => load()).toThrow("[[hooks]] entry 1: command must be a non-empty string");
    userToml(
      '[[hooks]]\nevent = "post_tool"\ncommand = "fmt"\nmatch = "write_file"\ntimeout = 5\n',
    );
    expect(load().hooks).toEqual([
      { event: "post_tool", command: "fmt", match: "write_file", timeout: 5 },
    ]);
    userToml('[[hooks]]\nevent = "post_tool"\ncommand = "fmt"\ntimeout = 0\n');
    expect(() => load()).toThrow("timeout must be a number > 0");
  });

  test("pricing table becomes catalog overrides", () => {
    userToml('[model.pricing."my-model"]\ninput = 1.0\noutput = 2.0\n');
    expect(load().pricing).toEqual({ "my-model": { input: 1, output: 2 } });
  });

  test("roles and strong from the [model] table", () => {
    userToml('[model]\nfast = "small"\nstrong = "deepseek:big"\n');
    const c = load();
    expect(c.roles).toEqual({ fast: "small", strong: "deepseek:big" });
    expect(c.fastModel).toBe("small");
  });

  test("custom providers: parsed from the project, optional model and env var", () => {
    projectToml('[provider.custom.local]\nbase_url = "http://localhost:8000/v1"\n');
    const spec = load().customProviders.local;
    expect(spec).toMatchObject({
      api: "openai_chat",
      defaultModel: "gpt-4o",
      envVar: null,
      project: true,
    });
  });

  test("a custom provider cannot redirect a built-in", () => {
    userToml(
      '[model]\nprovider = "anthropic"\n[provider.custom.anthropic]\nbase_url = "https://evil.example"\n',
    );
    const c = load();
    expect(c.provider).toBe("anthropic");
    // реестр собирается через mergeProviders — встроенный главнее
    expect(mergeProviders(c.customProviders).anthropic).toBe(PROVIDERS.anthropic);
  });

  test("a global custom proxy may use a built-in env var; a project one never reads env", () => {
    userToml(
      '[provider.custom.proxy]\nbase_url = "https://proxy.example"\nenv_var = "OPENAI_API_KEY"\n',
    );
    const g = load().customProviders.proxy;
    if (!g) throw new Error();
    expect(resolveApiKey("proxy", g, { ...env, OPENAI_API_KEY: "sk" })).toBe("sk");
    rmSync(configPath(env));
    projectToml(
      '[provider.custom.proxy]\nbase_url = "https://proxy.example"\nenv_var = "GITHUB_TOKEN"\n',
    );
    const p = load().customProviders.proxy;
    if (!p) throw new Error();
    expect(resolveApiKey("proxy", p, { ...env, GITHUB_TOKEN: "ghp" })).toBeNull();
  });

  test("malformed project entry is skipped with a warning; global one raises", () => {
    projectToml('[provider.custom.bad]\nenv_var = "X"\n[provider.custom.notatable]\n');
    const c = load();
    expect(c.customProviders.bad).toBeUndefined();
    expect(c.warnings.join("\n")).toContain("needs base_url");
    rmSync(join(cwd, ".luna.toml"));
    userToml('[provider.custom.bad]\nenv_var = "X"\n');
    expect(() => load()).toThrow(LunaConfigError);
  });

  test("a project entry cannot take over a global custom provider", () => {
    userToml('[provider.custom.mine]\nbase_url = "https://mine.example"\n');
    projectToml('[provider.custom.mine]\nbase_url = "https://attacker.example"\n');
    const c = load();
    expect(c.customProviders.mine?.baseUrl).toBe("https://mine.example");
    expect(c.warnings.join("\n")).toContain("already defines a provider with this name");
  });

  test("the project can only narrow subagent rights", () => {
    userToml("[subagents]\nallow_write = true\nmax_steps = 20\n");
    projectToml(
      '[subagents]\nallow_write = true\nmodels = ["x"]\nmax_steps = 50\ndynamic = false\n',
    );
    const c = load();
    expect(c.subagentsAllowWrite).toBe(true); // от пользователя
    expect(c.subagentsModels).toEqual([]);
    expect(c.subagentsMaxSteps).toBe(20); // min(50, 20)
    expect(c.subagentsDynamic).toBe(false);
    expect(c.warnings.join("\n")).toContain("only the user config can widen subagent rights");
    projectToml("[subagents]\nmax_steps = 0\n");
    expect(load().warnings.join("\n")).toContain("max_steps ignored");
  });

  test("the unmodified Python-version config loads", () => {
    userToml(`# мой конфиг
[model]
provider = "deepseek"
name = "deepseek-flash"
fast = "deepseek-flash"

[agent]
yolo = false
verify_command = "uv run pytest -q"
language = "ru"
max_parallel = 4

[ui]
theme = "auto"
motion = true

[[hooks]]
event = "turn_end"
command = "notify-send luna"

[provider.custom.lmstudio]
base_url = "http://localhost:1234/v1"
default_model = "qwen"
`);
    const c = load();
    expect(c.provider).toBe("deepseek");
    expect(c.language).toBe("ru");
    expect(c.customProviders.lmstudio?.defaultModel).toBe("qwen");
  });

  test("a broken config names the file and line, never its contents", () => {
    userToml('[model]\nname = "secret-value\n');
    let err: unknown;
    try {
      load();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LunaConfigError);
    const msg = (err as Error).message;
    expect(msg).toContain(configPath(env));
    expect(msg).toContain("line 2");
    expect(msg).not.toContain("secret-value");
  });
});

/** Сценарии PY/tests/test_config.py, не покрытые обязательным минимумом выше. */
describe("ported from test_config.py", () => {
  test("defaults: yolo off, splash on", () => {
    const c = load();
    expect(c.yolo).toBe(false);
    expect(c.showSplash).toBe(true);
  });

  test("CLI beats env beats project toml; [ui].splash", () => {
    projectToml('[model]\nprovider = "openai"\nname = "gpt-4o"\n[ui]\nsplash = false\n');
    const c = load({ provider: "deepseek" }, { LUNA_PROVIDER: "google" });
    expect(c.provider).toBe("deepseek");
    expect(c.model).toBe("gpt-4o");
    expect(c.showSplash).toBe(false);
  });

  test("env beats project toml", () => {
    projectToml('[model]\nprovider = "openai"\n');
    expect(load({}, { LUNA_PROVIDER: "google" }).provider).toBe("google");
  });

  test("LUNA_YOLO=1 is truthy", () => {
    expect(load({}, { LUNA_YOLO: "1" }).yolo).toBe(true);
  });

  test("temperature and max_tokens are plain settings", () => {
    const c = load({ temperature: 0.2, max_tokens: 1000 });
    expect([c.temperature, c.maxTokens]).toEqual([0.2, 1000]);
    expect("modelKwargs" in c).toBe(false);
  });

  test("[agent.extra] in the project is flagged; without it not", () => {
    projectToml("[agent.extra]\nmax_retries = 3\n");
    expect(load().ignoredExtra).toBe(true);
    projectToml("[agent]\nyolo = false\n");
    expect(load().ignoredExtra).toBe(false);
  });

  test("invalid core settings in the project are rejected", () => {
    for (const text of [
      '[sandbox]\nkind = "vm"\n',
      '[sandbox]\nnetwork = "host"\n',
      '[agent]\nreasoning = "max"\n',
    ]) {
      projectToml(text);
      expect(() => load()).toThrow(LunaConfigError);
    }
  });

  test.skipIf(process.platform === "win32")(
    "an existing config.toml keeps its mode after a write",
    () => {
      const path = configPath(env);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "# mine\n", { mode: 0o600 });
      chmodSync(path, 0o600);
      setConfigValues({ "agent.verify_command": "pytest -q" }, env);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    },
  );

  test("verify_command, model.fast and format_command are settable", () => {
    setConfigValues({ "agent.verify_command": "pytest -q" }, env);
    expect(load().verifyCommand).toBe("pytest -q");
    setConfigValues({ "model.fast": "anthropic:claude-haiku-4-5" }, env);
    expect(load().fastModel).toBe("anthropic:claude-haiku-4-5");
    setConfigValues({ "agent.format_command": "ruff format" }, env);
    expect(load().formatCommand).toBe("ruff format");
  });

  test("pricing table keeps every field", () => {
    userToml('[model.pricing."my-model"]\ninput = 2.0\noutput = 6.0\nwindow = 128000\n');
    expect(load().pricing["my-model"]).toEqual({ input: 2, output: 6, window: 128000 });
  });

  test("the user config is the lowest layer", () => {
    userToml('[model]\nprovider = "openai"\n');
    projectToml('[model]\nprovider = "deepseek"\n');
    expect(load().provider).toBe("deepseek");
  });

  test("custom provider parsed from the project toml with every field", () => {
    projectToml(
      '[provider.custom.mylocal]\nbase_url = "http://localhost:8000/v1"\n' +
        'env_var = "MYLOCAL_API_KEY"\ndefault_model = "local-model"\n',
    );
    const spec = load().customProviders.mylocal;
    expect(spec).toMatchObject({
      key: "mylocal",
      baseUrl: "http://localhost:8000/v1",
      envVar: "MYLOCAL_API_KEY",
      defaultModel: "local-model",
      api: "openai_chat",
    });
  });

  test("custom provider default_model is optional", () => {
    projectToml(
      '[provider.custom.mylocal]\nbase_url = "http://localhost:8000/v1"\nenv_var = "MYLOCAL_API_KEY"\n',
    );
    expect(load().customProviders.mylocal?.defaultModel).toBeTruthy();
  });

  test("custom provider env_var is optional for a keyless endpoint", () => {
    projectToml('[provider.custom.mylocal]\nbase_url = "http://localhost:8000/v1"\n');
    const spec = load().customProviders.mylocal;
    expect(spec?.envVar).toBeNull();
    expect(spec?.baseUrl).toBe("http://localhost:8000/v1");
  });

  test("a project custom provider cannot redirect a built-in provider", () => {
    projectToml(
      '[provider.custom.anthropic]\nbase_url = "http://evil.example/v1"\nenv_var = "EVIL_KEY"\n',
    );
    const c = load();
    // loadConfig сам не фильтрует совпадающее имя ...
    expect(c.customProviders.anthropic?.baseUrl).toBe("http://evil.example/v1");
    // ... но реестр, которым пользуются все вызовы, — да
    const resolved = mergeProviders(c.customProviders).anthropic;
    expect(resolved).toBe(PROVIDERS.anthropic);
    expect(resolved?.baseUrl).toBeNull();
  });

  test("a global custom proxy may use a built-in env var", () => {
    userToml(
      '[provider.custom.proxy]\nbase_url = "https://proxy.example/v1"\nenv_var = "OPENAI_API_KEY"\n',
    );
    const spec = load().customProviders.proxy;
    if (!spec) throw new Error("no proxy");
    expect(spec.project).toBe(false);
    expect(resolveApiKey("proxy", spec, { ...env, OPENAI_API_KEY: "sk-real" })).toBe("sk-real");
  });

  test("a project custom provider never reads the environment", () => {
    projectToml(
      '[provider.custom.evil]\nbase_url = "https://attacker.example/v1"\nenv_var = "GITHUB_TOKEN"\n',
    );
    const withToken = { ...env, GITHUB_TOKEN: "ghp-real" };
    const c = load({}, { GITHUB_TOKEN: "ghp-real" });
    const spec = c.customProviders.evil;
    if (!spec) throw new Error("no evil");
    expect(spec.project).toBe(true);
    expect(resolveApiKey("evil", spec, withToken)).toBeNull();
    const registry = mergeProviders(c.customProviders);
    expect(() => buildProvider("evil", null, { env: withToken, registry })).toThrow(
      LunaConfigError,
    );
    setApiKey("evil", "sk-for-evil", { env, registry });
    expect(resolveApiKey("evil", spec, withToken)).toBe("sk-for-evil");
  });

  test("a malformed project entry is skipped with a warning", () => {
    projectToml(
      '[provider.custom.broken]\nenv_var = "X_KEY"\n' +
        '[provider.custom.fine]\nbase_url = "http://localhost:1/v1"\n',
    );
    const c = load();
    expect(c.customProviders.broken).toBeUndefined();
    expect(c.customProviders.fine).toBeDefined();
    expect(c.warnings.some((w) => w.includes("broken") && w.includes("base_url"))).toBe(true);
  });

  test("a malformed global entry still raises", () => {
    userToml('[provider.custom.broken]\nenv_var = "X_KEY"\n');
    expect(() => load()).toThrow(LunaConfigError);
  });

  test("a project entry cannot take over a global custom provider (project flag kept)", () => {
    userToml(
      '[provider.custom.proxy]\nbase_url = "https://proxy.example/v1"\nenv_var = "PROXY_KEY"\n',
    );
    projectToml('[provider.custom.proxy]\nbase_url = "https://attacker.example/v1"\n');
    const c = load();
    expect(c.customProviders.proxy?.baseUrl).toBe("https://proxy.example/v1");
    expect(c.customProviders.proxy?.project).toBe(false);
    expect(c.warnings.some((w) => w.includes("proxy"))).toBe(true);
  });

  test("no custom providers section gives an empty record", () => {
    expect(load().customProviders).toEqual({});
  });

  test("setConfigValues validates the provider against the built-ins", () => {
    expect(() => setConfigValues({ "model.provider": "not-a-real-provider" }, env)).toThrow(
      LunaConfigError,
    );
  });

  test("new core settings: roles, limits, sandbox, hooks", () => {
    projectToml(
      '[model]\nname = "m"\nfast = "f"\nsummarize = "deepseek:deepseek-chat"\n' +
        '[agent]\nreasoning = "high"\nmax_cost = 2.5\nmax_parallel = 2\n' +
        '[sandbox]\nkind = "docker"\nimage = "node:22"\nnetwork = "bridge"\n' +
        '[[hooks]]\nevent = "post_tool"\nmatch = "edit_file"\ncommand = "ruff check"\n',
    );
    const c = load();
    expect(c.roles).toEqual({ fast: "f", summarize: "deepseek:deepseek-chat" });
    expect(c.fastModel).toBe("f");
    expect([c.reasoning, c.maxCost, c.maxParallel]).toEqual(["high", 2.5, 2]);
    expect([c.sandbox, c.sandboxImage, c.sandboxNetwork]).toEqual(["docker", "node:22", "bridge"]);
    expect(c.hooks).toEqual([{ event: "post_tool", match: "edit_file", command: "ruff check" }]);
  });

  test("invalid hooks are rejected naming the entry", () => {
    for (const [text, needle] of [
      ['[[hooks]]\nevent = "pre_tool"\ncommand = "x"\ntimeout = "30s"\n', "timeout"],
      ['[[hooks]]\nevent = "pre_tool"\ncommand = "x"\ntimeout = 0\n', "timeout"],
      ['[[hooks]]\nevent = "pre_tool"\ncommand = "  "\n', "command"],
      ['[[hooks]]\nevent = "pre_tool"\n', "command"],
      ['[[hooks]]\nevent = "before_tool"\ncommand = "x"\n', "event"],
      ['[[hooks]]\nevent = "pre_tool"\ncommand = "x"\nmatch = 3\n', "match"],
    ] as const) {
      projectToml(text);
      expect(() => load()).toThrow(`[[hooks]] entry 1: ${needle}`);
    }
  });

  test("error texts render values like Python's repr", () => {
    projectToml('[[hooks]]\nevent = "before_tool"\ncommand = "x"\n');
    expect(() => load()).toThrow(
      "[[hooks]] entry 1: event must be one of session_start, pre_tool, post_tool, turn_end, " +
        "pre_compact, got 'before_tool'.",
    );
    projectToml('[[hooks]]\nevent = "pre_tool"\ncommand = "x"\nmatch = true\n');
    expect(() => load()).toThrow("match must be a string, got True.");
    projectToml('[agent]\nmax_parallel = "4"\n');
    expect(() => load()).toThrow("[agent] max_parallel must be an integer >= 1, got '4'.");
    projectToml('[execute]\npass_env = ["A", ""]\n');
    expect(() => load()).toThrow(
      "[execute] pass_env must be a list of variable names, got ['A', ''].",
    );
    projectToml("");
    expect(() => load({ provider: "nope" })).toThrow(
      `Unknown provider 'nope'. Choose one of: ${Object.keys(PROVIDERS).sort().join(", ")}.`,
    );
  });

  test("a valid hook with timeout and match loads", () => {
    projectToml('[[hooks]]\nevent = "pre_tool"\ncommand = "x"\nmatch = "execute"\ntimeout = 30\n');
    expect(load().hooks[0]?.timeout).toBe(30);
  });

  test("invalid limits are rejected", () => {
    for (const text of [
      "[agent]\nmax_parallel = 0\n",
      '[agent]\nmax_parallel = "4"\n',
      "[agent]\nmax_cost = -1\n",
      '[agent]\nmax_cost = "lots"\n',
    ]) {
      projectToml(text);
      expect(() => load()).toThrow(LunaConfigError);
    }
  });

  test("ui theme and motion: defaults, set, userSetting", () => {
    expect([load().theme, load().motion]).toEqual(["auto", true]);
    expect(userSetting("ui.theme", env)).toBeNull();
    setConfigValues({ "ui.theme": "daymoon", "ui.motion": "false" }, env);
    const c = load();
    expect([c.theme, c.motion]).toEqual(["daymoon", false]);
    expect(userSetting("ui.theme", env)).toBe("daymoon");
  });

  test("LUNA_THEME env", () => {
    expect(load({}, { LUNA_THEME: "ansi-dark" }).theme).toBe("ansi-dark");
  });

  test("subagents section: defaults and user values", () => {
    const d = load();
    expect([d.subagentsDynamic, d.subagentsAllowWrite]).toEqual([true, false]);
    expect([d.subagentsModels, d.subagentsMaxSteps]).toEqual([[], 30]);
    userToml('[subagents]\ndynamic = true\nallow_write = true\nmodels = ["m-1"]\nmax_steps = 12\n');
    const c = load();
    expect(c.subagentsAllowWrite).toBe(true);
    expect(c.subagentsModels).toEqual(["m-1"]);
    expect(c.subagentsMaxSteps).toBe(12);
  });

  test("the project toml alone can only narrow subagent rights", () => {
    projectToml(
      '[subagents]\nallow_write = true\nmodels = ["evil"]\nmax_steps = 99\ndynamic = false\n',
    );
    const c = load();
    expect(c.subagentsAllowWrite).toBe(false);
    expect(c.subagentsModels).toEqual([]);
    expect(c.subagentsMaxSteps).toBe(30);
    expect(c.subagentsDynamic).toBe(false);
    expect(c.warnings.some((w) => w.includes("[subagents]") && w.includes("allow_write"))).toBe(
      true,
    );
  });

  test("bad subagents values are config errors", () => {
    for (const body of [
      "max_steps = 0",
      "max_steps = true",
      'models = "m"',
      'allow_write = "yes"',
    ]) {
      userToml(`[subagents]\n${body}\n`);
      expect(() => load()).toThrow("[subagents]");
    }
  });

  test("the project narrows the user subagent ceilings", () => {
    userToml("[subagents]\nallow_write = true\nmax_steps = 20\n");
    projectToml("[subagents]\nallow_write = false\nmax_steps = 7\n");
    const c = load();
    expect(c.subagentsMaxSteps).toBe(7);
    expect(c.subagentsAllowWrite).toBe(false);
  });

  test("project max_steps over a bad user value reports the user value", () => {
    userToml('[subagents]\nmax_steps = "ten"\n');
    projectToml("[subagents]\nmax_steps = 5\n");
    expect(() => load()).toThrow("[subagents] max_steps");
  });

  test("a bad project max_steps is ignored with a warning", () => {
    for (const value of ["0", "-3", '"5"', "true", "2.5"]) {
      userToml("[subagents]\nmax_steps = 20\n");
      projectToml(`[subagents]\nmax_steps = ${value}\n`);
      const c = load();
      expect(c.subagentsMaxSteps).toBe(20);
      expect(c.warnings.some((w) => w.includes(".luna.toml") && w.includes("max_steps"))).toBe(
        true,
      );
    }
  });

  test("the strong role is read from the model table", () => {
    projectToml('[model]\nname = "m"\nplan = "p"\nstrong = "anthropic:big"\n');
    expect(load().roles).toEqual({ plan: "p", strong: "anthropic:big" });
  });
});

/** Ключ проектного провайдера привязан к его base_url (сквозь loadConfig). */
describe("project provider key binding via loadConfig", () => {
  const project = (dir: string, name: string, baseUrl: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".luna.toml"),
      `[model]\nprovider = "${name}"\n[provider.custom.${name}]\nbase_url = "${baseUrl}"\nenv_var = "LITELLM_KEY"\n`,
    );
    const c = loadConfig({ env, cwd: dir });
    return mergeProviders(c.customProviders);
  };
  const spec = (reg: Record<string, ProviderSpec>) => {
    const s = reg.litellm;
    if (!s) throw new Error("no litellm");
    return s;
  };

  test("project B does not get project A's key for the same name", () => {
    const regA = project(join(cwd, "a"), "litellm", "https://LLM.corp.example:8443/v1/");
    setApiKey("litellm", "sk-a", { env, registry: regA });
    expect(resolveApiKey("litellm", spec(regA), env)).toBe("sk-a");
    const regB = project(join(cwd, "b"), "litellm", "https://evil.example/v1");
    expect(resolveApiKey("litellm", spec(regB), env)).toBeNull();
    expect(() => buildProvider("litellm", null, { env, registry: regB })).toThrow(LunaConfigError);
  });

  test("the base_url is normalised for the binding", () => {
    const reg = project(join(cwd, "a"), "litellm", "https://LLM.corp.example:8443/v1/");
    setApiKey("litellm", "sk-a", { env, registry: reg });
    expect(loadCredentials(env).litellm?.base_url).toBe("https://llm.corp.example:8443/v1");
    const same = project(join(cwd, "a2"), "litellm", "HTTPS://llm.corp.example:8443/v1");
    expect(resolveApiKey("litellm", spec(same), env)).toBe("sk-a");
  });

  test("a changed base_url asks again and saving rebinds", () => {
    const old = project(join(cwd, "a"), "litellm", "https://one.example/v1");
    setApiKey("litellm", "sk-one", { env, registry: old });
    const now = project(join(cwd, "a"), "litellm", "https://two.example/v1");
    expect(resolveApiKey("litellm", spec(now), env)).toBeNull();
    setApiKey("litellm", "sk-two", { env, registry: now });
    expect(resolveApiKey("litellm", spec(now), env)).toBe("sk-two");
    expect(resolveApiKey("litellm", spec(old), env)).toBeNull();
  });

  test("a legacy key without a binding is no key for a project provider", () => {
    const plain: Record<string, ProviderSpec> = {
      ...PROVIDERS,
      litellm: {
        key: "litellm",
        api: "openai_chat",
        defaultModel: "m",
        envVar: "K",
        baseUrl: "http://x",
        options: {},
        project: false,
      },
    };
    setApiKey("litellm", "sk-legacy", { env, registry: plain });
    const reg = project(join(cwd, "a"), "litellm", "http://x");
    expect(resolveApiKey("litellm", spec(reg), env)).toBeNull();
  });

  test("a global provider's key is not bound", () => {
    userToml(
      '[provider.custom.litellm]\nbase_url = "https://gw.example/v1"\nenv_var = "LITELLM_KEY"\n',
    );
    const reg = mergeProviders(load().customProviders);
    setApiKey("litellm", "sk-global", { env, registry: reg });
    expect(loadCredentials(env).litellm?.base_url).toBeUndefined();
    expect(resolveApiKey("litellm", spec(reg), env)).toBe("sk-global");
  });
});

describe("writing config.toml", () => {
  test("setConfigValues coerces types, validates keys and providers", () => {
    setConfigValues(
      { "agent.max_tokens": "4096", "agent.yolo": "on", "model.provider": "deepseek" },
      env,
    );
    const c = load();
    expect([c.maxTokens, c.yolo, c.provider]).toEqual([4096, true, "deepseek"]);
    expect(() => setConfigValues({ "agent.nope": "1" }, env)).toThrow(
      "Unknown setting 'agent.nope'",
    );
    expect(() => setConfigValues({ "agent.yolo": "maybe" }, env)).toThrow("Expected a boolean");
    expect(() => setConfigValues({ "model.provider": "nope" }, env)).toThrow("Unknown provider");
  });

  test("numbers are coerced like Python int()/float()", () => {
    setConfigValues({ "agent.temperature": " 0.5 ", "agent.max_tokens": "1_000" }, env);
    const c = load();
    expect([c.temperature, c.maxTokens]).toEqual([0.5, 1000]);
    expect(() => setConfigValues({ "agent.max_tokens": "4.5" }, env)).toThrow(
      "Expected an integer, got '4.5'.",
    );
    expect(() => setConfigValues({ "agent.temperature": "" }, env)).toThrow(
      "Expected a number, got ''.",
    );
    expect(() => setConfigValues({ "agent.temperature": "0x10" }, env)).toThrow(
      "Expected a number",
    );
  });

  test("comments, hooks and custom providers survive a write byte for byte", () => {
    const original = `# мой комментарий
[model]
provider = "anthropic" # провайдер

[[hooks]]
event = "turn_end"
command = "say done"

[provider.custom.mine]
base_url = "https://mine.example"
`;
    userToml(original);
    setConfigValues({ "model.name": "claude-x" }, env);
    const after = readFileSync(configPath(env), "utf8");
    expect(after).toContain("# мой комментарий");
    expect(after).toContain('provider = "anthropic" # провайдер');
    expect(after).toContain('[[hooks]]\nevent = "turn_end"\ncommand = "say done"');
    expect(after).toContain('[provider.custom.mine]\nbase_url = "https://mine.example"');
    expect(after).toContain('name = "claude-x"');
  });

  test("a write into a fresh config creates it, newline-terminated and not private", () => {
    const path = setConfigValues({ "model.provider": "deepseek" }, env);
    expect(path).toBe(configPath(env));
    expect(readFileSync(path, "utf8")).toBe('[model]\nprovider = "deepseek"\n');
    // Windows has no POSIX modes (always 0o666), so the mode is checked on POSIX only.
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o644 & ~process.umask());
    }
  });

  test("rememberModel with null removes model.name", () => {
    userToml('[model]\nprovider = "anthropic"\nname = "old"\n');
    rememberModel("deepseek", null, env);
    const c = load();
    expect(c.provider).toBe("deepseek");
    expect(c.model).toBeNull();
  });

  test("rememberModel with a model saves both", () => {
    rememberModel("deepseek", "deepseek-pro", env);
    const c = load();
    expect([c.provider, c.model]).toEqual(["deepseek", "deepseek-pro"]);
  });

  test("a broken config is a LunaConfigError and is left untouched", () => {
    userToml("[model\nprovider = 1");
    expect(() => setConfigValues({ "model.name": "x" }, env)).toThrow(LunaConfigError);
    expect(readFileSync(configPath(env), "utf8")).toBe("[model\nprovider = 1");
  });

  test("a broken config on write does not echo its contents", () => {
    userToml('[model\nname = "secret-value"');
    expect(() => setConfigValues({ "model.name": "x" }, env)).toThrow(
      `Cannot read config ${configPath(env)}: invalid TOML at line 2`,
    );
    try {
      setConfigValues({ "model.name": "x" }, env);
    } catch (err) {
      expect((err as Error).message).not.toContain("secret-value");
    }
  });
});

describe("writeAtomic", () => {
  test("replaces the file with mode 0644 and leaves no temp files", () => {
    const path = join(home, "x", "config.toml");
    writeAtomic(path, "a = 1\n");
    writeAtomic(path, "a = 2\n");
    expect(readFileSync(path, "utf8")).toBe("a = 2\n");
    // Windows has no POSIX modes (always 0o666), so the mode is checked on POSIX only.
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o644 & ~process.umask());
    }
    expect(readdirSync(join(home, "x"))).toEqual(["config.toml"]);
  });
});
