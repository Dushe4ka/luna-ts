import { createHash } from "node:crypto";
import type { EventLog } from "@luna/core";
import {
  type AutomationItem,
  AutomationTrigger,
  EventRule,
  type PlannerSignal,
} from "@luna/protocol";
import {
  AutomationInbox,
  type SourceRef,
  sourceFingerprint,
} from "../../../../../packages/core/src/store/automation-inbox.ts";
import { type FileItem, fileRemainder } from "../events/files.ts";
import { sensitiveEventText } from "../events/sensitive.ts";
import { type EventItem, EventProblem, type Observation } from "../events/types.ts";
import { type Publication, webRemainder } from "../events/web.ts";

import { observedVersion } from "./file-version.ts";
import { externalChanges } from "./origin.ts";

const stores = new WeakMap<EventLog, AutomationInbox>();
export function automationInbox(log: EventLog) {
  let store = stores.get(log);
  if (!store) {
    store = log.automationStore((db) => {
      const inbox = new AutomationInbox(db);
      // При откате внешней транзакции могли исчезнуть и сами таблицы.
      if (!db.inTransaction) stores.set(log, inbox);
      return inbox;
    });
  }
  return store;
}

export function automationSource(
  log: EventLog,
  sessionId: string,
  automationId: string,
  nodeId: string,
): SourceRef {
  const store = log.automations();
  const def = store.get(sessionId, automationId);
  if (def?.state !== "active") throw new EventProblem("Автоматизация неактивна.");
  const version = def.currentVersion;
  const node = store
    .version(sessionId, automationId, version)
    ?.content.graph.nodes.find((n) => n.nodeId === nodeId);
  const grant = store.grant(sessionId, automationId, version);
  if (node?.version !== 1 || !grant) throw new EventProblem("Источник недоступен.");
  const trigger = AutomationTrigger.parse({ nodeId, type: node.type });
  const fingerprint = sourceFingerprint(node);
  const previous = automationInbox(log).position({ sessionId, automationId, trigger });
  const generation = previous.fingerprint === fingerprint ? previous.generation : version;
  return {
    sessionId,
    automationId,
    version,
    trigger,
    generation,
    fingerprint,
    grantId: grant.id,
    grantRevision: grant.revision,
  };
}

/** Внешнее совпадение D9.3 не может быть отменено вместе с остатком курсора. */
export function decodeLegacyRemainder(
  type: EventRule["source"]["type"],
  cursor?: string | null,
  pending?: string | null,
) {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([type, cursor, pending]))
    .digest("hex");
  const items: { id: string; path?: string; state: string }[] = [];
  if (cursor != null && !(type === "signal" && cursor === "")) {
    try {
      if (type === "file") items.push(...fileRemainder(cursor));
      else if (type === "web") items.push(...webRemainder(cursor));
      else throw new Error();
    } catch {
      throw new EventProblem("Неизвестный или повреждённый снимок D9.3. Переход заблокирован.");
    }
  }
  return {
    fingerprint,
    items,
    blocked: pending != null || items.length > 0,
    pending: pending != null,
  };
}

export type {
  BatchId,
  BatchProgress,
  ObservationPage,
  RunRef,
  SourceRef,
} from "../../../../../packages/core/src/store/automation-inbox.ts";

function token(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

/** Параметры чтения берём только из опубликованной версии. */
export function observationRule(log: EventLog, ref: SourceRef) {
  const { trigger, sessionId, automationId, version } = ref;
  const current = automationSource(log, sessionId, automationId, trigger.nodeId);
  if (
    current.version !== version ||
    current.generation !== ref.generation ||
    current.fingerprint !== ref.fingerprint ||
    current.grantId !== ref.grantId ||
    current.grantRevision !== ref.grantRevision ||
    current.trigger.type !== trigger.type
  )
    throw new EventProblem("Источник изменился.");
  const config = log
    .automations()
    .version(sessionId, automationId, version)
    ?.content.graph.nodes.find((node) => node.nodeId === trigger.nodeId)?.config;
  if (!config) throw new EventProblem("Источник недоступен.");
  const table = trigger.type === "table";
  const file = trigger.type === "file" || table;
  const source = file
    ? {
        type: "file",
        folder: config.folder ?? ".",
        pattern: config.pattern ?? (table ? "*.csv" : "*"),
        recursive: config.recursive ?? false,
        event: config.event ?? "written",
      }
    : {
        type: "web",
        url: config.url,
        mode: trigger.type === "rss" ? "posts" : (config.mode ?? "change"),
      };
  if (table && source.event === "deleted")
    throw new EventProblem("Удалённую таблицу нельзя прочитать.");
  return EventRule.parse({
    type: "event",
    source,
    condition: { type: "always" },
    intervalSeconds: config.intervalSeconds ?? (file ? 10 : 60),
  });
}

function automationItem(ref: SourceRef, event: EventItem): AutomationItem {
  const type = ref.trigger.type;
  if (event.path) {
    const { path, change, detached, row, rowId } = event as FileItem;
    const name = path.split("/").at(-1) ?? path;
    const stamp = event.id.replace(/^deleted:/, "");
    const id = token(path.normalize("NFC"), change, stamp, rowId);
    const version = type === "file" ? observedVersion(stamp) : stamp;
    const file = {
      kind: "file" as const,
      ref: `f_${token(ref.sessionId, ref.automationId, ref.trigger.nodeId, path, version)}`,
      version,
    };
    const removed = !!event.removed;
    return {
      id,
      type,
      version,
      fields: {
        name,
        path,
        event: change ?? "written",
        removed,
        ...(row ? { row } : {}),
        ...(detached ? { detached: true } : {}),
        ...(!removed && !detached ? { file } : {}),
      },
      ...(!removed && !detached ? { files: [file] } : {}),
    };
  }
  const post = event as Publication;
  const title = sensitiveEventText(post.label) ? "[скрыто]" : post.label;
  return {
    id: post.id,
    type,
    version: post.id,
    fields: {
      title,
      ...(post.publicationId ? { publicationId: post.publicationId } : {}),
      ...(post.url ? { url: post.url } : {}),
      ...(post.text && !sensitiveEventText(post.text) ? { text: post.text } : {}),
    },
  };
}

/** Один ограниченный обход даёт неизменяемый набор. Страницы не требуют повторного I/O. */
export function acceptObservation(
  log: EventLog,
  ref: SourceRef,
  revision: number,
  result: Observation,
  now: number,
) {
  const inbox = automationInbox(log);
  const batchId = crypto.randomUUID();
  const visible = externalChanges(log, ref.sessionId, ref.automationId, batchId, result.items);
  if (!visible.length) {
    inbox.checkpoint(ref, revision, result.cursor);
    return [];
  }
  const items = visible.map((event) => {
    const item = automationItem(ref, event);
    // An HTML snapshot describes a transition. Returning to an older body after
    // a different page is a new transition, unlike replaying the same cursor.
    if (ref.trigger.type === "web" && !(event as Publication).publicationId)
      item.id = token(revision, item.id);
    return item;
  });
  log.transaction(() => {
    const size = 50;
    for (let offset = 0; offset < items.length; offset += size) {
      const page = offset / size;
      inbox.acceptPage(ref, {
        batchId,
        page,
        last: offset + size >= items.length,
        items: items.slice(offset, offset + size),
        now,
        cursor: offset + size >= items.length ? result.cursor : String(offset + size),
        expectedRevision: revision + page,
      });
    }
  });
  return inbox.drain(batchId);
}

/** Вызов только в транзакции выбора владельцев Planner.emitEvent. */
export function emitAutomation(
  log: EventLog,
  sessionId: string,
  event: PlannerSignal,
  now: number,
) {
  const store = log.automations();
  let accepted = 0;
  for (let offset = 0; ; offset += 50) {
    const defs = store.list(sessionId, { offset });
    for (const def of defs) {
      if (def.state !== "active") continue;
      const version = store.version(sessionId, def.automationId, def.currentVersion);
      for (const node of version?.content.graph.nodes ?? []) {
        if (node.type !== "signal" || node.config.name !== event.name) continue;
        const ref = automationSource(log, sessionId, def.automationId, node.nodeId);
        const inbox = automationInbox(log);
        const id = token(event.name, event.id);
        const item = {
          id,
          type: "signal",
          version: id,
          fields: {
            name: event.name,
            eventId: event.id,
            text: sensitiveEventText(event.text) ? "[скрыто]" : event.text,
          },
        };
        const batchId = token(sessionId, def.automationId, node.nodeId, id);
        if (inbox.seen(ref, item)) continue;
        const receipt = inbox.acceptPage(ref, {
          batchId,
          page: 0,
          items: [item],
          last: true,
          cursor: id,
          now,
        });
        inbox.drain(batchId);
        accepted += receipt.accepted;
      }
    }
    if (defs.length < 50) return accepted;
  }
}
