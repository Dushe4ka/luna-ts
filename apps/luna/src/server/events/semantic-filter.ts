import { createHash } from "node:crypto";
import type { EventPreview, EventRule } from "@luna/protocol";
import { AsyncLock, type SessionRuntime } from "../runtime.ts";
import { classifyEvents, type SemanticDecision } from "./semantic.ts";
import { classifyText, implicitAccount } from "./semantic-model.ts";
import { type EventItem, EventProblem, type Observation } from "./types.ts";

function hash(...values: string[]) {
  const h = createHash("sha256");
  for (const value of values) h.update(String(value.length)).update(":").update(value);
  return h.digest("hex");
}

export function semanticRoute(runtime: SessionRuntime) {
  const cfg = runtime.config();
  return hash(
    runtime.routeKey(cfg),
    runtime.binding()?.reviewId ?? implicitAccount(runtime, cfg),
    cfg.access,
    String(cfg.offline),
  );
}

interface Options {
  rule: EventRule;
  runtime: SessionRuntime;
  observation: Observation;
  signal: AbortSignal;
  seen: string[];
  verify: () => void;
}

function example(item: EventItem, summary: string) {
  const label = (item.path ?? item.label)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 512)
    .toWellFormed();
  const source = [label, item.url].filter(Boolean).join(" — ");
  return summary === label ? source : `${summary}\n${source}`;
}

/** На слабом локальном сервере одновременно работает только один фильтр.
 * Отдельная блокировка не мешает диалогу. Сырые документы не кэшируются. */
export class SemanticFilter {
  private readonly lock = new AsyncLock();
  private readonly cache = new Map<string, { expires: number; decisions: SemanticDecision[] }>();

  clear() {
    this.cache.clear();
  }

  async check({ rule, runtime, observation, signal, seen, verify }: Options) {
    if (rule.condition.type !== "semantic") throw new EventProblem("Проверьте тип условия.");
    const { text } = rule.condition;
    const { items } = observation;
    const posts = rule.source.type === "web" && rule.source.mode === "posts";
    const known = new Set(seen);
    const hashes: string[] = [];
    const fingerprints: string[] = [];
    let skipped = 0;
    const candidates = items.filter((item) => {
      // Для файлов и сигналов одинаковый текст может означать разные задания.
      if (!posts) return true;
      const fingerprint = hash("post", item.label, item.text ?? "");
      if (known.has(fingerprint)) return false;
      known.add(fingerprint);
      fingerprints.push(fingerprint);
      return true;
    });
    const examples: string[] = [];
    const matchedFiles: EventItem[] = [];
    if (candidates.length) {
      if (candidates.length > 5)
        throw new EventProblem("Слишком много событий для одной проверки.");
      // Поставщик и учётная запись фиксируются до общей очереди, а не только у лимитера.
      const recipient = semanticRoute(runtime);
      const decisions = await this.lock.run(async () => {
        signal.throwIfAborted();
        verify();
        if (recipient !== semanticRoute(runtime))
          throw new EventProblem("Настройки чата изменились. Повторите проверку.");
        const key = hash(
          runtime.workdir,
          runtime.id,
          recipient,
          JSON.stringify(rule),
          ...candidates.map((item) =>
            hash(item.id, item.label, item.text ?? "", item.url ?? "", String(item.removed)),
          ),
        );
        const cached = this.cache.get(key);
        if (cached && cached.expires > Date.now()) return cached.decisions;
        const results = await classifyEvents(text, candidates, (system, prompt) =>
          classifyText(runtime, system, prompt, signal, verify),
        );
        signal.throwIfAborted();
        verify();
        if (recipient !== semanticRoute(runtime))
          throw new EventProblem("Настройки чата изменились. Повторите проверку.");
        // Повтор пробы, сбой диска или занятый чат не должны повторно тратить токены.
        if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value ?? "");
        this.cache.set(key, { expires: Date.now() + 300_000, decisions: results });
        return results;
      });
      for (const [i, decision] of decisions.entries()) {
        const item = candidates[i];
        if (!decision.match && decision.skipped) {
          skipped++;
          continue;
        }
        const fingerprint = fingerprints[i];
        if (fingerprint) hashes.push(fingerprint);
        if (!decision.match || !item) continue;
        if (posts) {
          const event = hash(
            "story",
            decision.key
              .normalize("NFKC")
              .toLowerCase()
              .replace(/[^\p{L}\p{N}]+/gu, " ")
              .trim(),
          );
          if (known.has(event)) continue;
          known.add(event);
          hashes.push(event);
        }
        if (item.path) matchedFiles.push({ id: item.id, label: item.label, path: item.path });
        examples.push(example(item, decision.summary));
      }
    }
    const detail = examples.length
      ? `Подходит по смыслу — ${examples.length} из ${items.length}.`
      : skipped === candidates.length && skipped > 0
        ? "Нет данных для проверки по смыслу."
        : "Новых совпадений по смыслу нет.";
    const omitted = skipped
      ? `Пропущено без передачи модели — ${skipped}. Возможны секреты или нет доступного текста.`
      : "";
    const result: EventPreview = {
      status: examples.length ? "match" : "skip",
      detail: [detail, omitted, observation.detail].filter(Boolean).join(" "),
      examples,
    };
    return { result, hashes, matchedFiles };
  }
}
