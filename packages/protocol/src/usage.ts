import { z } from "zod";

const count = z.number().int().nonnegative().default(0);

/**
 * Токены запроса, хода или сессии. `input` — весь промпт вместе с кэшем;
 * `cache_read`/`cache_write` — его части из кэша провайдера; `reasoning` — часть `output`.
 */
export const Usage = z.object({
  input: count,
  output: count,
  cache_read: count,
  cache_write: count,
  reasoning: count,
});
export type Usage = z.output<typeof Usage>;

export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
});

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    reasoning: a.reasoning + b.reasoning,
  };
}

export const totalTokens = (u: Usage): number => u.input + u.output;
