import type { Usage } from "@luna/protocol";
import { z } from "zod";
import packaged from "./models.toml";
import { matchCachedPrice, type PricingCache } from "./pricing-cache.ts";

export const DEFAULT_WINDOW = 128_000;

/** Откуда цены: `[model.pricing]` пользователя, кэш OpenRouter или встроенный `models.toml`. */
export type PriceSource = "override" | "cache" | "catalog";

export interface ModelInfo {
  key: string;
  contextWindow: number;
  maxOutput: number | null;
  /** USD за миллион токенов. */
  inputPrice: number | null;
  outputPrice: number | null;
  cacheReadPrice: number | null;
  cacheWritePrice: number | null;
  vision: boolean;
  reasoning: boolean;
  /** `null` — цен нет. */
  priceSource: PriceSource | null;
}

export type CatalogEntries = Record<string, Record<string, unknown>>;

const Entry = z.object({
  window: z.number().int().positive().optional(),
  max_output: z.number().int().positive().optional(),
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
  vision: z.boolean().optional(),
  reasoning: z.boolean().optional(),
});
type Entry = z.output<typeof Entry>;

/** Встроенный каталог проверяется при загрузке: опечатка в models.toml — ошибка сразу. */
const PACKAGED: Record<string, Entry> = z
  .object({ models: z.record(z.string(), Entry) })
  .parse(packaged).models;

/** Пользовательская запись: неверные поля отбрасываются, а не роняют Luna. */
function looseEntry(raw: Record<string, unknown>): Entry {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(Entry.shape)) {
    const parsed = schema.safeParse(raw[key]);
    if (parsed.success && parsed.data !== undefined) out[key] = parsed.data;
  }
  return out as Entry;
}

function best<T>(entries: Record<string, T>, model: string): [string, T] | null {
  const needle = model.toLowerCase();
  let hit: [string, T] | null = null;
  for (const [key, value] of Object.entries(entries)) {
    if (needle.includes(key.toLowerCase()) && (!hit || key.length > hit[0].length))
      hit = [key, value];
  }
  return hit;
}

function info(key: string, e: Entry, source: PriceSource): ModelInfo {
  const priced = e.input !== undefined && e.output !== undefined;
  return {
    key,
    contextWindow: e.window ?? DEFAULT_WINDOW,
    maxOutput: e.max_output ?? null,
    inputPrice: e.input ?? null,
    outputPrice: e.output ?? null,
    cacheReadPrice: e.cache_read ?? null,
    cacheWritePrice: e.cache_write ?? null,
    vision: e.vision ?? false,
    reasoning: e.reasoning ?? false,
    priceSource: priced ? source : null,
  };
}

function stripUndefined(e: Entry): Entry {
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Entry;
}

/**
 * Лучшая запись каталога для модели. Цены: overrides пользователя → кэш OpenRouter `cache`
 * (`luna models update`, только для провайдера `provider` по правилам `matchCachedPrice`) →
 * встроенная таблица; окно и возможности — из overrides, иначе из встроенной таблицы.
 */
export function lookup(
  model: string,
  overrides: CatalogEntries = {},
  cache: PricingCache | null = null,
  provider: string | null = null,
): ModelInfo {
  const own = best(overrides, model);
  const hit = best(PACKAGED, model);
  if (own) {
    const mine = looseEntry(own[1]);
    // Окно и возможности подставляются из встроенной записи, цены — только из своей.
    const base: Entry = {};
    if (hit) {
      const { window, max_output, vision, reasoning } = hit[1];
      Object.assign(base, { window, max_output, vision, reasoning });
    }
    return info(own[0], { ...stripUndefined(base), ...mine }, "override");
  }
  const cached =
    cache === null ? null : matchCachedPrice(cache, provider, model, hit ? hit[0] : null);
  if (cached) {
    // все четыре цены — из кэша: цены кэша промпта другой модели к ним не подмешиваются
    const entry: Entry = {};
    if (hit) {
      const { window, max_output, vision, reasoning } = hit[1];
      Object.assign(entry, stripUndefined({ window, max_output, vision, reasoning }));
    }
    Object.assign(entry, cached);
    return info(hit ? hit[0] : model, entry, "cache");
  }
  if (hit) return info(hit[0], hit[1], "catalog");
  return info(model, {}, "catalog");
}

/** Стоимость usage в USD или null, если цены модели неизвестны. */
export function cost(usage: Usage, model: ModelInfo): number | null {
  if (model.inputPrice === null || model.outputPrice === null) return null;
  const cacheRead = model.cacheReadPrice ?? model.inputPrice;
  const cacheWrite = model.cacheWritePrice ?? model.inputPrice;
  const fresh = Math.max(0, usage.input - usage.cache_read - usage.cache_write);
  return (
    (fresh * model.inputPrice +
      usage.cache_read * cacheRead +
      usage.cache_write * cacheWrite +
      usage.output * model.outputPrice) /
    1_000_000
  );
}
