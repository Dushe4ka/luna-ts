import { createHash } from "node:crypto";
import { DOCUMENT_LIMIT, type EventLog, IMAGE_LIMIT, MaterialStoreError } from "@luna/core";
import { OcrResult, OcrSelection, OcrSettings, OcrSource, type OcrStatus } from "@luna/protocol";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ServerState } from "./app.ts";
import { uploadBytes } from "./materials.ts";
import { checkSource, countPages, type Evidence } from "./ocr-input.ts";
import {
  busy,
  invalid,
  LocalPack,
  limit,
  OcrFailure,
  type OcrPolicy as PackPolicy,
} from "./ocr-pack.ts";

export interface OcrPolicy extends PackPolicy {
  /** Доверенный локальный растеризатор хоста. Без него PDF недоступен для OCR автоматизаций. */
  readonly renderPdf?: (bytes: Buffer, page: number, signal: AbortSignal) => Promise<Uint8Array>;
}

interface Ticket {
  sessionId: string;
  source: OcrSelection;
  key: string;
  expires: number;
}

const expired = () => new OcrFailure("expired", "Страницы устарели. Повторите выбор.");
const packErrors = new Set(["missing", "untrusted", "incompatible", "invalid_pack"]);

async function pngBytes(request: Request, signal: AbortSignal, max: number) {
  if (Number(request.headers.get("content-length")) > max) throw limit();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const part of uploadBytes(request.body, signal)) {
    length += part.byteLength;
    if (length > max) throw limit();
    chunks.push(part);
  }
  if (!length) throw invalid();
  return Buffer.concat(chunks, length);
}

export class OcrService {
  private readonly pack: LocalPack;
  private readonly renderPdf: OcrPolicy["renderPdf"];
  private readonly canSave: boolean;
  private readonly tickets = new Map<string, Ticket>();
  private readonly counts = new Map<string, number>();
  private readonly jobs = new Map<
    string,
    { controller: AbortController; done: Promise<unknown> }
  >();
  private stopping = false;
  private changing = false;
  constructor(
    private readonly log: EventLog,
    env: Record<string, string | undefined>,
    policy: OcrPolicy = {},
  ) {
    this.pack = new LocalPack(env, policy);
    this.renderPdf = policy.renderPdf;
    this.canSave = policy.canSave !== false;
  }
  private get store() {
    return this.log.ocrStore();
  }
  private settings() {
    const settings = this.store.settings();
    return { ...settings, save: this.canSave && settings.save };
  }
  async status(): Promise<OcrStatus> {
    const settings = this.settings();
    const canSave = this.canSave;
    try {
      const { version } = await this.pack.inspect(this.store.installed());
      return { ...settings, pack: "ready", version, canSave };
    } catch (error) {
      if (error instanceof Error && "code" in error && packErrors.has(String(error.code)))
        return { ...settings, enabled: false, pack: error.code as OcrStatus["pack"], canSave };
      throw error;
    }
  }
  private cancel(ids?: readonly string[]) {
    for (const [id, job] of this.jobs) if (id && (!ids || ids.includes(id))) job.controller.abort();
    for (const [key, ticket] of this.tickets)
      if (!ids || ids.includes(ticket.sessionId)) this.tickets.delete(key);
  }
  cancelSessions(ids: readonly string[]) {
    this.cancel(ids);
    this.counts.forEach((_value, key) => {
      if (ids.some((id) => key.startsWith(`${id}/`))) this.counts.delete(key);
    });
  }
  async stop() {
    this.stopping = true;
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
  }
  private job<T>(
    id: string,
    request: Pick<Request, "signal">,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    if (this.stopping || this.changing || this.jobs.has(id) || (id && this.jobs.size >= 3))
      throw busy();
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      request.signal,
      AbortSignal.timeout(120000),
    ]);
    const done = Promise.resolve()
      .then(() => work(signal))
      .finally(() => this.jobs.delete(id));
    this.jobs.set(id, { controller, done });
    return done;
  }
  change(request: Request, operation: "install" | "remove" | OcrSettings) {
    return this.job("", request, async (signal) => {
      this.changing = true;
      try {
        if (operation === "install") {
          this.store.installation(await this.pack.install(request, signal));
        } else if (operation === "remove") {
          await this.pack.remove();
          this.store.installation(null);
        } else if (operation.enabled) await this.pack.check(this.store.installed());
        this.cancel();
        if (typeof operation === "string")
          this.store.configure({ ...this.settings(), enabled: false });
        else this.store.configure({ ...operation, save: operation.save && this.canSave });
        return await this.status();
      } finally {
        this.changing = false;
      }
    });
  }
  private async active() {
    const settings = this.settings();
    if (!settings.enabled) throw new OcrFailure("disabled", "Распознавание выключено.");
    const { sha256 } = await this.pack.check(this.store.installed());
    const { ocrCacheKey } = await import("../materials/ocr/provider.ts");
    const key = (revision: string, page: number) =>
      ocrCacheKey(revision, page, settings.languages, sha256);
    return { ...settings, sha256, key };
  }

  /** Только локальные байты из Workspace. Пробный запуск не заполняет кеш чата.
   * Для PDF растеризацию предоставляет доверенный хост, как при выборе страницы. */
  automation(id: string, renderPdf = this.renderPdf, checkAccess?: () => void) {
    return (bytes: Buffer, format: "pdf" | "png" | "jpeg", page: number, signal: AbortSignal) =>
      this.job(id, { signal }, async (activeSignal) => {
        activeSignal.throwIfAborted();
        checkAccess?.();
        if (bytes.byteLength > (format === "pdf" ? DOCUMENT_LIMIT : IMAGE_LIMIT)) throw limit();
        const { languages, sha256 } = await this.active().catch((error) => {
          if (error instanceof OcrFailure && packErrors.has(error.code))
            throw new OcrFailure("ocr_unavailable", "Локальный комплект OCR недоступен.");
          throw error;
        });
        activeSignal.throwIfAborted();
        const type = format === "pdf" ? "application/pdf" : `image/${format}`;
        if (
          !Number.isSafeInteger(page) ||
          page < 1 ||
          page > (await countPages([bytes], type, activeSignal))
        )
          throw invalid();
        const { createOcrProvider, OCR_MAX_PIXELS } = await import("../materials/ocr/provider.ts");
        activeSignal.throwIfAborted();
        checkAccess?.();
        let png: Uint8Array;
        if (format === "pdf") {
          if (!renderPdf)
            throw new OcrFailure("ocr_unavailable", "Нет локального обработчика страниц PDF.");
          png = await renderPdf(bytes, page, activeSignal);
        } else {
          png = await new Bun.Image(bytes, { maxPixels: OCR_MAX_PIXELS }).png().bytes();
        }
        activeSignal.throwIfAborted();
        checkAccess?.();
        const provider = createOcrProvider({
          enabled: true,
          packPath: this.pack.path,
          trustedSha256: [sha256],
        });
        const { text, lowConfidence } = await provider.recognize(
          { page, png },
          languages,
          activeSignal,
        );
        activeSignal.throwIfAborted();
        return { text, lowConfidence };
      });
  }
  pages(state: ServerState, id: string, source: OcrSource, request: Request) {
    return this.job(id, request, async (signal) => {
      const { save, key } = await this.active();
      await checkSource(state, id, source, signal);
      signal.throwIfAborted();
      return this.store
        .pages(id, source, save)
        .filter((row) => row.key === key(row.revision, row.result.page))
        .map((row) => row.result)
        .sort((a, b) => a.page - b.page);
    });
  }
  async clear(state: ServerState, id: string, source: OcrSource, signal: AbortSignal) {
    await checkSource(state, id, source, signal);
    this.cancel([id]);
    this.store.clear(id, source.origin);
  }
  prepare(state: ServerState, id: string, source: OcrSelection, request: Request) {
    return this.job(id, request, async (signal) => {
      const active = await this.active();
      const { page, revision } = source;
      const key = active.key(revision, page);
      const countKey = `${id}/${JSON.stringify(source.origin)}/${revision}`;
      let count = this.counts.get(countKey);
      const chunks: Buffer[] = [];
      const { type } = await checkSource(state, id, source, signal, count ? undefined : chunks);
      signal.throwIfAborted();
      const cached = this.store.cached(id, source, key, active.save);
      if (cached) return { result: cached };
      if (!count) {
        count = await countPages(chunks, type, signal);
        signal.throwIfAborted();
        if (this.counts.size >= 64) this.counts.clear();
        this.counts.set(countKey, count);
      }
      if (page > count) throw invalid();
      this.cancelTickets(id);
      const ticket = crypto.randomUUID();
      if (this.tickets.size >= 64) throw busy();
      this.tickets.set(ticket, { sessionId: id, source, key, expires: Date.now() + 60000 });
      return { ticket };
    });
  }
  private cancelTickets(id: string) {
    for (const [key, ticket] of this.tickets)
      if (ticket.sessionId === id || ticket.expires <= Date.now()) this.tickets.delete(key);
  }
  recognize(state: ServerState, id: string, ticket: string, request: Request) {
    return this.job(id, request, async (signal) => {
      const task = this.tickets.get(ticket);
      if (!task || task.sessionId !== id || task.expires <= Date.now()) throw expired();
      this.tickets.delete(ticket);
      const { source, key } = task;
      const { page, origin, revision } = source;
      const { sha256, languages, save, key: cacheKey } = await this.active();
      if (key !== cacheKey(revision, page)) throw expired();
      const { createOcrProvider, OCR_MAX_PNG_BYTES } = await import("../materials/ocr/provider.ts");
      const png = await pngBytes(request, signal, OCR_MAX_PNG_BYTES);
      if (createHash("sha256").update(png).digest("hex") !== source.rasterHash) throw invalid();
      await checkSource(state, id, source, signal);
      const provider = createOcrProvider({
        enabled: true,
        packPath: this.pack.path,
        trustedSha256: [sha256],
      });
      const { text, lowConfidence } = await provider.recognize({ page, png }, languages, signal);
      await checkSource(state, id, source, signal);
      signal.throwIfAborted();
      const result = OcrResult.parse({ id: crypto.randomUUID(), page, text, lowConfidence });
      if (!this.store.put(id, { origin, revision, key, result }, save)) throw limit();
      return result;
    });
  }

  /** Идентификаторы оригиналов нужны до подготовки блоков изображений. */
  inputs(id: string, ids: string[]) {
    const { enabled, save } = this.settings();
    const inputs = new Set<string>();
    for (const selected of ids) {
      const page = enabled && this.store.find(id, selected, save);
      if (!page) throw new MaterialStoreError(409, "ocr_expired");
      if (page.origin.kind === "material") inputs.add(page.origin.id);
    }
    return [...inputs];
  }

  /** Единственная точка выдачи в модель. Проверяем заново каждый оригинал, включая черновики. */
  async evidence(state: ServerState, id: string, ids: string[]): Promise<Evidence[]> {
    try {
      const { save, key } = await this.active();
      const signal = AbortSignal.timeout(30000);
      const checked = new Map<string, Awaited<ReturnType<typeof checkSource>>>();
      const pages: Evidence[] = [];
      for (const selected of ids) {
        const item = this.store.find(id, selected, save);
        if (!item?.result.text.trim() || item.key !== key(item.revision, item.result.page))
          throw expired();
        const { origin, revision, result } = item;
        const address = JSON.stringify([origin, revision]);
        const info =
          checked.get(address) ?? (await checkSource(state, id, { origin, revision }, signal));
        checked.set(address, info);
        pages.push({ ...info, origin, revision, result });
      }
      const active = await this.active();
      if (
        pages.some(
          ({ result, revision }) =>
            this.store.find(id, result.id, active.save)?.key !== active.key(revision, result.page),
        )
      )
        throw expired();
      return pages;
    } catch {
      throw new MaterialStoreError(409, "ocr_expired");
    }
  }
}

export function ocrRoutes(app: Hono, state: ServerState) {
  const { ocr } = state;
  const small = bodyLimit({ maxSize: 32768 });
  function route(fn: (c: Context, id: string) => Promise<unknown> | unknown) {
    return async (c: Context) => {
      c.header("Cache-Control", "no-store");
      try {
        return c.json(await fn(c, c.req.param("id") ?? ""));
      } catch (error) {
        if (
          error instanceof OcrFailure ||
          (error instanceof Error && error.name === "OcrError" && "code" in error)
        ) {
          const status = error instanceof OcrFailure ? error.status : 409;
          return c.json({ error: `ocr_${error.code}`, detail: error.message }, status);
        }
        return c.json({ error: "ocr_request", detail: "Не удалось выполнить запрос OCR." }, 400);
      }
    };
  }
  const path = "/sessions/:id/ocr";
  app.get(
    "/ocr",
    route(() => ocr.status()),
  );
  app.post(
    "/ocr/settings",
    small,
    route(async (c) => ocr.change(c.req.raw, OcrSettings.parse(await c.req.json()))),
  );
  app.post(
    "/ocr/pack",
    route((c) => ocr.change(c.req.raw, "install")),
  );
  app.delete(
    "/ocr/pack",
    route((c) => ocr.change(c.req.raw, "remove")),
  );
  app.post(
    `${path}/pages`,
    small,
    route(async (c, id) => ({
      pages: await ocr.pages(state, id, OcrSource.parse(await c.req.json()), c.req.raw),
    })),
  );
  app.post(
    `${path}/clear`,
    small,
    route(async (c, id) => {
      await ocr.clear(state, id, OcrSource.parse(await c.req.json()), c.req.raw.signal);
      return { ok: true };
    }),
  );
  app.post(
    `${path}/prepare`,
    small,
    route(async (c, id) =>
      ocr.prepare(state, id, OcrSelection.parse(await c.req.json()), c.req.raw),
    ),
  );
  app.post(
    `${path}/page/:ticket`,
    route((c, id) => ocr.recognize(state, id, c.req.param("ticket") ?? "", c.req.raw)),
  );
}
