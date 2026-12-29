/**
 * Сборка агента Luna на `luna-core` из разрешённого `LunaConfig`. Перенос
 * `PY/luna/core/agent.py` `build_agent`. Отличия от Python (решение
 * пользователя 2026-12-06): MCP-серверы и скилы, добавленные во время хода, подключаются сразу
 * ({@link LiveExtensions}), без `/reload`; профили субагентов живые ({@link SubagentCatalog},
 * R1 фазы 6b): правка `subagents.toml` видна инструменту `task` со следующего шага.
 */
import { join } from "node:path";
import {
  type AccessLevel,
  Agent,
  type Approver,
  type AssemblyLog,
  appendRule,
  askUser,
  BackgroundTasks,
  buildSystemPrompt,
  builtinTools,
  Compactor,
  DEFAULT_APPROVAL,
  DockerSandbox,
  defaultLspPool,
  detectLanguage,
  discover,
  expandEnv,
  fail,
  findServer,
  gated,
  Hooks,
  jsonTool,
  LocalSandbox,
  type LspPool,
  limited,
  loadBody,
  loadCommandHooks,
  loadPricingCache,
  lspTools,
  type MaterialSegment,
  type MaterialStore,
  MaterialStoreError,
  McpManager,
  type McpManagerOptions,
  type McpServerSpec,
  ok,
  Policy,
  type Provider,
  publishFileTool,
  pyRepr,
  RateGate,
  Rules,
  RulesFileError,
  realpathLoose,
  remember,
  type Sandbox,
  type SkillDir,
  type SlotGate,
  SubagentRunner,
  type SubagentRunnerOptions,
  saveSkillTool,
  skillTool,
  specRedactions,
  type Tool,
  ToolError,
  taskCancelTool,
  taskStatusTool,
  taskTool,
  userConfigDir,
  userStateDir,
  Workspace,
} from "@luna/core";
import { configAccess, type LunaConfig, loadConfig } from "./config/config.ts";
import { LunaConfigError } from "./config/credentials.ts";
import { buildProvider, mergeProviders } from "./config/providers.ts";
import { rolesFromConfig } from "./config/roles.ts";
import {
  AutoProfiles,
  backgroundFastTarget,
  makeOnRecorded,
  openJournal,
} from "./extensions/autoprofiles.ts";
import { CANVAS_PROMPT, canvasTool } from "./extensions/canvas.ts";
import { canonicalMcp, mcpRedactions, mcpRevision, mcpSnapshot } from "./extensions/mcp.ts";
import { knownMcp } from "./extensions/registry.ts";
import { SCHEDULE_PROMPT, type ScheduleTask, scheduleTool } from "./extensions/schedule.ts";
import {
  MANAGE_SCHEDULES_PROMPT,
  type ScheduleManagement,
  scheduleManagementTools,
} from "./extensions/schedule-management.ts";
import { type SkillChange, skillDirs, skillSnapshot } from "./extensions/skills.ts";
import { SubagentCatalog } from "./extensions/subagents.ts";
import { switches } from "./extensions/switches.ts";
import { makeExtensionTools } from "./extensions/tools.ts";
import { type AttachmentSource, acceptedReading, markedWindow } from "./materials/passages.ts";
import { searchDocumentsTool } from "./materials/search.ts";
import { bindingName, mainPlugins } from "./plugins/bindings.ts";
import { resolvePluginPolicy } from "./plugins/policy.ts";
import { PluginRuntime, selectRuntimeParts } from "./plugins/runtime.ts";
import { assignments } from "./profiles/assignments.ts";
import { allowsComponent, filterMcpTools, filterTools, isMain } from "./profiles/capabilities.ts";
import type { ResolvedProfile } from "./profiles/resolve.ts";
import { LUNA_SYSTEM_PROMPT, QUESTION_PROMPT, SOURCE_PROMPT } from "./prompts.ts";
import { VERSION } from "./version.ts";

type Env = Record<string, string | undefined>;

export { skillDirs };

/** Мутирующие инструменты расширений, которые идут через подтверждение (Python `EXTENSION_APPROVALS`). */
export const EXTENSION_APPROVALS: ReadonlySet<string> = new Set([
  "manage_mcp",
  "manage_skills",
  "remember",
  "save_skill",
]);

/**
 * Горячее подключение расширений во время хода: изменения видны модели со следующего
 * запроса того же хода (инструменты задачи `manage_mcp` / `manage_skills`).
 */
export interface LiveExtensions {
  /**
   * Подключить MCP-сервер (`spec` — как в `mcp.json`, `${VAR}` разворачивается здесь) и
   * добавить его инструменты агенту; уже подключённое имя переподключается. `skipped` —
   * инструменты сервера, чьё имя уже занято (их нет у агента). Сбой — `error` с причиной
   * (секреты отредактированы).
   */
  mcpAdded(
    name: string,
    spec: McpServerSpec,
  ): Promise<{ tools: string[]; skipped: string[] } | { error: string }>;
  /**
   * Отключить MCP-сервер и убрать его инструменты у агента. Бандл уже закрыт — `error`
   * (как и у `mcpAdded`).
   */
  mcpRemoved(name: string): Promise<{ error: string } | undefined>;
  /** Скилы изменились: системный промпт пересобирается перед следующим шагом. */
  skillsChanged(change?: SkillChange): void;
}

/** Агент и ресурсы, которые закрываются вместе с ним. */
export interface AgentBundle {
  pluginRevision?: string;
  /** Холодная загрузка схем до входа в очередь модели. */
  preparePlugins?(sessionId: string, signal: AbortSignal): Promise<void>;
  agent: Agent;
  /** MCP-менеджер бандла (нет серверов и ничего не подключали на ходу — нет). */
  readonly mcp?: McpManager | undefined;
  live: LiveExtensions;
  /** Живые профили субагентов (`@name`, `/agents`). */
  readonly subagents: SubagentCatalog;
  /** Раннер инструмента `task`. */
  readonly runner: SubagentRunner;
  assignments?: ReturnType<typeof assignments>;
  readonly maxParallel: number;
  /**
   * Закрыть MCP-серверы и песочницу (контейнер Docker); ошибка первого не мешает закрыть
   * второе и бросается после. Свои фоновые задачи (`background` не передан) сначала
   * отменяются.
   */
  close(): Promise<void>;
}

/** Владение MCP-менеджером бандла: при пересборке передаётся новому бандлу. */
interface McpSlot {
  /** Не передаём процесс одноимённому серверу из другой области. */
  sources: string;
  manager: McpManager | undefined;
  /** Бандл закрыт: горячее подключение больше не создаёт менеджер. */
  closed: boolean;
}
const MCP_SLOTS = new WeakMap<AgentBundle, McpSlot>();

export interface BuildAgentOptions {
  pluginRoot?: string | null;
  profile?: ResolvedProfile | undefined;
  /** В обычном чате до первого выбора профиля ведёт Основной. */
  defaultAuthor?: import("@luna/protocol").TurnAuthor;
  assignmentContext?: import("./profiles/assignments.ts").AssignmentHost["context"];
  onActivity?: SubagentRunnerOptions["onActivity"];
  /**
   * Подменённый адаптер (тесты — `FakeProvider`); модель тогда — `config.model` или
   * `"fake-model"`. Функция вызывается только после проверки правил и ролей.
   */
  provider?: Provider | (() => Provider);
  onWarn?: (text: string) => void;
  planFlag?: () => boolean;
  /** Дополнительная строка системного промпта (папка материалов «Личного»); `null` — нет. */
  extraSystem?: () => string | null;
  canvas?: boolean;
  scheduleTask?: ScheduleTask;
  scheduleManagement?: ScheduleManagement;
  materials?: { store: MaterialStore; personalRoot: () => string | null };
  /**
   * Уровень доступа на каждом вызове (сервер — уровень сессии, `/access`); нет — уровень из
   * `config`.
   */
  accessLevel?: () => AccessLevel;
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
  /**
   * Общий для процесса предел одновременных запросов к модели. Слот берётся поверх rate gate
   * (сначала слот, внутри темп); `onWait(true)` — запрос ждёт слот (статус `queued`).
   * Субагенты идут через тех же провайдеров, поэтому делят этот предел с родителем.
   */
  slots?: { gate: SlotGate; onWait: (waiting: boolean) => void; projectRoot?: string | undefined };
  /**
   * Бандл, который заменяется (пересборка: `/reload`, авто-reload). Если набор MCP-серверов
   * и их описания не изменились, новый бандл забирает его работающий MCP-менеджер (старый
   * бандл его больше не закрывает) вместо перезапуска серверов.
   */
  previous?: AgentBundle | null | undefined;
  /** Создание MCP-менеджера (тесты, `--no-server`: закрыть его по сигналу во время сборки); по умолчанию — `new McpManager`. */
  mcpManager?: (servers: Record<string, McpServerSpec>, options: McpManagerOptions) => McpManager;
  /**
   * Фоновые задачи хоста (сервер — `runtime.background`, общие для пересборок сессии); нет —
   * свои `new BackgroundTasks(config.maxParallel)`, их отменяет `close()` бандла.
   */
  background?: BackgroundTasks;
  /**
   * Журнал сборок субагентов; нет — общий журнал процесса (`openJournal(env)`, открывается
   * при первом запуске субагента), `null` — запуски не пишутся и автопрофили не трогаются.
   */
  journal?: AssemblyLog | null;
  /**
   * Только для тестов: инструменты, которые добавляются в конец набора агента (после MCP).
   * Приложение их не задаёт.
   */
  extraTools?: Tool[];
  /** Пул языковых серверов (тесты); по умолчанию — общий пул процесса `defaultLspPool()`. */
  lspPool?: LspPool;
  /** Поиск языкового сервера (тесты); по умолчанию `findServer` (только `PATH`, R5). */
  lspFind?: (language: string, env: Env) => string[] | null;
}

/**
 * Менеджер `previous`, если его можно переиспользовать: не закрыт, все серверы подключены
 * (упавший перезапускается пересборкой) и описания серверов те же, что в `servers`.
 */
function reusableManager(
  previous: AgentBundle | null | undefined,
  servers: Record<string, McpServerSpec>,
): McpManager | undefined {
  const manager = previous ? MCP_SLOTS.get(previous)?.manager : undefined;
  if (manager === undefined || manager.isClosed) return undefined;
  if (Object.values(manager.status()).some((status) => status !== "connected")) return undefined;
  return canonicalMcp(manager.specs()) === canonicalMcp(servers) ? manager : undefined;
}

/** Обёртка инструмента: после успешного вызова — `after()` (память, скил → промпт). */
function onSuccess(tool: Tool, after: (args: Record<string, unknown>) => void): Tool {
  return {
    name: tool.name,
    description: tool.description,
    mutating: tool.mutating,
    spec: tool.spec,
    describe: (args) => tool.describe(args),
    async invoke(ctx, args) {
      const out = await tool.invoke(ctx, args);
      if (!out.isError) after(args);
      return out;
    },
  };
}

/**
 * Python `_merge_tools`: добавить `extra`, пропуская (с предупреждением) занятые имена;
 * имена пропущенных — в `skipped`.
 */
function mergeTools(
  taken: Iterable<string>,
  extra: readonly Tool[],
  onWarn: (text: string) => void,
  skipped: string[] = [],
): Tool[] {
  const names = new Set(taken);
  const out: Tool[] = [];
  for (const tool of extra) {
    if (names.has(tool.name)) {
      onWarn(`MCP tool ${pyRepr(tool.name)} skipped: a tool with that name already exists`);
      skipped.push(tool.name);
      continue;
    }
    names.add(tool.name);
    out.push(tool);
  }
  return out;
}

/** Папки, о чьём `[agent] extra` уже предупредили в этом процессе. */
const WARNED_EXTRA = new Set<string>();

/** Дополнительная строка промпта с переводом строки перед ней или пусто. */
function extraLine(extra: (() => string | null) | undefined): string {
  const line = extra?.() ?? null;
  return line ? `\n${line}\n` : "";
}

export const ATTACHMENT_TEXT_LIMIT = 8000;

/** Окно индекса в Unicode code points. Сегменты разделены переводом строки. */
export function attachmentWindow(
  segments: readonly MaterialSegment[],
  offset: number,
  limit: number,
  source?: AttachmentSource,
) {
  if (source && limit > 5) return markedWindow(segments, offset, limit, source);
  const output = () => (source ? parts.join("").replace(/\[(?=S\d+\])/g, "［") : parts.join(""));
  const parts: string[] = [];
  const locators = new Set<string>();
  let position = 0;
  for (const [index, segment] of segments.entries()) {
    const text = index + 1 === segments.length ? segment.text : `${segment.text}\n`;
    for (const char of text) {
      if (position === offset + limit) {
        return { text: output(), nextOffset: position, locators: [...locators] };
      }
      if (position >= offset) {
        parts.push(char);
        locators.add(segment.locator);
      }
      position++;
    }
  }
  return { text: output(), nextOffset: null, locators: [...locators] };
}

export function readAttachmentTool(store: MaterialStore, canRead?: (id: string) => boolean): Tool {
  return jsonTool({
    name: "read_attachment",
    description: "Read an accepted attachment by ID. Continue with offset=nextOffset.",
    properties: {
      id: { type: "string" },
      offset: { type: "integer", minimum: 0, default: 0 },
      limit: { type: "integer", minimum: 1, default: ATTACHMENT_TEXT_LIMIT },
    },
    required: ["id"],
    mutating: false,
    describe: (args) => `Read attachment ${args.id}`,
    async run(
      { id, offset = 0, limit = ATTACHMENT_TEXT_LIMIT },
      { sessionId, turnId, sources, session },
    ) {
      if (
        typeof id !== "string" ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        typeof limit !== "number" ||
        !Number.isSafeInteger(limit) ||
        limit < 1
      )
        return fail("invalid attachment ID, offset or limit");
      if ((canRead && !canRead(id)) || !store.isAcceptedInput(sessionId, id))
        return fail("attachment not found");
      const material = store.get(sessionId, id);
      if (!material) return fail("attachment not found");
      if (material.mediaType.startsWith("image/")) {
        return fail("image attachments are provided as image blocks");
      }
      try {
        const segments = await store.readIndex(sessionId, id);
        const manualTable =
          segments[0]?.locator === "text" &&
          (material.mediaType === "text/csv" || material.mediaType === "text/tab-separated-values");
        return ok(
          JSON.stringify(
            attachmentWindow(
              segments,
              offset,
              Math.min(limit, ATTACHMENT_TEXT_LIMIT),
              sources && turnId
                ? {
                    sessionId,
                    turnId,
                    sources,
                    id,
                    displayName: material.displayName,
                    revision: store.materialDigest(sessionId, id),
                    reading: manualTable ? acceptedReading(session, id) : undefined,
                  }
                : undefined,
            ),
          ),
          "прочитано вложение",
        );
      } catch {
        return fail("could not read the attachment");
      }
    },
  });
}

/** Чтение холста доступно и в режиме плана. Явные правила проверяются для всех действий. */
class LunaPolicy extends Policy {
  override check(tool: Tool, args: Record<string, unknown>) {
    if (tool === canvasTool && (args.action === "list" || args.action === "read")) {
      return super.check({ ...tool, mutating: false, requiresApproval: false }, args);
    }
    return super.check(tool, args);
  }
}

/**
 * Собрать агента Luna. Проектные файлы (`[[hooks]]`, `[sandbox]`, `.luna/permissions.toml`,
 * `.luna/mcp.json`) могут запускать код, поэтому агента собирают только для доверенной папки.
 */
export async function buildAgent(
  config: LunaConfig,
  opts: BuildAgentOptions,
): Promise<AgentBundle> {
  const env = opts.env ?? process.env;
  const onWarn = opts.onWarn ?? ((text: string) => console.warn(text));
  const level = opts.accessLevel ?? (() => configAccess(config));
  // в `full` файловые инструменты принимают пути вне проекта
  const workspace = new Workspace(config.workdir, { allowOutside: () => level() === "full" });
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
  const loadRules = () => Rules.load([join(configDir, "config.toml"), projectRules]);
  let rules: Rules;
  try {
    rules = loadRules();
  } catch (err) {
    // fail closed: без deny-правил не работаем
    if (err instanceof RulesFileError) throw new LunaConfigError(err.message);
    throw err;
  }
  const policy = new LunaPolicy({
    rules,
    approvalTools: new Set([...DEFAULT_APPROVAL, ...EXTENSION_APPROVALS]),
    yolo: config.yolo,
    access: level,
    planMode: opts.planFlag ?? false,
    workspace,
    persistRule: (rule, wholeTools) => {
      appendRule(projectRules, rule, "allow", undefined, wholeTools);
    },
  });
  // «Основной» сохраняет штатные инструменты, но его проверенные источники
  // ограничены так же, как у специалистов. Без привязки поведение не меняется.
  const selection = opts.profile;
  const reviewed = selection?.sources;
  const restricted = selection && !isMain(selection) ? selection : undefined;
  const spec = restricted?.card.record.spec;
  if (selection && (selection.card.blocked.length || selection.card.missing.length))
    throw new LunaConfigError("Проверьте недоступные компоненты профиля.");
  const sourceDir = reviewed?.root ?? workdir;
  const withProject = reviewed?.root !== null;
  const enabled =
    selection && !selection.card.available.length ? () => false : switches(sourceDir, env);
  const effective = selection
    ? selection.plugins
    : mainPlugins({ env, root: opts.pluginRoot === undefined ? workdir : opts.pluginRoot, config });
  const parts = effective?.revision
    ? selectRuntimeParts(effective, new AbortController().signal)
    : undefined;
  const conflicts = effective?.skillConflicts;
  if (conflicts) for (const message of conflicts.values()) onWarn(message);
  const { dirs, refresh, promptSkills, pluginSkills } = skillSnapshot(
    sourceDir,
    env,
    (ref) => !conflicts?.has(bindingName(ref.name)) && enabled(ref),
    selection,
    parts,
  );
  let plugins: PluginRuntime | undefined;
  // агент появляется ниже; инструменты и горячее подключение обращаются к нему при вызове
  let built: Agent | undefined;
  let live: LiveExtensions | undefined;
  const invalidate = () => built?.invalidateSystem();
  // инструменты расширений создаются до агента, горячее подключение — после
  const lateLive: LiveExtensions = {
    mcpAdded: (name, spec) => (live as LiveExtensions).mcpAdded(name, spec),
    mcpRemoved: (name) => (live as LiveExtensions).mcpRemoved(name),
    skillsChanged: (change) => live?.skillsChanged(change),
  };
  // новая заметка памяти или скил — в системном промпте со следующего шага
  const parentRemember = onSuccess(remember, invalidate);
  const regularSkill = skillTool(dirs);
  const skill: Tool =
    pluginSkills.length || conflicts?.size
      ? {
          ...regularSkill,
          async invoke(ctx, args) {
            const name = args.name;
            const conflict = typeof name === "string" && conflicts?.get(bindingName(name));
            if (conflict) return fail(conflict);
            if (plugins && typeof name === "string" && pluginSkills.some((s) => s.name === name))
              return plugins.skill(ctx, name);
            return regularSkill.invoke(ctx, args);
          },
        }
      : regularSkill;
  const tools: Tool[] = [
    ...builtinTools(),
    askUser,
    parentRemember,
    skill,
    onSuccess(
      saveSkillTool((project) => {
        // Сохранение не должно писать в исходный проект из изолированной копии.
        const { dir, root } = skillDirs(workdir, env)[project ? 1 : 0] as SkillDir;
        return { dir, root };
      }),
      (args) =>
        lateLive.skillsChanged({
          scope: args.project === false ? "user" : "project",
          name: String(args.name),
        }),
    ),
    ...makeExtensionTools(lateLive, {
      env,
      offline: config.offline,
      skills: () => discover(dirs()),
    }),
  ];
  const canvas = opts.canvas && (!spec || spec.capabilities.includes("canvas"));
  if (canvas) tools.push(canvasTool);
  const schedule = !restricted && opts.scheduleTask ? scheduleTool(opts.scheduleTask) : null;
  if (schedule) tools.push(schedule);
  const management =
    schedule && opts.scheduleManagement
      ? scheduleManagementTools(opts.scheduleManagement, policy)
      : null;
  if (management) tools.push(...management.tools);
  if (opts.materials) {
    const { store, personalRoot } = opts.materials;
    tools.push(
      readAttachmentTool(store),
      searchDocumentsTool({
        store,
        personalRoot,
        workspace,
        policy,
        loadRules,
        personal: !withProject || opts.pluginRoot === null,
      }),
      publishFileTool(async (sessionId, metadata, body, signal) => {
        try {
          return await store.publishResult(sessionId, metadata, body, signal);
        } catch (err) {
          if (err instanceof MaterialStoreError) throw new ToolError(err.code);
          throw err;
        }
      }, personalRoot),
    );
  }
  const { gate } = opts;
  /** Подменённый адаптер (тесты) — основа и для анализа автопрофилей. */
  let baseProvider: Provider | undefined;
  const { slots } = opts;
  // Рабочие копии делят предел исходного проекта, даже если .luna.toml не попал в копию.
  const project = slots?.projectRoot ? realpathLoose(slots.projectRoot) : workdir;
  const projectConfig = project === workdir ? config : loadConfig({ env, cwd: project });
  const scope = { project, limit: projectConfig.projectMaxConcurrent ?? Infinity };
  const wrap = (p: Provider): Provider => {
    const paced = gate ? gated(p, gate) : p;
    return slots ? limited(paced, slots.gate, { onWait: slots.onWait, scope }) : paced;
  };
  const pluginPolicy = resolvePluginPolicy({ env, offline: config.offline });
  const roles = rolesFromConfig(config, registry, env, wrap, pluginPolicy);
  // первая загрузка битого subagents.toml — ошибка конфига (fail closed, как Python)
  const delegates = reviewed ? Object.keys(reviewed.delegates) : spec?.delegates;
  const subagents = new SubagentCatalog({
    workdir: sourceDir,
    project: withProject,
    env,
    onWarn,
    ...(reviewed ? { approved: reviewed.delegates } : {}),
    ...(delegates
      ? {
          delegates,
          onEmpty: () => built?.removeTools(["task"]),
        }
      : {}),
  });
  // журнал процесса берётся на каждую запись: `closeJournals()` не оставляет закрытый
  const journal = (): AssemblyLog | null =>
    opts.journal === undefined ? openJournal(env) : opts.journal;
  const runner = new SubagentRunner({
    ...(spec ? { allowDelegate: (name: string) => spec.delegates.includes(name) } : {}),
    specs: () => subagents.current(),
    parentRemember,
    maxParallel: config.maxParallel,
    ...(opts.onActivity ? { onActivity: opts.onActivity } : {}),
    dynamic: {
      enabled: config.subagentsDynamic,
      allowWrite: config.subagentsAllowWrite,
      models: config.subagentsModels,
      maxSteps: config.subagentsMaxSteps,
    },
    skillLoader: (name) => loadBody(name, dirs()),
    skillNames: () => discover(dirs()).map((skill) => skill.name),
    // У ограниченного ведущего запись не должна запускать автонастройку или фоновую модель.
    journal: restricted ? null : journal,
    // автоотключение плохих профилей и фоновый анализ раз в `EVERY` запусков (не чаще раза в
    // час, один на процесс). Отличие от Python: роль `fast` анализа — только из
    // пользовательского конфига (как недельный анализ сервера): журнал сборок всех проектов не
    // уходит провайдеру, выбранному `.luna.toml` проекта. У анализа только общие пределы.
    onRecorded: (record, session) => {
      const log = journal();
      if (log === null) return;
      makeOnRecorded(new AutoProfiles(log, { env }), {
        fast: () =>
          backgroundFastTarget(
            loadConfig({ env, cwd: userConfigDir(env) }),
            env,
            gate ?? new RateGate(null),
            { base: baseProvider, slots: slots?.gate },
          ),
        allowWrite: config.subagentsAllowWrite,
      })(record, session);
    },
    stateDir: userStateDir(env),
  });
  // субагенты — после инструментов расширений и до MCP (как Python)
  let assignment: ReturnType<typeof assignments> | null = null;
  if (!delegates || subagents.names().size) {
    tools.push(
      taskTool(runner, { addressed: () => assignment?.addressed() ?? false }),
      taskStatusTool(),
      taskCancelTool(),
    );
  }
  // LSP-навигация — после встроенных и до MCP (как Python). Нет языка или сервера —
  // инструментов нет и предупреждений нет (паритет). Пул общий на процесс: `close()`
  // бандла его не закрывает, серверы живут до простоя или выхода процесса.
  const language = !restricted && (config.language || detectLanguage(workdir));
  if (language) {
    const argv = (opts.lspFind ?? findServer)(language, env);
    if (argv !== null) {
      tools.push(
        ...lspTools({ workspace, language, argv, pool: opts.lspPool ?? defaultLspPool(), env }),
      );
    }
  }
  let provider: Provider;
  let model: string;
  if (opts.provider === undefined) {
    ({ provider, model } = buildProvider(config.provider, config.model, {
      env,
      registry,
      policy: pluginPolicy,
    }));
  } else {
    provider = typeof opts.provider === "function" ? opts.provider() : opts.provider;
    model = config.model || "fake-model";
    baseProvider = provider;
  }
  provider = wrap(provider);
  const { servers, projectNames, pluginServers } = mcpSnapshot(
    sourceDir,
    env,
    enabled,
    withProject,
    selection,
    parts,
  );
  if (
    reviewed &&
    (Object.keys(servers).length !== reviewed.mcp.size ||
      Object.entries(servers).some(
        ([name, server]) => reviewed.mcp.get(name) !== mcpRevision(server),
      ))
  )
    throw new LunaConfigError("Настройки MCP изменились. Проверьте профиль.");
  const sources = canonicalMcp([
    workdir,
    reviewed?.root,
    selection?.card.record.ref,
    selection?.card.available.filter((ref) => ref.kind === "mcp"),
    pluginPolicy,
  ]);
  const hostTools = restricted ? filterTools(tools, restricted) : tools;
  const documentSearch =
    opts.materials && hostTools.some((tool) => tool.name === "search_documents");
  const initialSkills = selection && hostTools.includes(skill) ? discover(dirs()) : [];
  if (selection && reviewed) {
    const expected = selection.card.available.filter((ref) => ref.kind === "skill");
    if (
      initialSkills.length !== expected.length ||
      expected.some(
        (ref) => !initialSkills.some((s) => s.scope === ref.scope && s.name === ref.name),
      )
    )
      throw new LunaConfigError("Набор навыков изменился. Проверьте профиль.");
  }
  if (selection && hostTools.includes(skill) && !initialSkills.length && !pluginSkills.length) {
    hostTools.splice(hostTools.indexOf(skill), 1);
  }
  // Зарезервированные имена не должны появиться через одноимённый метод MCP.
  const reserved = new Set([
    ...tools.map((tool) => tool.name),
    "delegate",
    "apply_assignment",
    "task_status",
    "task_cancel",
    "read_attachment",
    "search_documents",
    "publish_file",
  ]);
  const mcpMethods = (methods: readonly Tool[]) =>
    restricted
      ? filterMcpTools(methods, restricted).filter((tool) => !reserved.has(tool.name))
      : methods.filter((tool) => tool.name !== "delegate" && tool.name !== "apply_assignment");
  const mcpOptions: McpManagerOptions = {
    policy: pluginPolicy,
    onWarn,
    redactions:
      selection && !Object.keys(servers).length
        ? new Map()
        : mcpRedactions(sourceDir, env, withProject),
    cwd: workdir,
    env,
    clientVersion: VERSION,
  };
  if (effective && parts)
    plugins = new PluginRuntime(
      effective,
      { ...parts, servers: pluginServers },
      mcpOptions,
      opts.mcpManager,
    );
  const makeManager = (specs: Record<string, McpServerSpec>) =>
    opts.mcpManager ? opts.mcpManager(specs, mcpOptions) : new McpManager(specs, mcpOptions);
  const reused =
    opts.previous && MCP_SLOTS.get(opts.previous)?.sources === sources
      ? reusableManager(opts.previous, servers)
      : undefined;
  const slot: McpSlot = { manager: undefined, closed: false, sources };
  // Штатный manage_mcp list перечитывает рабочую папку. При привязке
  // показываем только серверы, переданные менеджеру этого профиля.
  if (selection && !restricted) {
    const index = hostTools.findIndex((tool) => tool.name === "manage_mcp");
    const manage = hostTools[index];
    if (manage)
      hostTools[index] = {
        ...manage,
        async invoke(ctx, args) {
          if (args.action !== "list") return manage.invoke(ctx, args);
          const names = Object.keys(slot.manager?.specs() ?? {}).join(", ") || "(none configured)";
          try {
            return ok(`configured: ${names}\nknown: ${knownMcp(env).join(", ")}`);
          } catch {
            return fail("Не удалось прочитать реестр MCP.");
          }
        },
      };
  }
  /** MCP-инструменты, добавленные агенту (не пропущенные из-за занятого имени). */
  const mcpTools = new Set<Tool>();
  const hooks = new Hooks();
  const ownBackground = opts.background === undefined;
  const background = opts.background ?? new BackgroundTasks(config.maxParallel);
  let sandbox: Sandbox | undefined;
  // Учитываем и строящиеся бандлы: запуск MCP может закончиться уже после чужого /reload.
  const registration = slots?.gate.trackProject(scope);
  try {
    if (reused !== undefined) {
      slot.manager = reused;
    } else if (Object.keys(servers).length > 0) {
      slot.manager = makeManager(servers);
      await slot.manager.start();
    }
    for (const tool of mergeTools(
      hostTools.map((t) => t.name),
      mcpMethods(slot.manager?.tools ?? []),
      onWarn,
    )) {
      hostTools.push(tool);
      mcpTools.add(tool);
    }
    assignment =
      opts.assignmentContext && (!spec || spec.assignments?.length)
        ? assignments({
            runner,
            lead: selection?.card,
            context: opts.assignmentContext,
            pluginSkill: async (id, name, signal) => {
              if (!plugins) throw new LunaConfigError("Навык недоступен.");
              return plugins.skillBody(name, signal, id);
            },
            skillAvailable: (name, scope) =>
              discover(dirs()).some((skill) => skill.name === name && skill.scope === scope),
            methods: (name, revision) => {
              const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
              if (!server || mcpRevision(server) !== revision) return [];
              return (
                slot.manager
                  ?.toolsOf(name)
                  .filter(
                    (tool) => mcpTools.has(tool) && !tool.mutating && !tool.requiresApproval,
                  ) ?? []
              );
            },
          })
        : null;
    if (assignment) {
      hostTools.push(assignment.tool);
      if (config.subagentsAllowWrite && (!spec || spec.capabilities.includes("write")))
        hostTools.push(assignment.apply);
    }
    if (!restricted) hostTools.push(...(opts.extraTools ?? []));
    if (opts.hooks !== undefined) hooks.extend(opts.hooks);
    hooks.extend(
      loadCommandHooks(config.hooks, workdir, { envPassthrough: config.executePassEnv }),
    );
    sandbox =
      config.sandbox === "docker"
        ? new DockerSandbox(workdir, {
            image: config.sandboxImage,
            network: config.sandboxNetwork,
            envPassthrough: config.executePassEnv,
          })
        : new LocalSandbox({ envPassthrough: config.executePassEnv });
    const summarize = roles.get("summarize", provider, model);
    const pricing = Object.keys(config.pricing).length ? config.pricing : undefined;
    const prompt =
      LUNA_SYSTEM_PROMPT +
      (documentSearch ? SOURCE_PROMPT : "") +
      (canvas ? CANVAS_PROMPT : "") +
      (schedule ? SCHEDULE_PROMPT : "") +
      (management ? MANAGE_SCHEDULES_PROMPT : "") +
      (spec?.instructions ? `\n\n${spec.instructions}\n` : "");
    // Собираем схемы только при первом ходе, в том числе при возобновлении сессии.
    class SessionAgent extends Agent {
      private registered = false;
      override async *run(...args: Parameters<Agent["run"]>) {
        if (plugins) {
          const methods = await plugins.prepare(
            this,
            args[0].id,
            args[2] ?? new AbortController().signal,
          );
          if (!this.registered) {
            const allowed = methods.filter(
              (tool) =>
                !reserved.has(tool.name) &&
                (!spec || spec.capabilities.includes(tool.mutating ? "write" : "read")),
            );
            this.addTools(mergeTools(this.toolNames, allowed, onWarn));
            this.registered = true;
          }
        }
        management?.reset();
        yield* super.run(...args);
      }
    }
    const leader = selection?.card.record;
    const agent = new SessionAgent({
      sourceLinks: !!opts.materials,
      ...(leader
        ? {
            author: {
              ref: leader.ref,
              name: leader.spec.name,
              ...(leader.spec.avatar !== undefined ? { avatar: leader.spec.avatar } : {}),
            },
          }
        : opts.defaultAuthor
          ? { author: opts.defaultAuthor }
          : {}),
      provider,
      model,
      tools: hostTools,
      questionPrompt: QUESTION_PROMPT,
      system: () =>
        buildSystemPrompt(`${prompt}${extraLine(opts.extraSystem)}`, {
          root: workdir,
          skills: promptSkills(),
        }),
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
      providerVision: (selected) =>
        registry[selected === provider ? config.provider : selected.name]?.vision === true,
      priceCache: loadPricingCache(configDir),
      roles,
      background,
      ...(opts.approver ? { approver: opts.approver } : {}),
    });
    built = agent;
    const hot = liveExtensions({
      agent,
      slot,
      mcpTools,
      makeManager,
      projectNames,
      mcpMethods,
      // LiveExtensions добавляет только личные MCP. Не принимаем новое описание под старым именем.
      canConnect: (name, server) => {
        if (pluginServers.some((b) => b.part.name === name)) return false;
        if (!selection) return true;
        const ref = { kind: "mcp", scope: "user", name } as const;
        if (!allowsComponent(ref, selection) || !Object.hasOwn(servers, name)) return false;
        try {
          const active = switches(sourceDir, env);
          if (!active(ref)) return false;
          const current = mcpSnapshot(sourceDir, env, active, withProject, selection);
          const approved = canonicalMcp(servers[name]);
          return (
            !current.projectNames.has(name) &&
            Object.hasOwn(current.servers, name) &&
            approved === canonicalMcp(current.servers[name]) &&
            approved === canonicalMcp(expandEnv(server, env))
          );
        } catch {
          return false;
        }
      },
      refresh: (change) => {
        refresh(change);
        if (!selection) return;
        const available = promptSkills().length > 0;
        if (!available) agent.removeTools([skill.name]);
        else if (!agent.tool(skill.name)) agent.addTools([skill]);
      },
      enabled,
      onWarn,
      env,
    });
    live = hot;
    registration?.commit();
    const bundle: AgentBundle = {
      pluginRevision: effective?.revision ?? "",
      ...(pluginServers.length
        ? {
            async preparePlugins(sessionId: string, signal: AbortSignal) {
              await plugins?.prepare(agent, sessionId, signal);
            },
          }
        : {}),
      agent,
      get mcp() {
        return slot.manager;
      },
      live: hot,
      ...(assignment ? { assignments: assignment } : {}),
      subagents,
      runner,
      maxParallel: config.maxParallel,
      close: async () => {
        registration?.release();
        // свои фоновые задачи (`luna run --no-server`) — до песочницы и MCP, которыми они
        // пользуются: `shutdown` только отменяет, а `settled` ждёт, пока раннер доведёт уборку
        // (коммит worktree, patch-файл) и брошенные после отмены хода `task` (`linger`)
        if (ownBackground) {
          await background.shutdown();
          await background.settled(agent);
        }
        if (selection) agent.removeTools(Array.from(mcpTools, (tool) => tool.name));
        await plugins?.close();
        await closeBundle(slot, agent.sandbox);
      },
    };
    MCP_SLOTS.set(bundle, slot);
    if (reused !== undefined && opts.previous) {
      // передача владения: старый бандл больше не закрывает этот менеджер
      const old = MCP_SLOTS.get(opts.previous);
      if (old !== undefined) old.manager = undefined;
    }
    return bundle;
  } catch (err) {
    registration?.release();
    // сбой после старта MCP или создания песочницы не должен оставить процессы и контейнер;
    // чужой (переиспользуемый) менеджер остаётся старому бандлу
    if (slot.manager !== undefined && slot.manager !== reused) {
      await slot.manager.close().catch(() => {});
    }
    await plugins?.close();
    await sandbox?.close().catch(() => {});
    throw err;
  }
}

/** MCP, затем песочница; первая ошибка бросается после попытки закрыть оба. */
async function closeBundle(slot: McpSlot, sandbox: Sandbox): Promise<void> {
  const manager = slot.manager;
  slot.manager = undefined;
  slot.closed = true;
  const errors: unknown[] = [];
  if (manager !== undefined) await manager.close().catch((err: unknown) => errors.push(err));
  await sandbox.close().catch((err: unknown) => errors.push(err));
  if (errors.length > 0) throw errors[0];
}

interface LiveDeps {
  mcpMethods: (tools: readonly Tool[]) => readonly Tool[];
  canConnect: (name: string, server: McpServerSpec) => boolean;
  projectNames: ReadonlySet<string>;
  refresh: LiveExtensions["skillsChanged"];
  enabled: ReturnType<typeof switches>;
  agent: Agent;
  slot: McpSlot;
  mcpTools: Set<Tool>;
  makeManager: (servers: Record<string, McpServerSpec>) => McpManager;
  onWarn: (text: string) => void;
  env: Env;
}

const CLOSED = "the agent is closed";

/** {@link LiveExtensions} поверх агента и MCP-слота бандла (менеджер создаётся лениво). */
function liveExtensions(deps: LiveDeps): LiveExtensions {
  const { agent, slot, mcpTools, onWarn, env } = deps;
  /** Убрать у агента инструменты сервера `name`, добавленные им самим. */
  const detach = async (manager: McpManager, name: string) => {
    const owned = manager.toolsOf(name).filter((tool) => mcpTools.has(tool));
    for (const tool of owned) mcpTools.delete(tool);
    agent.removeTools(owned.map((tool) => tool.name));
    await manager.disconnect(name);
  };
  return {
    async mcpAdded(name, spec) {
      if (deps.projectNames.has(name)) return { error: "MCP shadowed by project" };
      if (!deps.enabled({ kind: "mcp", scope: "user", name })) return { error: "MCP disabled" };
      if (slot.closed) return { error: CLOSED };
      if (!deps.canConnect(name, spec)) {
        if (slot.manager && Object.hasOwn(slot.manager.specs(), name))
          await detach(slot.manager, name);
        return { error: "MCP is not allowed by the current profile" };
      }
      if (slot.manager === undefined) slot.manager = deps.makeManager({});
      const manager = slot.manager;
      if (Object.hasOwn(manager.specs(), name)) await detach(manager, name);
      manager.addRedactions(specRedactions(spec, env));
      const tools = await manager.connect(name, expandEnv(spec, env) as McpServerSpec);
      const status = manager.status()[name];
      if (status === undefined) return { error: "the MCP manager is closed" };
      if (status !== "connected") return { error: status.replace(/^failed: /, "") };
      const skipped: string[] = [];
      const usable = mergeTools(agent.toolNames, deps.mcpMethods(tools), onWarn, skipped);
      try {
        agent.addTools(usable);
      } catch (err) {
        await manager.disconnect(name);
        return { error: err instanceof Error ? err.message : String(err) };
      }
      for (const tool of usable) mcpTools.add(tool);
      return { tools: usable.map((tool) => tool.name), skipped };
    },
    async mcpRemoved(name) {
      if (slot.closed) return { error: CLOSED };
      if (deps.projectNames.has(name)) return;
      if (slot.manager !== undefined) await detach(slot.manager, name);
    },
    skillsChanged(change) {
      deps.refresh(change);
      agent.invalidateSystem();
    },
  };
}

/** A workflow never inherits a chat bundle, its hooks, shell, roles or active extensions. */
export function buildWorkflowAgent(
  opts: Pick<
    ConstructorParameters<typeof Agent>[0],
    "workspace" | "provider" | "model" | "maxTokens" | "maxSteps" | "system" | "tools" | "policy"
  >,
) {
  return new Agent({
    ...opts,
    sandbox: {
      async run() {
        throw new Error("workflow_shell_disabled");
      },
      async close() {},
    },
  });
}
