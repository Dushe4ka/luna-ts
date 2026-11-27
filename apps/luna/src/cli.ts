#!/usr/bin/env bun
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  Agent,
  builtinTools,
  cost,
  EventLog,
  lookup,
  Policy,
  type Provider,
  Rules,
  rejectAll,
  userConfigDir,
  Workspace,
} from "@luna/core";
import { addUsage, assertNever, emptyUsage, type TurnEvent, type Usage } from "@luna/protocol";
import pkg from "../package.json" with { type: "json" };
import { type LunaConfig, loadConfig } from "./config/config.ts";
import { buildProvider, keyHint, mergeProviders } from "./config/providers.ts";
import { systemPrompt } from "./prompt.ts";

export const VERSION: string = pkg.version;

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  /** Для тестов: подменяет адаптер после проверки конфига и ключа; `apiKey` всегда `null`. */
  makeProvider?: (name: string, apiKey: string | null) => Provider;
}

const USAGE = `usage: luna run [--json] [--provider NAME] [--model ID] [--yes] "prompt"
       luna --version`;

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
}

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    deps.out(`luna ${VERSION}\n`);
    return 0;
  }
  if (argv[0] !== "run") {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv.slice(1));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.err(`${USAGE}\n${reason}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  let config: LunaConfig;
  try {
    config = loadConfig({
      cli: { provider: values.provider, model: values.model },
      env: deps.env,
      cwd: deps.cwd,
    });
    // --provider на другого провайдера без --model: модель из конфига принадлежит
    // прежнему провайдеру, берём модель по умолчанию нового.
    if (values.provider && !values.model) {
      const base = loadConfig({ env: deps.env, cwd: deps.cwd });
      if (base.provider !== config.provider) config = { ...config, model: null };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`error: ${message}\n`);
    return message.startsWith("Unknown provider") ? 2 : 1;
  }
  for (const warning of config.warnings) deps.err(`warning: ${warning}\n`);
  const registry = mergeProviders(config.customProviders);
  let provider: Provider;
  let model: string;
  try {
    // Ключ проверяется всегда, даже с подменой адаптера: нет ключа — нет и запроса.
    ({ provider, model } = buildProvider(config.provider, config.model, {
      env: deps.env,
      registry,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`error: ${message}\n${keyHint(config.provider)}\n`);
    return message.startsWith("Unknown provider") ? 2 : 1;
  }
  if (deps.makeProvider) provider = deps.makeProvider(config.provider, null);
  const configDir = userConfigDir(deps.env);
  const workspace = new Workspace(deps.cwd);
  const log = new EventLog(deps.env.LUNA_DB ?? join(configDir, "luna.db"));
  const agent = new Agent({
    provider,
    model,
    system: systemPrompt(workspace.root),
    tools: builtinTools(),
    workspace,
    log,
    policy: new Policy({ rules: new Rules(), yolo: Boolean(values.yes), workspace }),
    approver: rejectAll,
  });
  const sessionId = log.create(workspace.root, { title: prompt.slice(0, 80) });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  let failed = false;
  let cancelled = false;
  let total = emptyUsage();
  try {
    for await (const event of agent.run(sessionId, { text: prompt }, controller.signal)) {
      if (event.event === "error") failed = true;
      if (event.event === "cancelled") cancelled = true;
      if (event.event === "usage_delta") total = addUsage(total, event.usage);
      if (values.json) deps.out(`${JSON.stringify(event)}\n`);
      else render(event, deps);
    }
  } finally {
    process.off("SIGINT", onSigint);
    log.close();
  }
  if (!values.json) deps.err(usageLine(model, total, config));
  if (cancelled) return 130;
  return failed ? 1 : 0;
}

const compact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function usageLine(model: string, total: Usage, config: LunaConfig): string {
  const price = cost(total, lookup(model, config.pricing));
  const money = price === null ? "" : ` · $${price.toFixed(4)}`;
  return `· ${model} · ${compact(total.input)} in / ${compact(total.output)} out${money}\n`;
}

function render(event: TurnEvent, deps: CliDeps): void {
  switch (event.event) {
    case "text_delta":
      deps.out(event.text);
      return;
    case "tool_started":
      deps.err(`· ${event.name} ${event.args_preview}\n`);
      return;
    case "tool_finished":
      if (!event.ok) deps.err(`  ✗ ${event.detail}\n`);
      return;
    case "notice":
      deps.err(`${event.text}\n`);
      return;
    case "error":
      deps.err(`error: ${event.message}\n`);
      return;
    case "cancelled":
      deps.err("cancelled\n");
      return;
    case "turn_done":
      deps.out("\n");
      return;
    case "turn_started":
    case "thinking_delta":
    case "approval_needed":
    case "todos":
    case "usage_delta":
    case "compacted":
    case "background_done":
    case "reload_requested":
      return;
    default:
      assertNever(event, "event");
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    cwd: process.cwd(),
  });
  process.exit(code);
}
