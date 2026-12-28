import { assertTarget, canonicalPath, type SessionInfo } from "@luna/core";
import type { EventRule } from "@luna/protocol";
import { userOffline } from "../../config/config.ts";
import { resolvePluginPolicy } from "../../plugins/policy.ts";
import { isMain } from "../../profiles/capabilities.ts";
import type { ServerState } from "../app.ts";
import type { SessionRuntime } from "../runtime.ts";
import { projectReadPolicy } from "../sources.ts";
import { scanFiles } from "./files.ts";
import { EventProblem, type Observation, type ScanOptions } from "./types.ts";
import { scanWeb } from "./web.ts";
import { sourceUrl } from "./web-http.ts";

function online({ env }: ServerState, url: URL) {
  try {
    if (userOffline(env)) return false;
    const policy = resolvePluginPolicy({ env, offline: false });
    if (policy.mode !== "online") return false;
    assertTarget(policy, "result", url);
    return true;
  } catch {
    return false;
  }
}

/** При сохранении и пробе запрещаем неподходящий источник ещё до чтения и DNS. */
export function checkSource(state: ServerState, rule: EventRule, runtime: SessionRuntime) {
  const { source } = rule;
  if (source.type === "web" && (!online(state, sourceUrl(source.url)) || runtime.config().offline))
    throw new EventProblem(
      "Проверка сайтов недоступна без интернета или запрещена политикой Luna.",
    );
  if (
    source.type === "file" &&
    Object.hasOwn(state.log.info(runtime.id)?.meta ?? {}, "leadProfile")
  ) {
    const profile = runtime.resolvedProfile();
    if (!profile || !(isMain(profile) || profile.card.record.spec.capabilities.includes("read")))
      throw new EventProblem("У профиля нет доступа к чтению файлов проекта.");
  }
}

function guard(state: ServerState, info: SessionInfo) {
  if (
    state.runtimes.deleting.has(info.id) ||
    state.log.info(info.id)?.workdir !== info.workdir ||
    (state.trustCheck && !state.trustCheck(info.workdir))
  )
    throw new EventProblem("Проект недоступен.");
}

export async function observe(
  state: ServerState,
  info: SessionInfo,
  runtime: SessionRuntime,
  rule: EventRule,
  cursor: string | undefined,
  preview: boolean,
  signal: AbortSignal,
  now: number,
  taskId?: string,
  capture?: "file" | "table" | "web" | "rss",
): Promise<Observation> {
  signal.throwIfAborted();
  guard(state, info);
  checkSource(state, rule, runtime);
  const { source } = rule;
  const opts: ScanOptions = {
    preview,
    now,
    signal,
    needText: capture === "web" || capture === "rss" || rule.condition.type !== "always",
    semantic: rule.condition.type === "semantic",
  };
  let result: Observation;
  if (source.type === "file") {
    if (/^[\\/]{2}/.test(info.workdir) || canonicalPath(info.workdir) !== info.workdir)
      throw new EventProblem("Нужна локальная папка доверенного проекта.");
    const canRead = projectReadPolicy(state, info);
    result = await scanFiles(info.workdir, source, cursor, {
      ...opts,
      canRead,
      ...(capture === "file" || capture === "table" ? { capture } : {}),
    });
  } else if (source.type === "web") {
    result = await scanWeb(source, cursor, {
      ...opts,
      allowUrl: (url) => online(state, url),
      ...(capture === "web" || capture === "rss" ? { capture } : {}),
    });
  } else {
    const items = taskId && !preview ? state.log.planner().eventSignals(taskId).slice(0, 5) : [];
    result = {
      cursor: "",
      items: items.map((item) => ({ ...item, label: source.name })),
    };
  }
  signal.throwIfAborted();
  verifyObservation(state, info, runtime, rule, result);
  return result;
}

/** Права могли измениться во время чтения или ожидания места в очереди агента. */
export function verifyObservation(
  state: ServerState,
  info: SessionInfo,
  runtime: SessionRuntime,
  rule: EventRule,
  result: Observation,
) {
  guard(state, info);
  checkSource(state, rule, runtime);
  if (rule.source.type === "file" && result.items.length) {
    const current = projectReadPolicy(state, info);
    if (
      canonicalPath(info.workdir) !== info.workdir ||
      result.items.some((i) => !i.path || !current(i.path))
    )
      throw new EventProblem("Изменились права чтения файлов.");
  }
}
