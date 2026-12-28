import type { EventLog, SessionInfo } from "@luna/core";
import {
  EventPreview,
  type EventRule,
  type PlannerSignal,
  type ScheduledTask,
} from "@luna/protocol";
import type { ServerState } from "../app.ts";
import {
  acceptObservation,
  automationInbox,
  emitAutomation,
  observationRule,
  type SourceRef,
} from "../automation/sources.ts";
import type { SessionRuntime } from "../runtime.ts";
import { evaluateEvents } from "./conditions.ts";
import { observe, verifyObservation } from "./observe.ts";
import { SemanticFilter, semanticRoute } from "./semantic-filter.ts";
import { EventProblem, type Observation } from "./types.ts";

/** Сохраняем сводку, пути для сверки прав и идентификаторы обработанной партии сигналов. */
function restore(
  data: string,
  signals: boolean,
): {
  result: EventPreview;
  observation: Observation;
  hashes: string[];
} {
  const { result, cursor, paths, hashes = [], ids = [] } = JSON.parse(data);
  if (
    result?.status !== "match" ||
    typeof cursor !== "string" ||
    !Array.isArray(paths) ||
    paths.length > 5 ||
    !paths.every((p) => typeof p === "string") ||
    !Array.isArray(ids) ||
    (signals ? ids.length < 1 || ids.length > 5 : ids.length > 0) ||
    !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128) ||
    !Array.isArray(hashes) ||
    hashes.length > 10 ||
    !hashes.every((h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))
  )
    throw new EventProblem("Сохранённое событие повреждено.");
  return {
    hashes,
    result: EventPreview.parse(result),
    observation: {
      cursor,
      items: signals
        ? ids.map((id: string) => ({ id, label: "" }))
        : paths.map((path: string) => ({ id: path, label: path, path })),
    },
  };
}

interface Outcome {
  result: EventPreview;
  /** Фиксировать снимок только после повторной проверки доступа и перед действием. */
  commit: () => void;
}

export function problem(error: unknown): string {
  return error instanceof EventProblem
    ? error.message
    : "Не удалось проверить источник. Проверьте доступ и формат данных.";
}

/** Разделяем работу планировщика и пробу. Долгий запрос не блокирует чат. */
export class EventWatcher {
  private readonly semantic = new SemanticFilter();
  private readonly scans = new Set<AbortController>();
  private readonly failures = new Map<string, { message: string; count: number }>();
  private previews = 0;

  stop() {
    for (const controller of this.scans) controller.abort();
    this.failures.clear();
    this.semantic.clear();
  }

  clear(id: string) {
    this.failures.delete(id);
  }

  emitAutomation(log: EventLog, id: string, event: PlannerSignal, now: number) {
    return emitAutomation(log, id, event, now);
  }

  /** Вызывается на сроке источника и при сверке после пропущенной подсказки ОС. */
  async pollAutomation(
    state: ServerState,
    runtime: SessionRuntime,
    ref: SourceRef,
    now: number,
    authorize: (ref: SourceRef) => boolean,
  ) {
    const { type } = ref.trigger;
    const info = state.log.info(ref.sessionId);
    if (!info || runtime.id !== info.id || !authorize(ref) || state.reviewing.has(info.workdir))
      throw new EventProblem("Источник недоступен.");
    if (type !== "file" && type !== "table" && type !== "web" && type !== "rss")
      throw new EventProblem("Этот источник не поддерживает опрос.");
    const rule = observationRule(state.log, ref);
    const inbox = automationInbox(state.log);
    const before = inbox.position(ref);
    const pending = inbox.pending(ref);
    if (pending) {
      const observation: Observation = {
        cursor: before.cursor ?? "",
        items: pending.items.map(({ id, fields }) => ({
          id,
          label: typeof fields.title === "string" ? fields.title : "",
          ...(typeof fields.path === "string" ? { path: fields.path } : {}),
          ...(typeof fields.url === "string" ? { url: fields.url } : {}),
          ...(fields.removed === true ? { removed: true } : {}),
        })),
      };
      verifyObservation(state, info, runtime, rule, observation);
      return { runs: inbox.drain(pending.batchId), result: evaluateEvents(rule, observation) };
    }
    if (before.openBatch) throw new EventProblem("Сначала завершите предыдущий снимок.");
    const cursor = before.generation === ref.generation ? before.cursor : undefined;
    const controller = new AbortController();
    this.scans.add(controller);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
      const observation = await observe(
        state,
        info,
        runtime,
        rule,
        cursor,
        false,
        signal,
        now,
        undefined,
        type,
      );
      signal.throwIfAborted();
      if (!authorize(ref) || state.reviewing.has(info.workdir))
        throw new EventProblem("Доступ к источнику изменился.");
      verifyObservation(state, info, runtime, rule, observation);
      const runs = acceptObservation(state.log, ref, before.revision, observation, now);
      return { runs, result: evaluateEvents(rule, observation) };
    } finally {
      this.scans.delete(controller);
    }
  }

  async preview(
    state: ServerState,
    info: SessionInfo,
    runtime: SessionRuntime,
    rule: EventRule,
    signal: AbortSignal,
  ): Promise<EventPreview> {
    if (this.previews >= 3) throw new EventProblem("Дождитесь завершения предыдущей проверки.");
    this.previews++;
    const controller = new AbortController();
    this.scans.add(controller);
    try {
      const route = rule.condition.type === "semantic" ? semanticRoute(runtime) : undefined;
      const observation = await observe(
        state,
        info,
        runtime,
        rule,
        undefined,
        true,
        AbortSignal.any([signal, controller.signal, AbortSignal.timeout(20_000)]),
        Date.now(),
      );
      if (route && observation.items.length) {
        const { result } = await this.semantic.check({
          rule,
          runtime,
          observation,
          seen: [],
          signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(60_000)]),
          verify: () => {
            verifyObservation(state, info, runtime, rule, observation);
            state.planner.checkPreviewAccess(state, info, runtime, rule);
            if (
              route !== semanticRoute(runtime) ||
              !state.runtimes.store.matchesSchedule(runtime.state) ||
              state.reviewing.has(info.workdir)
            )
              throw new EventProblem("Настройки чата изменились. Повторите пробу.");
          },
        });
        return result;
      }
      const result = evaluateEvents(rule, observation);
      if (rule.source.type === "signal") {
        result.detail =
          "После включения отправьте запрос с авторизацией сервера Luna. Для каждого нового события задайте уникальный id.";
        result.examples = [
          `POST /sessions/${encodeURIComponent(info.id)}/schedules/emit`,
          JSON.stringify({ name: rule.source.name, id: "event-1", text: "Текст события" }),
        ];
        // Не включаем непроверенный текст в пример команды для терминала.
        if (
          /^[a-zA-Z0-9_-]+$/.test(info.id) &&
          /^[\p{L}\p{N}_.][\p{L}\p{N}_. -]*$/u.test(rule.source.name)
        )
          result.examples.push(
            `luna emit --session ${info.id} --name "${rule.source.name}" --id event-1 --text "Текст события"`,
          );
      }
      return result;
    } finally {
      this.previews--;
      this.scans.delete(controller);
    }
  }

  /** Одинаковая проблема не должна каждую минуту вытеснять историю полезных запусков. */
  backoff(state: ServerState, task: ScheduledTask, runId: string, message: string, now: number) {
    if (task.rule.type !== "event") return false;
    const previous = this.failures.get(task.id);
    const count = previous?.message === message ? previous.count + 1 : 1;
    if (this.failures.size >= 512) this.failures.delete(this.failures.keys().next().value ?? "");
    this.failures.set(task.id, { message, count });
    const delay = task.rule.source.type === "signal" ? 60 : task.rule.intervalSeconds;
    const wait = Math.max(delay, Math.min(3600, delay * 2 ** Math.min(8, count)));
    if (task.state === "active")
      state.log.planner().postposeEvent(task.id, runId, now + wait * 1000);
    return count > 1;
  }

  async poll(
    state: ServerState,
    info: SessionInfo,
    runtime: SessionRuntime,
    task: ScheduledTask,
    runId: string,
    now: number,
  ): Promise<Outcome> {
    const { rule } = task;
    if (rule.type !== "event") throw new EventProblem("Задача изменилась.");
    const store = state.log.planner();
    const signals = rule.source.type === "signal";
    const stage = !signals || rule.condition.type === "semantic";
    const saved = stage ? store.eventRecord(task.id) : null;
    const cursor = saved?.cursor;
    const controller = new AbortController();
    this.scans.add(controller);
    try {
      const pending = saved?.pending ? restore(saved.pending, signals) : undefined;
      const observation =
        pending?.observation ??
        (await observe(
          state,
          info,
          runtime,
          rule,
          cursor,
          false,
          AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
          now,
          task.id,
        ));
      const evaluated =
        !pending && rule.condition.type === "semantic" && observation.items.length
          ? await this.semantic.check({
              rule,
              runtime,
              observation,
              seen: rule.source.type === "web" ? store.semanticSeen(task.id) : [],
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
              verify: () => {
                verifyObservation(state, info, runtime, rule, observation);
                if (
                  state.reviewing.has(info.workdir) ||
                  !state.planner.validContext(state, runtime, task)
                )
                  throw new EventProblem("Проверьте профиль и разрешения задачи.");
              },
            })
          : undefined;
      const result = pending?.result ?? evaluated?.result ?? evaluateEvents(rule, observation);
      const hashes = pending?.hashes ?? evaluated?.hashes ?? [];
      // Снимок и квитанции охватывают всю партию, права на сводку зависят от совпадений.
      const delivery =
        evaluated && rule.source.type === "file"
          ? { ...observation, items: evaluated.matchedFiles }
          : observation;
      if (stage && result.status === "match") {
        if (pending) verifyObservation(state, info, runtime, rule, delivery);
        else {
          const paths = delivery.items.flatMap((item) => (item.path ? [item.path] : []));
          const ids = signals ? observation.items.map((item) => item.id) : undefined;
          if (
            !store.stageEvent(
              task.id,
              runId,
              JSON.stringify({ result, cursor: observation.cursor, paths, hashes, ids }),
            )
          )
            throw new EventProblem("Правило изменено во время проверки.");
        }
      }
      // Первый скан не рассылает старые файлы и посты. Оставляем одну отметку в истории.
      if (cursor === undefined && result.status === "empty" && rule.source.type !== "signal") {
        result.status = "skip";
        result.detail = "Наблюдение начато. Уже существующие данные учтены без уведомлений.";
      }
      return {
        result,
        commit: () => {
          if (result.status === "match") verifyObservation(state, info, runtime, rule, delivery);
          if (signals) {
            const ids = observation.items.map((item) => item.id);
            const ack = () => {
              if (!store.ackSignals(task.id, runId, ids, now))
                throw new EventProblem("Правило изменено во время проверки.");
            };
            if (stage && result.status === "match") {
              // Новые сигналы, поступившие во время ожидания чата, остаются в очереди.
              state.log.transaction(() => {
                ack();
                if (!store.checkpoint(task.id, runId, ""))
                  throw new EventProblem("Правило изменено во время проверки.");
              });
            } else ack();
          } else if (result.status === "match" || observation.cursor !== cursor || hashes.length) {
            // Обработанную новость запоминаем вместе со снимком ленты и доставкой.
            const save = () => {
              if (
                (hashes.length && !store.rememberSemantic(task.id, runId, hashes)) ||
                !store.checkpoint(task.id, runId, observation.cursor)
              )
                throw new EventProblem("Правило изменено во время проверки.");
            };
            if (hashes.length) state.log.transaction(save);
            else save();
          }
          this.clear(task.id);
        },
      };
    } finally {
      this.scans.delete(controller);
    }
  }
}
