import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  type AbsPath,
  isConversation,
  ProjectIndex,
  type SessionInfo,
  toAbsPath,
} from "@luna/core";
import {
  AutomationRecipientRef,
  type AutomationScope,
  AutomationScopeRequest,
} from "@luna/protocol";
import type { Hono } from "hono";
import { dbPath } from "../../store.ts";
import type { ServerState } from "../app.ts";
import { ensurePersonal, personalKey } from "../personal.ts";
import { resolveBinding } from "../planner-delivery.ts";
import { treeForPath } from "../review.ts";
import { sessionThread } from "../session-threads.ts";
import { absolute, trustError } from "../trust.ts";

/** Стабильное пространство идентификаторов, зарезервированное и при выключенном D9.4. */
export function isAutomationScopeId(id: string) {
  return /^auto_[a-f0-9]{64}$/.test(id);
}

/** Для чата учитываем и сохранённый режим до первой загрузки рантайма после перезапуска. */
export function automationInPlan(state: ServerState, id: string, session?: SessionInfo) {
  if (isAutomationScopeId(id)) return false;
  const active = state.runtimes.peek(id);
  if (active) return active.state.plan;
  const info = session ?? state.log.info(id);
  return !info || state.runtimes.store.load(id, info.workdir).plan;
}

function scopeId(kind: AutomationScope["kind"], workdir: AbsPath) {
  const owner = JSON.stringify(["local", kind, workdir]);
  return `auto_${createHash("sha256").update(owner).digest("hex")}`;
}

function available(state: ServerState, workdir: AbsPath) {
  try {
    return (
      !trustError(state.trustCheck, workdir) &&
      toAbsPath(workdir) === workdir &&
      lstatSync(workdir).isDirectory()
    );
  } catch {
    return false;
  }
}

/** Повторная проверка при обращении по id, в том числе после отзыва доверия. */
export function automationScopeInfo(state: ServerState, id: string) {
  const info = state.log.info(id);
  if (!info || state.runtimes.deleting.has(id) || info.meta.forkStatePending) return null;
  if (isAutomationScopeId(id)) {
    const kind = info.meta.scope;
    if (
      info.meta.kind !== "automation" ||
      (kind !== "personal" && kind !== "project") ||
      info.parentId !== null ||
      scopeId(kind, info.workdir) !== id ||
      !available(state, info.workdir) ||
      (kind === "personal") !== (info.workdir === personalKey(state.env))
    )
      return null;
    return info;
  }
  const thread = sessionThread(info);
  if (
    !isConversation(info) ||
    info.meta.kind === "subagent" ||
    (info.meta.thread !== undefined && !thread) ||
    thread?.editPending ||
    thread?.deletedAt !== undefined ||
    trustError(state.trustCheck, info.workdir)
  )
    return null;
  return info;
}

// Повторное создание удалённой сессии с тем же id не возвращает ей старые разрешения.
function recipientRef(chat: SessionInfo) {
  return `chat_${Math.round(chat.created * 1000)}_${chat.id}`;
}

/** В старой схеме без явного получателя остаётся исходный чат. Область им быть не может. */
export function automationChatRecipient(state: ServerState, sessionId: string, recipient: unknown) {
  const source = automationScopeInfo(state, sessionId);
  if (!source) return null;
  if (source.meta.kind !== "automation") return recipient === undefined ? source : null;
  const parsed = AutomationRecipientRef.safeParse(recipient);
  if (!parsed.success) return null;
  const id = /^chat_\d+_(.+)$/.exec(parsed.data.ref)?.[1];
  if (!id) return null;
  const chat = automationScopeInfo(state, id);
  return chat && localChat(chat, source.workdir) && recipientRef(chat) === parsed.data.ref
    ? chat
    : null;
}

function localChat(info: SessionInfo, root: AbsPath) {
  return info.workdir === root && isConversation(info) && !Object.hasOwn(info.meta, "telegram");
}

function personalRoot(state: ServerState) {
  const key = personalKey(state.env);
  const expected = toAbsPath(key);
  if (expected !== key) return null;
  // Повторное открытие области никогда не возвращает отозванное доверие.
  if (state.log.info(scopeId("personal", expected))) return expected;
  const index = new ProjectIndex(dbPath(state.env));
  try {
    if (index.list().some((row) => row.path === expected && !row.trusted)) return null;
    const root = ensurePersonal(state.env, index, expected);
    if (root.changed) state.status.publish({ event: "projects_changed" });
    return root.workdir;
  } finally {
    index.close();
  }
}

function openScope(state: ServerState, input: AutomationScopeRequest): AutomationScope | null {
  const { kind } = input;
  if (kind === "project" && (!absolute(input.workdir) || !lstatSync(input.workdir).isDirectory()))
    return null;
  const workdir = kind === "personal" ? personalRoot(state) : toAbsPath(input.workdir);
  if (!workdir || !available(state, workdir)) return null;
  if (kind === "project" && (workdir === personalKey(state.env) || treeForPath(state.log, workdir)))
    return null;
  const sessionId = scopeId(kind, workdir);
  // Журнал использует эту строку для версий, разрешений и восстановления после перезапуска.
  // Нет родителя, беседы, событий чата, материалов, настроек или runtime открытой задачи.
  state.log.transaction(() => {
    if (!state.log.info(sessionId))
      state.log.create(workdir, {
        id: sessionId,
        meta: { kind: "automation", scope: kind, access: "ask" },
      });
  });
  if (!automationScopeInfo(state, sessionId)) return null;
  // Сначала отбираем только чаты с сохранёнными сценариями. Индексы по workdir и sessionId.
  const rows = state.log.automationStore((db) =>
    db
      .query<{ id: string }, [string, string]>(
        `SELECT s.id FROM sessions s WHERE s.workdir=? AND s.id<>? AND EXISTS (
        SELECT 1 FROM automation_definitions d WHERE d.sessionId=s.id AND d.ownerId='local'
        AND d.state<>'archived'
      ) ORDER BY s.updated DESC`,
      )
      .all(workdir, sessionId),
  );
  const legacy = rows.flatMap(({ id }) => {
    const chat = automationScopeInfo(state, id);
    return chat && localChat(chat, workdir)
      ? [{ sessionId: id, title: chat.title || "Без названия" }]
      : [];
  });
  return { kind, sessionId, workdir, legacy };
}

/** Регистрируется до wildcard редактора. Клиент не задаёт владельца или права области. */
export function automationScopeRoutes(app: Hono, state: ServerState) {
  app.post("/automation-scopes", async (c) => {
    const input = AutomationScopeRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "bad_request" }, 400);
    try {
      const scope = openScope(state, input.data);
      if (scope) return c.json(scope);
    } catch {
      // Не сообщаем пути из настроек и сбои БД клиенту без доступа к области.
    }
    return c.json({ error: "scope_unavailable" }, 403);
  });
  app.get("/sessions/:id/automations/recipients", (c) => {
    const scope = automationScopeInfo(state, c.req.param("id"));
    if (c.req.query("current") === "1") {
      if (!scope || !localChat(scope, scope.workdir)) return c.json({ error: "not_found" }, 404);
      const recipient = AutomationRecipientRef.safeParse({
        kind: "recipient",
        ref: recipientRef(scope),
      });
      if (!recipient.success) return c.json({ items: [] });
      const binding = resolveBinding(state, state.channels.delivery, scope);
      return c.json({
        items: [
          {
            recipient: recipient.data,
            title: scope.title || "Без названия",
            telegram: !!binding?.historyVersion,
            telegramNotify: !!binding,
          },
        ],
      });
    }
    if (scope?.meta.kind !== "automation") return c.json({ error: "not_found" }, 404);
    const items = state.status.visible().flatMap((chat) => {
      if (!localChat(chat, scope.workdir) || !automationScopeInfo(state, chat.id)) return [];
      const recipient = AutomationRecipientRef.safeParse({
        kind: "recipient",
        ref: recipientRef(chat),
      });
      return recipient.success
        ? [{ recipient: recipient.data, title: chat.title || "Без названия" }]
        : [];
    });
    return c.json({ items });
  });
}
