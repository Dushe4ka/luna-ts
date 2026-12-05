/**
 * Сборка агента Luna на `luna-core` из разрешённого `LunaConfig`. Перенос
 * `PY/luna/core/agent.py` `build_agent` без MCP, субагентов, LSP и `task_*` (фаза 6).
 */
import { join } from "node:path";
import {
  Agent,
  type Approver,
  appendRule,
  buildSystemPrompt,
  builtinTools,
  Compactor,
  DEFAULT_APPROVAL,
  DockerSandbox,
  discover,
  gated,
  Hooks,
  LocalSandbox,
  loadCommandHooks,
  loadPricingCache,
  Policy,
  type Provider,
  type RateGate,
  Rules,
  RulesFileError,
  remember,
  type Sandbox,
  type SkillDir,
  saveSkillTool,
  skillTool,
  type Tool,
  userConfigDir,
  Workspace,
} from "@luna/core";
import type { LunaConfig } from "./config/config.ts";
import { LunaConfigError } from "./config/credentials.ts";
import { buildProvider, mergeProviders } from "./config/providers.ts";
import { rolesFromConfig } from "./config/roles.ts";
import { LUNA_SYSTEM_PROMPT } from "./prompts.ts";

type Env = Record<string, string | undefined>;

/**
 * Мутирующие инструменты расширений, которые идут через подтверждение (Python
 * `EXTENSION_APPROVALS` без `manage_mcp` / `manage_skills` — они появятся в фазе 6).
 */
export const EXTENSION_APPROVALS: ReadonlySet<string> = new Set(["remember", "save_skill"]);

/** Агент и ресурсы, которые закрываются вместе с ним. */
export interface AgentBundle {
  agent: Agent;
  /** Закрыть песочницу (контейнер Docker). */
  close(): Promise<void>;
}

export interface BuildAgentOptions {
  /**
   * Подменённый адаптер (тесты — `FakeProvider`); модель тогда — `config.model` или
   * `"fake-model"`. Функция вызывается только после проверки правил и ролей.
   */
  provider?: Provider | (() => Provider);
  onWarn?: (text: string) => void;
  planFlag?: () => boolean;
  hooks?: Hooks;
  /** Нет — подтверждения приходят через `session.decide`. */
  approver?: Approver;
  /** Окружение для ключей и каталога настроек; по умолчанию `process.env`. */
  env?: Env;
  /**
   * Общий для процесса rate gate: все провайдеры агента (основной, ролей, компакции) идут
   * через него. Приложение создаёт один на процесс и передаёт каждому `buildAgent`.
   */
  gate?: RateGate;
}

/** Каталоги скилов: пользовательский, затем проектный (проектный перекрывает). */
export function skillDirs(workdir: string, env: Env = process.env): SkillDir[] {
  const configDir = userConfigDir(env);
  return [
    { scope: "user", dir: join(configDir, "skills"), root: configDir },
    { scope: "project", dir: join(workdir, ".luna", "skills"), root: workdir },
  ];
}

/** Папки, о чьём `[agent] extra` уже предупредили в этом процессе. */
const WARNED_EXTRA = new Set<string>();

/**
 * Собрать агента Luna. Проектные файлы (`[[hooks]]`, `[sandbox]`, `.luna/permissions.toml`)
 * могут запускать код, поэтому агента собирают только для доверенной папки.
 */
export async function buildAgent(
  config: LunaConfig,
  opts: BuildAgentOptions,
): Promise<AgentBundle> {
  const env = opts.env ?? process.env;
  const onWarn = opts.onWarn ?? ((text: string) => console.warn(text));
  const workspace = new Workspace(config.workdir);
  const workdir = workspace.root;
  const registry = mergeProviders(config.customProviders);
  if (config.ignoredExtra && !WARNED_EXTRA.has(workdir)) {
    // один раз на папку: пересборка (/reload) не повторяет, общий сервер скажет каждой
    WARNED_EXTRA.add(workdir);
    onWarn(
      "[agent] extra is no longer used (it held LangChain model kwargs); " +
        "use temperature, max_tokens and reasoning",
    );
  }
  const configDir = userConfigDir(env);
  const projectRules = join(workdir, ".luna", "permissions.toml");
  let rules: Rules;
  try {
    rules = Rules.load([join(configDir, "config.toml"), projectRules]);
  } catch (err) {
    // fail closed: без deny-правил не работаем
    if (err instanceof RulesFileError) throw new LunaConfigError(err.message);
    throw err;
  }
  const policy = new Policy({
    rules,
    approvalTools: new Set([...DEFAULT_APPROVAL, ...EXTENSION_APPROVALS]),
    yolo: config.yolo,
    planMode: opts.planFlag ?? false,
    workspace,
    persistRule: (rule) => {
      appendRule(projectRules, rule);
    },
  });
  const dirs = () => skillDirs(workdir, env);
  const tools: Tool[] = [
    ...builtinTools(),
    remember,
    skillTool(dirs),
    saveSkillTool((project) => {
      const { dir, root } = dirs()[project ? 1 : 0] as SkillDir;
      return { dir, root };
    }),
  ];
  const { gate } = opts;
  const wrap = (p: Provider): Provider => (gate ? gated(p, gate) : p);
  const roles = rolesFromConfig(config, registry, env, wrap);
  let provider: Provider;
  let model: string;
  if (opts.provider === undefined) {
    ({ provider, model } = buildProvider(config.provider, config.model, { env, registry }));
  } else {
    provider = typeof opts.provider === "function" ? opts.provider() : opts.provider;
    model = config.model || "fake-model";
  }
  provider = wrap(provider);
  const hooks = new Hooks();
  if (opts.hooks !== undefined) hooks.extend(opts.hooks);
  hooks.extend(loadCommandHooks(config.hooks, workdir, { envPassthrough: config.executePassEnv }));
  const sandbox: Sandbox =
    config.sandbox === "docker"
      ? new DockerSandbox(workdir, {
          image: config.sandboxImage,
          network: config.sandboxNetwork,
          envPassthrough: config.executePassEnv,
        })
      : new LocalSandbox({ envPassthrough: config.executePassEnv });
  try {
    const summarize = roles.get("summarize", provider, model);
    const pricing = Object.keys(config.pricing).length ? config.pricing : undefined;
    const agent = new Agent({
      provider,
      model,
      tools,
      system: () =>
        buildSystemPrompt(LUNA_SYSTEM_PROMPT, { root: workdir, skills: discover(dirs()) }),
      policy,
      workspace,
      sandbox,
      hooks,
      maxTokens: config.maxTokens ?? undefined,
      temperature: config.temperature ?? undefined,
      reasoning: config.reasoning ?? undefined,
      maxCost: config.maxCost ?? undefined,
      compactor: new Compactor({ provider: summarize.provider, model: summarize.model }),
      modelOverrides: pricing,
      priceCache: loadPricingCache(configDir),
      roles,
      ...(opts.approver ? { approver: opts.approver } : {}),
    });
    return { agent, close: () => agent.sandbox.close() };
  } catch (err) {
    // сбой после создания песочницы не должен оставить контейнер
    await sandbox.close();
    throw err;
  }
}
