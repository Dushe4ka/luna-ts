import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  assertTarget,
  type ConnectionIdentity,
  canonicalPath,
  forgetIdentity,
  loginGeneration,
  type McpAccess,
  McpManager,
  type PluginPolicy,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import type { PluginCard, PluginPart, ProbeRequest, ProbeResult } from "@luna/protocol";
import { cancelReview } from "../plugins/import.ts";
import { check, installed, mutate, type PluginContext, target } from "../plugins/store.ts";
import { mcpRevision, toolFingerprint } from "./mcp.ts";
import {
  checkTokenPolicy,
  tokenAccess,
  tokenEndpoint,
  tokenGeneration,
  tokenId,
  tokenKey,
  usesToken,
} from "./mcp-token.ts";
import { type ProbeDraft, temporaryLogin } from "./oauth-draft.ts";

const checks = new Map<
  string,
  {
    draft: ProbeDraft;
    timer: ReturnType<typeof setTimeout>;
    credential?: () => string;
    connectionId: string;
    identity: string;
    fingerprint: string;
    tools: string[];
    expires: number;
  }
>();
function identity(ctx: PluginContext, req: ProbeRequest): ConnectionIdentity {
  const url = new URL(req.url);
  check(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^[\w.-]{1,80}$/.test(req.name) &&
      !["__proto__", "constructor", "prototype"].includes(req.name),
  );
  check(req.scope === "user" || ctx.root, 403);
  return {
    id: req.name,
    scope: req.scope === "user" ? "user" : `project:${canonicalPath(ctx.root ?? "")}`,
    resource: req.url,
  };
}
export function pluginIdentity(
  ctx: Pick<PluginContext, "root">,
  card: PluginCard,
  part: PluginPart,
): ConnectionIdentity {
  const resource = part.server?.url;
  check(resource && (card.scope === "user" || ctx.root), 403);
  return {
    id: part.connectionId ?? `${card.id}:${part.name}`,
    scope: card.scope === "user" ? "user" : `project:${canonicalPath(ctx.root ?? "")}`,
    resource,
  };
}

export function pluginTokenKey(
  ctx: Pick<PluginContext, "root">,
  card: PluginCard,
  part: PluginPart,
) {
  check(card.scope === "user" || ctx.root, 403);
  return tokenKey(card.id, card.scope === "user" ? null : canonicalPath(ctx.root ?? ""), part);
}

export function pluginLogin(
  ctx: Pick<PluginContext, "root" | "env">,
  card: PluginCard,
  part: PluginPart,
) {
  if (usesToken(part)) return tokenGeneration(ctx.env, pluginTokenKey(ctx, card, part));
  return loginGeneration(
    pluginIdentity(ctx, card, part),
    join(userConfigDir(ctx.env), "mcp-tokens"),
  );
}

const owner = (ctx: PluginContext, req: ProbeRequest) =>
  mcpRevision({
    home: userConfigDir(ctx.env),
    root: ctx.root && canonicalPath(ctx.root),
    session: ctx.sessionId,
    ...identity(ctx, req),
    oauth: req.oauth,
  });
export function consumeProbe(ctx: PluginContext, req: ProbeRequest, id?: string) {
  const found = id && checks.get(id);
  check(id && found && found.identity === owner(ctx, req), 409);
  clearTimeout(found.timer);
  checks.delete(id);
  check(found.expires > Date.now(), 409);
  return found;
}
type Result = {
  status: ProbeResult["status"];
  message?: string;
  tools: readonly { name: string; spec: { parameters: Record<string, unknown> } }[];
};
export async function probeMcp(
  ctx: PluginContext,
  req: ProbeRequest,
  policy: PluginPolicy,
  signal: AbortSignal,
  execute?: (client: McpManager, connection: ConnectionIdentity) => Promise<Result>,
): Promise<ProbeResult> {
  signal.throwIfAborted();
  const connection = identity(ctx, req);
  const builtin = tokenEndpoint(req.name, req.url, req.oauth);
  if (req.token !== undefined)
    check(
      builtin &&
        !req.logout &&
        req.token.length <= 8192 &&
        /^[A-Za-z0-9._~+/-]+=*$/.test(req.token),
      403,
    );
  let card: PluginCard | undefined;
  let saved:
    | { key: string; generation: string | undefined; fingerprint: string | undefined }
    | undefined;
  let token = req.token;
  let prior: ProbeDraft | undefined;
  if (req.packageId) {
    const item = installed(ctx).find(
      ({ card }) => card.id === req.packageId && card.scope === req.scope,
    );
    const part = item?.card.parts.find(
      (p) => p.name === req.name && p.server?.url === req.url && !!p.server.oauth === req.oauth,
    );
    check(item && part, 409);
    connection.id = pluginIdentity(ctx, item.card, part).id;
    card = item.card;
    if (usesToken(part)) {
      const key = pluginTokenKey(ctx, card, part);
      saved = { key, generation: tokenGeneration(ctx.env, key), fingerprint: part.fingerprint };
    } else check(token === undefined, 403);
  } else if (req.draftId) {
    if (req.logout && !checks.has(req.draftId)) {
      cancelReview(ctx, req, req.draftId);
      return { status: "needs_login", tools: [], message: "Временный доступ удалён." };
    }
    const previous = consumeProbe(ctx, req, req.draftId);
    prior = previous.draft;
    connection.id = previous.connectionId;
    if (!req.logout) token ??= previous.credential?.();
  } else {
    check(!req.logout, 409);
    connection.id = builtin ? tokenId() : randomUUID();
  }
  const dir = userConfigDir(ctx.env);
  async function replace(card: PluginCard, key: string, read?: () => string) {
    await mutate(ctx, signal, async (entries, root) => {
      // Поздний ответ не может воскресить удалённый доступ или заменить новый.
      const entry = target(entries, root, card.id, card.revision);
      entry.revision = randomUUID();
      return { value: undefined, credential: { key, ...(read ? { read } : {}) } };
    });
  }
  if (req.logout) {
    if (saved && card) await replace(card, saved.key);
    else if (card && req.oauth) await forgetIdentity(connection, join(dir, "mcp-tokens"));
    return {
      status: "needs_login",
      tools: [],
      message: "Локальный доступ удалён. Отозвать разрешение можно в самом сервисе.",
    };
  }
  assertTarget(policy, "mcp", req.url);
  let access: McpAccess | undefined;
  if (saved || (builtin && !card)) {
    checkTokenPolicy(policy, req.url);
    const source =
      token ?? (saved?.generation ? { key: saved.key, generation: saved.generation } : undefined);
    if (!source) return { status: "needs_login", tools: [], message: "Введите токен сервиса." };
    access = tokenAccess(ctx.env, req.name, req.url, source);
  }
  const temporary = req.oauth && !card ? temporaryLogin(connection, prior?.restore) : undefined;
  try {
    const manager = new McpManager(
      {},
      {
        policy,
        env: ctx.env,
        cwd: toAbsPath(ctx.root ?? dir),
        ...(access ? { access } : {}),
        ...(temporary ? { tokenDir: temporary.dir } : {}),
      },
    );
    try {
      const out = execute
        ? await execute(manager, connection)
        : await manager.probe(
            req.name,
            { type: "http", url: req.url, oauth: req.oauth },
            { signal, login: req.login === true && req.oauth, identity: connection },
          );
      signal.throwIfAborted();
      if (out.status !== "connected")
        return {
          status: out.status,
          tools: [],
          message: (!access && out.message) || "Проверьте адрес и доступ.",
        };
      check(out.tools.length <= 512, 413);
      if (access)
        check(out.tools.length && !JSON.stringify(out.tools).includes(access.read()), 409);
      const tools = out.tools.map((tool) => tool.name);
      const fingerprint = toolFingerprint(out.tools);
      const probeId = randomUUID();
      for (const [key, item] of checks)
        if (item.expires <= Date.now() || checks.size >= 128) {
          clearTimeout(item.timer);
          checks.delete(key);
        }
      const credential = access && token !== undefined ? access.read : undefined;
      if (card) {
        if (saved) {
          check(saved.fingerprint === fingerprint, 409);
          if (credential) await replace(card, saved.key, credential);
        }
        return { status: "connected", tools, fingerprint };
      }
      const restore = temporary?.snapshot();
      const timer = setTimeout(() => checks.delete(probeId), 600000);
      timer.unref();
      checks.set(probeId, {
        timer,
        draft: { probeId, connectionId: connection.id, ...(restore ? { restore } : {}) },
        ...(credential ? { credential } : {}),
        connectionId: connection.id,
        identity: owner(ctx, req),
        fingerprint,
        tools,
        expires: Date.now() + 600000,
      });
      return { status: "connected", tools, fingerprint, probeId };
    } finally {
      await manager.close();
    }
  } finally {
    temporary?.close();
  }
}
