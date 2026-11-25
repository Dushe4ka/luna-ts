#!/usr/bin/env bun
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  Agent,
  approveAll,
  builtinTools,
  EventLog,
  OpenAIChat,
  type Provider,
  readOnlyOnly,
  userConfigDir,
  Workspace,
} from "@luna/core";
import { assertNever, type TurnEvent } from "@luna/protocol";
import pkg from "../package.json" with { type: "json" };
import { loadApiKey } from "./credentials.ts";
import { isPresetName, PRESETS, type Preset, type PresetName } from "./presets.ts";
import { systemPrompt } from "./prompt.ts";

export const VERSION: string = pkg.version;

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  makeProvider?: (name: PresetName, apiKey: string | null) => Provider;
}

const USAGE = `usage: luna run [--json] [--provider NAME] [--model ID] [--yes] "prompt"
       luna --version`;

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      provider: { type: "string", default: "deepseek" },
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
  if (!prompt || !isPresetName(values.provider)) {
    deps.err(`${USAGE}\nproviders: ${Object.keys(PRESETS).join(", ")}\n`);
    return 2;
  }
  const preset: Preset = PRESETS[values.provider];
  const configDir = userConfigDir(deps.env);
  let apiKey: string | null;
  try {
    apiKey = loadApiKey(values.provider, deps.env, configDir);
  } catch (err) {
    deps.err(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  if (apiKey === null && preset.envVar !== null) {
    deps.err(
      `error: no API key for ${values.provider}: set ${preset.envVar} or add [${values.provider}] api_key to ${join(configDir, "credentials.toml")}\n`,
    );
    return 1;
  }
  const provider =
    deps.makeProvider?.(values.provider, apiKey) ??
    new OpenAIChat({
      apiKey,
      baseUrl: preset.baseUrl,
      name: values.provider,
      sendReasoning: preset.sendReasoning ?? false,
    });
  const workspace = new Workspace(deps.cwd);
  const log = new EventLog(deps.env.LUNA_DB ?? join(configDir, "luna.db"));
  const agent = new Agent({
    provider,
    model: values.model ?? preset.defaultModel,
    system: systemPrompt(workspace.root),
    tools: builtinTools(),
    workspace,
    log,
    authorize: values.yes ? approveAll : readOnlyOnly,
  });
  const sessionId = log.create(workspace.root, { title: prompt.slice(0, 80) });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  let failed = false;
  try {
    for await (const event of agent.run(sessionId, { text: prompt }, controller.signal)) {
      if (event.event === "error") failed = true;
      if (values.json) deps.out(`${JSON.stringify(event)}\n`);
      else render(event, deps);
    }
  } finally {
    process.off("SIGINT", onSigint);
    log.close();
  }
  return failed ? 1 : 0;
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
