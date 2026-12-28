import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import {
  canonicalPath,
  DOCUMENT_LIMIT,
  defaultSleep,
  fail,
  IMAGE_LIMIT,
  jsonTool,
  MaterialStoreError,
  ok,
  type Policy,
  type Session,
  SlotGate,
  type Tool,
  writeFile,
} from "@luna/core";
import { MAX_MESSAGE_FILES } from "@luna/protocol";
import { MaterialParserError } from "../materials/process.ts";
import type { ServerState } from "../server/app.ts";
import type { ChannelPlannerContext } from "../server/planner-delivery.ts";
import type { ChatScope } from "./agent.ts";
import {
  acceptChannelInput,
  remainingRecipients,
  type Subscriptions,
  subscriptions,
} from "./automations.ts";
import { safeName, TelegramPolicy } from "./files.ts";
import type { Telegram, TelegramEvent } from "./telegram.ts";
import { INCOMING_LIMIT, type TelegramAttachment, TelegramError } from "./telegram-api.ts";

const ALBUM_MS = 800;
const WAIT_MS = 10 * 60_000;
const TOTAL = 100 * 1024 * 1024;
const TOO_LARGE =
  "Документ должен быть до 20 МиБ, изображение до 5 МиБ, все вложения вместе до 100 МиБ.";
const UNSUPPORTED = "Поддерживаются PDF, DOCX, XLSX, PPTX, текстовые файлы, CSV, TSV, PNG и JPEG.";

// Те же форматы и приоритет расширения, что у POST /sessions/:id/materials.
const formats = new Map([
  [".pdf", "application/pdf"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".txt", "text/plain"],
  [".log", "text/plain"],
  [".htm", "text/plain"],
  [".html", "text/plain"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
]);

function metadata(file: TelegramAttachment, index: number) {
  if (file.size === 0) throw new TelegramError("Файл пуст. Пришлите другой файл.");
  let displayName = file.kind === "photo" ? `Фото-${index}.jpg` : (file.name?.trim() ?? "");
  if (!extname(displayName)) {
    const ext = [...formats].find(([, type]) => type === file.mimeType?.toLowerCase())?.[0];
    if (ext) displayName = `${displayName || "Документ"}${ext}`;
  }
  const mediaType = formats.get(extname(displayName).toLowerCase());
  if (!mediaType) throw new TelegramError(UNSUPPORTED);
  if (displayName.length > 255 || /[/\\\p{Cc}\p{Cf}]/u.test(displayName))
    throw new TelegramError("Переименуйте файл и отправьте его заново.");
  const limit = mediaType.startsWith("image/")
    ? IMAGE_LIMIT
    : Math.min(INCOMING_LIMIT, DOCUMENT_LIMIT);
  if (file.size !== undefined && file.size > limit) throw new TelegramError(TOO_LARGE);
  return { displayName, mediaType, limit, file };
}

export interface InboxTarget {
  channel?: ChannelPlannerContext;
  sessionId: string;
  scope: ChatScope;
  allowed: () => boolean;
  reply: (text: string) => void;
  /** true передаёт ответственность за материалы принятому заданию. */
  submit: (event: TelegramEvent, materialIds: string[]) => boolean | Promise<boolean>;
}

type Batch = {
  durable?: string;
  key: string;
  binding: string;
  target: InboxTarget;
  files: ReturnType<typeof metadata>[];
  album: string | undefined;
  prompt?: TelegramEvent;
  timer?: ReturnType<typeof setTimeout>;
  controller: AbortController;
  started: number;
};

function problem(error: unknown): string {
  if (error instanceof TelegramError || error instanceof MaterialParserError) return error.message;
  if (error instanceof MaterialStoreError && error.status === 413)
    return "Превышен лимит материалов чата.";
  return "Не удалось обработать вложения. Пришлите файлы заново.";
}

/** До получения вопроса держим только дескрипторы Telegram. Нет фонового опроса
 * или записи в проект. Один сбой отклоняет всю группу, не урезая запрос модели. */
export class Inbox {
  private readonly pending = new Map<string, Batch>();
  private readonly active = new Map<Batch, Promise<void>>();
  private readonly seen = new Set<string>();
  private readonly slots = new SlotGate(2);

  constructor(
    private readonly state: ServerState,
    private readonly bot: Pick<Telegram, "download" | "verifiedBinding">,
  ) {}

  suspend() {
    for (const batch of this.pending.values()) this.drop(batch);
    for (const batch of this.active.keys()) batch.controller.abort();
  }

  recover(binding: string, resolve: (event: TelegramEvent, id: string) => InboxTarget | undefined) {
    const store = this.state.log.channels();
    for (const row of store.pendingBatches(binding)) {
      const first = store.batchParts(row.batch)[0];
      if (!first) continue;
      const event: TelegramEvent = JSON.parse(first.payload);
      const target = resolve(event, row.session);
      if (!target?.channel || target.sessionId !== row.session) {
        store.finishBatch(row.batch);
        continue;
      }
      this.scheduleGroup(row.batch, binding, target);
    }
  }

  private scheduleGroup(batchId: string, binding: string, target: InboxTarget) {
    const store = this.state.log.channels();
    const row = store.pendingBatches(binding).find((r) => r.batch === batchId);
    if (!row || !target.channel) return;
    const channel = target.channel;
    const expected: Subscriptions = JSON.parse(row.targets);
    if (channel.sessionId !== row.session || target.sessionId !== row.session) {
      store.finishBatch(batchId);
      return;
    }
    const parts = store
      .batchParts(batchId)
      .map(({ payload }): TelegramEvent => JSON.parse(payload));
    const first = parts[0];
    if (!first) return;
    const key = JSON.stringify([binding, target.sessionId, first.threadId, batchId]);
    const old = this.pending.get(key);
    if (old) this.drop(old);
    if (parts.length > MAX_MESSAGE_FILES || this.pending.size + this.active.size >= 16) {
      store.finishBatch(batchId);
      target.reply("Слишком много вложений. Отправьте группу заново.");
      return;
    }
    const text =
      parts
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n") || "Вложения Telegram";
    const files: Batch["files"] = [];
    try {
      for (const p of parts) if (p.attachment) files.push(metadata(p.attachment, files.length + 1));
      if (text.length > 4096) throw new TelegramError("Слишком длинная подпись.");
    } catch (error) {
      store.finishBatch(batchId);
      target.reply(problem(error));
      return;
    }
    const prompt = {
      binding,
      id: first.id,
      text,
      at: first.at,
      ...(first.threadId && { threadId: first.threadId }),
    };
    const current = () =>
      target.allowed() &&
      store.pendingBatches(binding).some((b) => b.batch === batchId) &&
      !!remainingRecipients(channel, expected);
    const batch: Batch = {
      key,
      binding,
      files,
      prompt,
      album: batchId,
      started: first.at,
      controller: new AbortController(),
      durable: batchId,
      target: {
        ...target,
        allowed: current,
        submit: (event, ids) => this.commit(channel, expected, target, event, ids, batchId),
      },
    };
    this.pending.set(key, batch);
    batch.timer = setTimeout(() => this.launch(batch), Math.max(0, row.due - Date.now()));
  }

  private commit(
    channel: ChannelPlannerContext,
    expected: Subscriptions,
    target: InboxTarget,
    event: TelegramEvent,
    ids: string[],
    batchId?: string,
  ) {
    return this.state.log.transaction(() => {
      if (batchId && !this.state.log.channels().batchParts(batchId).length)
        throw Error("stale_batch");
      const chat = acceptChannelInput(channel, expected, event, ids);
      if (chat && target.submit(event, ids) !== true)
        throw new TelegramError("Не удалось принять задание чата.");
      if (batchId) this.state.log.channels().finishBatch(batchId);
      return true;
    });
  }

  hasPending() {
    return this.pending.size > 0 || this.active.size > 0;
  }

  stop(binding: string, sessionId: string, threadId?: number) {
    const key = JSON.stringify([binding, sessionId, threadId]);
    let stopped = false;
    for (const batch of [...this.pending.values(), ...this.active.keys()]) {
      if (
        (batch.key === key ||
          (batch.durable &&
            batch.binding === binding &&
            batch.target.sessionId === sessionId &&
            batch.prompt?.threadId === threadId)) &&
        !batch.controller.signal.aborted
      ) {
        if (batch.durable && !batch.controller.signal.aborted)
          this.state.log.channels().finishBatch(batch.durable);
        this.drop(batch);
        stopped = true;
      }
    }
    return stopped;
  }

  private allowed(binding: string, target: InboxTarget) {
    try {
      return (
        target.scope.binding === binding &&
        this.bot.verifiedBinding() === binding &&
        !this.state.runtimes.deleting.has(target.sessionId) &&
        target.allowed()
      );
    } catch {
      return false;
    }
  }

  private remember(key: string) {
    this.seen.add(key);
    if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value ?? "");
  }

  private drop(batch: Batch) {
    clearTimeout(batch.timer);
    if (this.pending.get(batch.key) === batch) this.pending.delete(batch.key);
    batch.controller.abort();
  }

  cancel(binding?: string, sessionId?: string) {
    for (const batch of [...this.pending.values(), ...this.active.keys()]) {
      if (
        (!binding || batch.binding === binding) &&
        (!sessionId || batch.target.sessionId === sessionId)
      ) {
        if (batch.durable && !batch.controller.signal.aborted)
          this.state.log.channels().finishBatch(batch.durable);
        this.drop(batch);
      }
    }
  }

  async settled() {
    while (this.active.size || [...this.pending.values()].some((b) => b.prompt)) {
      if (this.active.size) await Promise.allSettled(this.active.values());
      else await defaultSleep(25);
    }
  }

  /** Синхронное принятие не задерживает getUpdates и команды в других темах. */
  handle(event: TelegramEvent, target: InboxTarget): boolean {
    const { binding, threadId, attachment, at, id } = event;
    const text = event.text.trim();
    if (event.callback || (!attachment && (!text || text.startsWith("/")))) return false;
    if (
      target.channel &&
      this.allowed(binding, target) &&
      !text.startsWith("/") &&
      Number.isFinite(at) &&
      Math.abs(Date.now() - at) <= 15 * 60_000 &&
      text.length <= 4096
    ) {
      const store = this.state.log.channels();
      if (store.receivedPart(binding, id)) return true;
      const expected = subscriptions(target.channel);
      if (expected && (expected.targets.length || attachment?.albumId)) {
        const groupKey = JSON.stringify([
          id.split(":")[0],
          expected.owner,
          attachment?.albumId ?? id,
        ]);
        const batchId = store.receivePart(
          binding,
          id,
          target.sessionId,
          groupKey,
          expected.targets.length ? JSON.stringify(expected) : undefined,
          JSON.stringify(event),
          Date.now(),
          attachment?.albumId ? ALBUM_MS : 0,
        );
        if (batchId) {
          this.scheduleGroup(batchId, binding, target);
          return true;
        }
      }
    }
    const receipt = JSON.stringify([binding, id]);
    if (this.seen.has(receipt)) return true;
    const key = JSON.stringify([binding, target.sessionId, threadId]);
    let batch = this.pending.get(key);
    if (!this.allowed(binding, target)) return true;
    if (!attachment && (!batch || batch.prompt)) {
      if (
        !batch &&
        ![...this.active.keys()].some((b) => b.key === key && !b.controller.signal.aborted)
      )
        return false;
      this.remember(receipt);
      target.reply("Ещё обрабатываю вложения. Дождитесь ответа и повторите сообщение.");
      return true;
    }
    this.remember(receipt);
    if (!Number.isFinite(at) || Math.abs(at - Date.now()) > 15 * 60_000 || text.length > 4096) {
      target.reply("Сообщение устарело или слишком длинное. Пришлите его заново.");
      return true;
    }
    if (
      batch &&
      (batch.target.scope.version !== target.scope.version ||
        !this.allowed(binding, batch.target) ||
        Date.now() - batch.started >= WAIT_MS)
    ) {
      this.drop(batch);
      batch = undefined;
      if (!attachment) {
        target.reply("Вложение больше недоступно. Пришлите его заново.");
        return true;
      }
    }
    if (attachment) {
      const album =
        attachment.albumId && JSON.stringify([binding, threadId, "album", attachment.albumId]);
      if (album && this.seen.has(album)) return true;
      if (batch && batch.album !== album) {
        if (batch.prompt) {
          this.launch(batch);
          batch = undefined;
        } else {
          // Подпись следующего файла или альбома относится и к ожидающим вложениям.
          if (batch.album) this.remember(batch.album);
          batch.album = album;
        }
      }
      if (!batch) {
        if (this.pending.size + this.active.size >= 16) {
          target.reply("Слишком много вложений в очереди. Повторите позже.");
          return true;
        }
        batch = {
          key,
          binding,
          target,
          album,
          files: [],
          controller: new AbortController(),
          started: Date.now(),
        };
        this.pending.set(key, batch);
      }
      try {
        if (batch.files.length >= MAX_MESSAGE_FILES)
          throw new TelegramError(`За один раз можно прислать до ${MAX_MESSAGE_FILES} файлов.`);
        batch.files.push(metadata(attachment, batch.files.length + 1));
        if (batch.files.reduce((n, f) => n + (f.file.size ?? 0), 0) > TOTAL)
          throw new TelegramError(TOO_LARGE);
      } catch (error) {
        this.drop(batch);
        if (album) this.remember(album);
        target.reply(problem(error));
        return true;
      }
    }
    if (!batch) return false;
    if (text) {
      const caption = batch.prompt ? `${batch.prompt.text}\n${text}` : text;
      if (caption.length > 4096) {
        this.drop(batch);
        target.reply("Слишком длинная подпись к вложениям.");
        return true;
      }
      batch.prompt = { binding, id, at, text: caption, ...(threadId && { threadId }) };
      batch.target = target;
    }
    clearTimeout(batch.timer);
    const current = batch;
    const ready = () => {
      if (current.prompt) this.launch(current);
      else {
        current.timer = setTimeout(() => this.drop(current), WAIT_MS);
        current.timer.unref();
        if (this.allowed(binding, current.target))
          current.target.reply(
            "Вложения получены. В течение 10 минут напишите следующим сообщением, что с ними сделать.",
          );
      }
    };
    if (batch.album) batch.timer = setTimeout(ready, ALBUM_MS);
    else ready();
    return true;
  }

  private launch(batch: Batch) {
    clearTimeout(batch.timer);
    this.pending.delete(batch.key);
    if (batch.album) this.remember(batch.album);
    const work = this.process(batch).finally(() => this.active.delete(batch));
    this.active.set(batch, work);
  }

  private async process(batch: Batch) {
    const { target, binding, controller, prompt } = batch;
    if (!prompt) return;
    const { sessionId } = target;
    const { materials, materialJobs } = this.state;
    const ids: string[] = [];
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
    const allowed = () => !signal.aborted && this.allowed(binding, target);
    const check = () => {
      if (!allowed()) throw new TelegramError("Обработка вложений прервана.");
    };
    let accepted = false;
    let release: (() => void) | undefined;
    try {
      release = await this.slots.acquire(signal, undefined, { project: sessionId, limit: 1 });
      let remaining = TOTAL;
      for (const { displayName, mediaType, limit, file } of batch.files) {
        check();
        const bytes = await this.bot.download(
          binding,
          file.fileId,
          Math.min(limit, remaining),
          signal,
          allowed,
          file.size,
        );
        check();
        if (!bytes.byteLength || bytes.byteLength > Math.min(limit, remaining))
          throw new TelegramError(TOO_LARGE);
        remaining -= bytes.byteLength;
        // Request — только локальная оболочка потока D8. Нет запроса к серверу Luna.
        const request = new Request("https://luna.invalid/materials", {
          method: "POST",
          body: bytes,
          signal,
        });
        const material = await materialJobs.upload(
          sessionId,
          { requestId: `channel:${randomUUID()}`, displayName, mediaType },
          request,
          bytes.byteLength,
        );
        ids.push(material.id);
        let item = material;
        while (item.status === "processing") {
          await defaultSleep(75, signal);
          check();
          const next = materials.get(sessionId, item.id);
          if (!next) throw new TelegramError("Вложение удалено.");
          item = next;
        }
        if (item.status !== "ready") throw new MaterialParserError(item.errorCode ?? "interrupted");
      }
      check();
      materials.resolveAttachments(sessionId, ids);
      accepted = await target.submit(prompt, ids);
    } catch (error) {
      if (!controller.signal.aborted && this.allowed(binding, target)) target.reply(problem(error));
    } finally {
      if (batch.durable && !accepted && !controller.signal.aborted)
        this.state.log.channels().finishBatch(batch.durable);
      release?.();
      if (!accepted)
        for (const id of ids) {
          materialJobs.cancel(id);
          try {
            materials.deleteDraft(sessionId, id);
          } catch {
            // Сессия уже удалена или вложение принято и больше не является черновиком.
          }
        }
    }
  }
}

/** Только оригиналы текущего хода. reviewOperation требует отдельное решение
 * по конкретному вложению и пути даже при полном управлении. */
export function saveAttachmentTool(
  state: ServerState,
  sessionId: string,
  materialIds: readonly string[],
  scope: ChatScope,
  policy: Policy,
  allowed: () => boolean,
): Tool {
  const ids = [...materialIds];
  const pending = new Map<string, { session: Session; stamp: string }>();
  const blocked = "Правка недоступна. Проверьте вложение, права и путь к новому файлу.";
  function proposal(args: Record<string, unknown>) {
    const { index, file_path: path } = args;
    const workspace = policy.workspace;
    if (
      !workspace ||
      !scope.project ||
      scope.noFiles ||
      scope.access !== "edit" ||
      !(scope.history || scope.shared) ||
      !allowed() ||
      policy.planning ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 1 ||
      typeof path !== "string" ||
      path.length > 512
    )
      throw Error(blocked);
    const id = ids[index - 1];
    if (!id) throw Error(blocked);
    const content = state.materials.content(sessionId, id);
    const { material, digest } = content;
    const ext = extname(path).toLowerCase();
    const parts = path.split("/");
    const root = workspace.root;
    if (
      material.kind !== "input" ||
      material.status !== "ready" ||
      !digest ||
      extname(material.displayName).toLowerCase() !== ext ||
      formats.get(ext) !== material.mediaType ||
      parts.length > 20 ||
      !parts.every(safeName) ||
      root === dirname(root) ||
      state.log.info(sessionId)?.workdir !== root ||
      state.trustCheck?.(root) !== true ||
      state.runtimes.deleting.has(sessionId) ||
      canonicalPath(root) !== root
    )
      throw Error(blocked);
    let parent: string = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent).isDirectory()) throw Error(blocked);
    }
    const target = join(root, path);
    if (workspace.resolve(path) !== target || lstatSync(target, { throwIfNoEntry: false }))
      throw Error(blocked);
    const fresh = new TelegramPolicy(workspace, state, true);
    for (const check of [policy, fresh]) {
      if (
        check.check(writeFile, { file_path: path }).action === "deny" ||
        check.rules.match("save_attachment", { file_path: path }) === "deny"
      )
        throw Error(blocked);
    }
    const { dev, ino } = lstatSync(parent);
    return { content, target, path, stamp: JSON.stringify([id, digest, target, dev, ino]) };
  }
  return {
    ...jsonTool({
      name: "save_attachment",
      description:
        "Only on explicit request, save one original attachment of this message to a NEW project file. Use its 1-based index and a relative path with the same extension. Requires confirmation.",
      properties: { index: { type: "integer", minimum: 1 }, file_path: { type: "string" } },
      required: ["index", "file_path"],
      mutating: true,
      describe: () => "Сохранить оригинал вложения",
      async run(args, ctx) {
        const key = ctx.operationRevision;
        const review = key && pending.get(key);
        if (key) pending.delete(key);
        if (
          !review ||
          review.session !== ctx.session ||
          ctx.sessionId !== sessionId ||
          ctx.workspace.root !== policy.workspace?.root
        )
          return fail(blocked);
        try {
          const item = proposal(args);
          const chunks: Buffer[] = [];
          if (
            item.stamp !== review.stamp ||
            !(await state.materialJobs.reader.verify(item.content, ctx.signal, chunks))
          )
            return fail(blocked);
          const bytes = Buffer.concat(chunks);
          if (ctx.signal.aborted || proposal(args).stamp !== review.stamp) return fail(blocked);
          // wx исключает подмену назначения существующим файлом или ссылкой.
          const fd = openSync(item.target, "wx", 0o600);
          try {
            const file = fstatSync(fd);
            const same = () => {
              const entry = lstatSync(item.target, { throwIfNoEntry: false });
              return entry?.dev === file.dev && entry.ino === file.ino;
            };
            try {
              if (!same() || canonicalPath(item.target) !== item.target) throw Error(blocked);
              writeFileSync(fd, bytes);
            } catch (error) {
              if (same()) unlinkSync(item.target);
              throw error;
            }
          } finally {
            closeSync(fd);
          }
          return ok(`Оригинал сохранён в ${item.path}.`);
        } catch {
          return fail(blocked);
        }
      },
    }),
    reviewOperation(session, args) {
      try {
        if (session.id !== sessionId) throw Error(blocked);
        const { content, path, stamp } = proposal(args);
        const revision = randomUUID();
        pending.set(revision, { session, stamp });
        return {
          revision,
          description: `Сохранить оригинал №${args.index} «${content.material.displayName}» (${content.material.byteSize} байт) в новый файл «${path}»?`,
        };
      } catch {
        return { revision: "invalid", description: blocked };
      }
    },
  };
}
