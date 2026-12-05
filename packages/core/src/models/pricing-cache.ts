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
export const MAX_CACHE_CHARS = 1_000_000;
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

/** Десятичная запись с необязательной экспонентой: без знака, `0x`, `Infinity`, пробелов. */
const DECIMAL = /^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;

/** Цена за токен (строка или число) → за миллион; нечисловая или отрицательная — `null`. */
function perMillion(raw: unknown): number | null {
  let value: number;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && DECIMAL.test(raw)) value = Number(raw);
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

/**
 * Текст файла кэша (JSON с отступами, `\n` в конце). Длиннее того, что прочитает
 * {@link loadPricingCache}, — `LunaError`: такой кэш не записывается (старый остаётся).
 */
export function serializePricingCache(cache: PricingCache): string {
  const file = {
    version: CACHE_VERSION,
    source: OPENROUTER_MODELS_URL,
    fetched_at: cache.fetchedAt,
    models: cache.models,
  };
  const text = `${JSON.stringify(file, null, 2)}\n`;
  // длина в UTF-16 не меньше длины в кодовых точках, которую ограничивает чтение
  if (text.length > MAX_CACHE_CHARS) {
    throw new LunaError(
      `the price cache would be too large (${text.length} characters, limit ${MAX_CACHE_CHARS})`,
    );
  }
  return text;
}

const Price = z.number().nonnegative();
const CachedEntry = z.object({
  input: Price,
  output: Price,
  cache_read: Price.optional(),
  cache_write: Price.optional(),
});
/** Только то, что пишет `toISOString()`: `2026-12-05T10:00:00.000Z`. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Допуск расхождения часов: дата загрузки позже «сейчас» больше чем на сутки — кэш не наш. */
const FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/** Время загрузки из файла кэша или `null`: не строгий ISO, несуществующая дата. */
function parseFetchedAt(raw: string): Date | null {
  if (!ISO_UTC.test(raw)) return null;
  const date = new Date(raw);
  // `2026-02-30T…` Date молча переносит на март: такая дата не та, что записана
  return Number.isNaN(date.getTime()) || date.toISOString() !== raw ? null : date;
}

const CacheFile = z.object({
  fetched_at: z.string(),
  models: z.record(z.string(), z.unknown()),
});

/**
 * Кэш цен из `configDir` или `null`: нет файла, он не обычный, слишком большой или
 * повреждён — молча, тогда работают цены `models.toml`. Дата загрузки не в строгом ISO или
 * позже `now` больше чем на сутки — кэш тоже не используется. Плохие записи отбрасываются
 * поштучно.
 */
export function loadPricingCache(configDir: string, now: Date = new Date()): PricingCache | null {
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
  const fetched = parseFetchedAt(parsed.fetched_at);
  if (fetched === null || fetched.getTime() - now.getTime() > FUTURE_SKEW_MS) return null;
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
  return { fetchedAt: fetched.toISOString(), models };
}

/** Кэш старше {@link PRICING_STALE_MS}. */
export function isPricingCacheStale(cache: PricingCache, now: Date = new Date()): boolean {
  const fetched = Date.parse(cache.fetchedAt);
  // непонятная дата — как устаревший кэш (загруженный кэш такой не бывает)
  return Number.isNaN(fetched) || now.getTime() - fetched > PRICING_STALE_MS;
}

/** День загрузки кэша `YYYY-MM-DD` (UTC). */
export function pricingCacheDay(cache: PricingCache): string {
  const fetched = new Date(cache.fetchedAt);
  return Number.isNaN(fetched.getTime()) ? "unknown date" : fetched.toISOString().slice(0, 10);
}

/**
 * Ключ провайдера Luna → префикс вендора в id OpenRouter. Цена из кэша берётся только у
 * модели того же вендора: прямой API вендора стоит столько же, сколько его маршрут на
 * OpenRouter. Провайдер `openrouter` сопоставляется по полному id. Остальные (ollama, groq,
 * together, fireworks, cerebras, gigachat, yandex, свои и проектные) кэш не используют: у
 * хостера своя цена за ту же модель.
 */
export const OPENROUTER_VENDORS: Readonly<Record<string, string>> = Object.freeze({
  anthropic: "anthropic",
  openai: "openai",
  openai_chat: "openai",
  google: "google",
  deepseek: "deepseek",
  mistral: "mistralai",
  xai: "x-ai",
  perplexity: "perplexity",
});

const OPENROUTER = "openrouter";

/** Несколько моделей вендора с одним именем — сопоставление не выбирает ни одну. */
const AMBIGUOUS = Symbol("ambiguous");
type Slot = CachedPrice | typeof AMBIGUOUS;

/** Модели одного вендора по имени (часть id после `/`). */
interface VendorIndex {
  /** Имя в нижнем регистре. */
  exact: Map<string, CachedPrice>;
  /** Точка версии = дефис: `claude-sonnet-4.5` ≡ `claude-sonnet-4-5`. */
  dotted: Map<string, Slot>;
  /** Без даты снимка: недатированное имя главнее датированных. */
  undated: Map<string, { plain: CachedPrice | null; dated: Slot | null }>;
}

interface PriceIndex {
  /** Полный id в нижнем регистре. */
  full: Map<string, CachedPrice>;
  vendors: Map<string, VendorIndex>;
}

const DATE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** Регистр и точка версии: `Claude-Sonnet-4.5` → `claude-sonnet-4-5`. */
const dotted = (name: string): string => name.trim().toLowerCase().replaceAll(".", "-");

function put(map: Map<string, Slot>, key: string, price: CachedPrice): void {
  map.set(key, map.has(key) ? AMBIGUOUS : price);
}

const indexes = new WeakMap<PricingCache, PriceIndex>();

function indexOf(cache: PricingCache): PriceIndex {
  let index = indexes.get(cache);
  if (index !== undefined) return index;
  index = { full: new Map(), vendors: new Map() };
  for (const [id, price] of Object.entries(cache.models)) {
    const lower = id.toLowerCase();
    index.full.set(lower, price);
    const slash = lower.indexOf("/");
    if (slash <= 0) continue;
    const vendor = lower.slice(0, slash);
    const name = lower.slice(slash + 1);
    let v = index.vendors.get(vendor);
    if (v === undefined) {
      v = { exact: new Map(), dotted: new Map(), undated: new Map() };
      index.vendors.set(vendor, v);
    }
    v.exact.set(name, price);
    const dots = dotted(name);
    put(v.dotted, dots, price);
    const base = dots.replace(DATE_SUFFIX, "");
    const slot = v.undated.get(base) ?? { plain: null, dated: null };
    if (base === dots) slot.plain = price;
    else slot.dated = slot.dated === null ? price : AMBIGUOUS;
    v.undated.set(base, slot);
  }
  indexes.set(cache, index);
  return index;
}

const usable = (slot: Slot | null | undefined): CachedPrice | null =>
  slot === undefined || slot === null || slot === AMBIGUOUS ? null : slot;

/** Имя модели среди моделей вендора: точное → с точками как дефисами → без даты снимка. */
function byName(v: VendorIndex, id: string): CachedPrice | null {
  const name = id
    .slice(id.lastIndexOf("/") + 1)
    .trim()
    .toLowerCase();
  const exact = v.exact.get(name);
  if (exact !== undefined) return exact;
  const dots = dotted(name);
  const hit = usable(v.dotted.get(dots));
  if (hit !== null) return hit;
  const slot = v.undated.get(dots.replace(DATE_SUFFIX, ""));
  if (slot === undefined) return null;
  // `gpt-4o-2024-11-20` при `gpt-4o` и `gpt-4o-2024-05-13` — цена недатированного `gpt-4o`
  return slot.plain ?? usable(slot.dated);
}

/**
 * Цены модели из кэша OpenRouter для провайдера Luna `provider`, иначе `null`:
 * - `openrouter` — id модели совпадает с id OpenRouter целиком (без учёта регистра);
 * - провайдер из {@link OPENROUTER_VENDORS} — только модели его вендора: имя (часть после
 *   последнего `/`) точно, затем с точкой версии как дефисом, затем без даты снимка
 *   (`claude-sonnet-4-5-20250929` → `anthropic/claude-sonnet-4.5`); не нашлось — то же для
 *   ключа `models.toml`, выбранного для модели (`catalogKey`);
 * - любой другой провайдер (или `null`) — кэш не используется.
 * `:free` и другие варианты — часть имени и совпадают только сами с собой.
 */
export function matchCachedPrice(
  cache: PricingCache,
  provider: string | null,
  model: string,
  catalogKey: string | null,
): CachedPrice | null {
  if (provider === null) return null;
  const index = indexOf(cache);
  if (provider === OPENROUTER) return index.full.get(model.trim().toLowerCase()) ?? null;
  const vendor = Object.hasOwn(OPENROUTER_VENDORS, provider)
    ? OPENROUTER_VENDORS[provider]
    : undefined;
  const v = vendor === undefined ? undefined : index.vendors.get(vendor);
  if (v === undefined) return null;
  return byName(v, model) ?? (catalogKey === null ? null : byName(v, catalogKey));
}
