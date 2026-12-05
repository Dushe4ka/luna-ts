/**
 * Кэш цен моделей из открытого каталога OpenRouter (`luna models update`).
 *
 * Один GET без ключа → цены за токен переводятся в цены за миллион (как в `models.toml`) →
 * `models-cache.json` в каталоге настроек с датой загрузки. Каталог (`lookup`) берёт цены в
 * порядке: `[model.pricing]` пользователя → этот кэш → встроенный `models.toml`. Сам кэш
 * никогда не обновляется при старте — только командой.
 */
import { join } from "node:path";
import { z } from "zod";
import { readCappedStrict } from "../context.ts";
import { LunaError } from "../errors.ts";
import type { FetchLike } from "../providers/sse.ts";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const PRICING_CACHE_FILE = "models-cache.json";
/** Ответ больше — не каталог моделей (чтение ограничено и при потоке). */
export const MAX_PRICING_ANSWER = 20 * 1024 * 1024;
/** Кэш длиннее этого (в символах) не читается: настоящий — сотни килобайт. */
const MAX_CACHE_CHARS = 1_000_000;
export const PRICING_FETCH_TIMEOUT_MS = 30_000;
/** Кэш старше месяца — цены, возможно, устарели. */
export const PRICING_STALE_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_VERSION = 1;
const PER_MILLION = 1_000_000;

/** Цены одной модели, USD за миллион токенов. */
export interface CachedPrice {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export interface PricingCache {
  /** ISO-время загрузки. */
  fetchedAt: string;
  /** id OpenRouter (`provider/model`) → цены. */
  models: Record<string, CachedPrice>;
}

/** Цена за токен (строка или число) → за миллион; нечисловая или отрицательная — `null`. */
function perMillion(raw: unknown): number | null {
  let value: number;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && raw.trim() !== "") value = Number(raw);
  else return null;
  if (!Number.isFinite(value) || value < 0) return null;
  // 0.000003 * 1e6 = 3.0000000000000004: округляем шум двоичной дроби
  return Number((value * PER_MILLION).toPrecision(12));
}

const Answer = z.object({ data: z.array(z.unknown()) });
const Item = z.object({ id: z.string().min(1), pricing: z.record(z.string(), z.unknown()) });

/**
 * Разобрать ответ `GET /api/v1/models`. Модели без числовых неотрицательных `prompt` и
 * `completion` пропускаются; необязательные цены кэша — так же поштучно. Ответ не той формы
 * или без единой цены — `LunaError` (старый кэш тогда не трогается).
 */
export function parseOpenRouterModels(json: unknown): Record<string, CachedPrice> {
  const answer = Answer.safeParse(json);
  if (!answer.success) throw new LunaError("unexpected answer from OpenRouter: no model list");
  const models: Record<string, CachedPrice> = {};
  for (const raw of answer.data.data) {
    const item = Item.safeParse(raw);
    if (!item.success) continue;
    const { id, pricing } = item.data;
    const input = perMillion(pricing.prompt);
    const output = perMillion(pricing.completion);
    if (input === null || output === null) continue;
    const price: CachedPrice = { input, output };
    const read = perMillion(pricing.input_cache_read);
    const write = perMillion(pricing.input_cache_write);
    if (read !== null) price.cache_read = read;
    if (write !== null) price.cache_write = write;
    models[id] = price;
  }
  if (Object.keys(models).length === 0) {
    throw new LunaError("unexpected answer from OpenRouter: no usable prices");
  }
  return models;
}

/** Тело ответа не больше `limit` байт; больше — `LunaError` (поток обрывается сразу). */
async function readBounded(response: Response, limit: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new LunaError(`answer from OpenRouter is too large (over ${limit} bytes)`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export interface FetchPricesOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => Date;
}

const nativeFetch: FetchLike = (url, init) => fetch(url, init);

/**
 * Загрузить цены из каталога OpenRouter: один GET без ключа, без переадресаций, с таймаутом.
 * Прокси из окружения `fetch` использует сам (адрес внешний). Любой сбой — `LunaError`.
 */
export async function fetchOpenRouterPrices(opts: FetchPricesOptions = {}): Promise<PricingCache> {
  const fetchFn = opts.fetch ?? nativeFetch;
  let response: Response;
  try {
    response = await fetchFn(OPENROUTER_MODELS_URL, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? PRICING_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new LunaError(`could not reach OpenRouter: ${reason}`);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new LunaError(`OpenRouter answered HTTP ${response.status}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(await readBounded(response, MAX_PRICING_ANSWER));
  } catch (err) {
    if (err instanceof LunaError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new LunaError(`unexpected answer from OpenRouter: ${reason}`);
  }
  const models = parseOpenRouterModels(json);
  return { fetchedAt: (opts.now?.() ?? new Date()).toISOString(), models };
}

/** Текст файла кэша (JSON с отступами, `\n` в конце). */
export function serializePricingCache(cache: PricingCache): string {
  const file = {
    version: CACHE_VERSION,
    source: OPENROUTER_MODELS_URL,
    fetched_at: cache.fetchedAt,
    models: cache.models,
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const Price = z.number().nonnegative();
const CachedEntry = z.object({
  input: Price,
  output: Price,
  cache_read: Price.optional(),
  cache_write: Price.optional(),
});
const CacheFile = z.object({
  fetched_at: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
  models: z.record(z.string(), z.unknown()),
});

/**
 * Кэш цен из `configDir` или `null`: нет файла, он не обычный, слишком большой или
 * повреждён — молча, тогда работают цены `models.toml`. Плохие записи отбрасываются поштучно.
 */
export function loadPricingCache(configDir: string): PricingCache | null {
  let text: string;
  try {
    text = readCappedStrict(join(configDir, PRICING_CACHE_FILE), MAX_CACHE_CHARS);
  } catch {
    return null;
  }
  let parsed: z.output<typeof CacheFile>;
  try {
    const file = CacheFile.safeParse(JSON.parse(text));
    if (!file.success) return null;
    parsed = file.data;
  } catch {
    return null;
  }
  const models: Record<string, CachedPrice> = {};
  for (const [id, raw] of Object.entries(parsed.models)) {
    const entry = CachedEntry.safeParse(raw);
    if (!entry.success) continue;
    const { input, output, cache_read, cache_write } = entry.data;
    const price: CachedPrice = { input, output };
    if (cache_read !== undefined) price.cache_read = cache_read;
    if (cache_write !== undefined) price.cache_write = cache_write;
    models[id] = price;
  }
  return { fetchedAt: parsed.fetched_at, models };
}

/** Кэш старше {@link PRICING_STALE_MS}. */
export function isPricingCacheStale(cache: PricingCache, now: Date = new Date()): boolean {
  return now.getTime() - Date.parse(cache.fetchedAt) > PRICING_STALE_MS;
}

/** Несколько моделей OpenRouter с одним именем — сопоставление не выбирает ни одну. */
const AMBIGUOUS = Symbol("ambiguous");
type Slot = CachedPrice | typeof AMBIGUOUS;

interface PriceIndex {
  exact: Map<string, CachedPrice>;
  full: Map<string, Slot>;
  name: Map<string, Slot>;
}

/**
 * Нормализация имени: регистр, точка версии = дефис (`claude-sonnet-4.5` OpenRouter и
 * `claude-sonnet-4-5` Anthropic), дата снимка в конце (`-20250514`, `-2025-05-14`) убирается.
 */
function norm(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replaceAll(".", "-")
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

const nameOf = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

function put(map: Map<string, Slot>, key: string, price: CachedPrice): void {
  map.set(key, map.has(key) ? AMBIGUOUS : price);
}

const indexes = new WeakMap<PricingCache, PriceIndex>();

function indexOf(cache: PricingCache): PriceIndex {
  let index = indexes.get(cache);
  if (index === undefined) {
    index = { exact: new Map(), full: new Map(), name: new Map() };
    for (const [id, price] of Object.entries(cache.models)) {
      index.exact.set(id.toLowerCase(), price);
      put(index.full, norm(id), price);
      put(index.name, norm(nameOf(id)), price);
    }
    indexes.set(cache, index);
  }
  return index;
}

const usable = (slot: Slot | undefined): CachedPrice | null =>
  slot === undefined || slot === AMBIGUOUS ? null : slot;

/**
 * Цены модели Luna из кэша OpenRouter или `null`. Порядок, первое совпадение побеждает:
 * 1. id модели совпадает с id OpenRouter целиком (без учёта регистра) — провайдер openrouter;
 * 2. нормализованный id целиком — с нормализованным id OpenRouter;
 * 3. нормализованная часть id после последнего `/` — с такой же частью id OpenRouter
 *    (`claude-sonnet-4-5-20250929` → `anthropic/claude-sonnet-4.5`);
 * 4. то же для ключа каталога `models.toml`, выбранного для модели (`catalogKey`).
 * Имя, которое встречается у нескольких провайдеров OpenRouter, в шагах 2–4 неоднозначно и
 * не сопоставляется; `:free` и другие варианты — часть имени, совпадают только сами с собой.
 */
export function matchCachedPrice(
  cache: PricingCache,
  model: string,
  catalogKey: string | null,
): CachedPrice | null {
  const index = indexOf(cache);
  const byId = (id: string): CachedPrice | null =>
    index.exact.get(id.trim().toLowerCase()) ??
    usable(index.full.get(norm(id))) ??
    usable(index.name.get(norm(nameOf(id))));
  return byId(model) ?? (catalogKey === null ? null : byId(catalogKey));
}
