import type { Database } from "bun:sqlite";
import {
  AutomationBudgets,
  DEFAULT_RETRY,
  type Delay,
  defaultSleep,
  GatedProvider,
  lookup,
  type ModelRequest,
  type Provider,
  ProviderError,
  type RateGate,
  SINGLE_ATTEMPT,
  type Sleep,
  type SpendRequest,
  withRetries,
} from "@luna/core";
import { addUsage, emptyUsage, Usage } from "@luna/protocol";

export type { Delay, Reservation, SpendRequest } from "@luna/core";

export class BudgetDelay extends Error {
  constructor(readonly delay: Delay) {
    super(delay.reason);
  }
}

export function createBudget(
  db: Database,
  {
    now = Date.now,
    sleep = defaultSleep,
    gate,
  }: { now?: () => number; sleep?: Sleep; gate?: RateGate } = {},
) {
  const store = new AutomationBudgets(db);
  function provider(
    base: Provider,
    req: SpendRequest,
    verify: () => void = () => {},
    pacedOnce = false,
  ): Provider {
    const pace = base instanceof GatedProvider ? base.gate : gate;
    const raw = base instanceof GatedProvider ? base.inner : base;
    const once = raw.withRetry?.(SINGLE_ATTEMPT) ?? raw;
    return {
      name: base.name,
      async *stream(request) {
        const { signal } = request;
        async function* physical() {
          // Give a manual request arriving in the same dispatch cycle first refusal.
          if (req.automationId !== null) await Promise.resolve();
          if (pace && !pacedOnce) await pace.acquire(signal);
          signal.throwIfAborted();
          verify();
          const ticket = store.reserve(req, now());
          if (!("id" in ticket)) throw new BudgetDelay(ticket);
          let usage = emptyUsage(),
            complete = false;
          try {
            for await (const event of once.stream(request)) {
              if (event.type === "usage") usage = addUsage(usage, Usage.parse(event.usage));
              if (event.type === "stop") complete = true;
              yield event;
            }
          } catch (error) {
            if (error instanceof ProviderError && error.kind === "rate_limit") {
              pace?.penalize(error.retryAfter);
              store.penalize(req.connection, now() + Math.ceil((error.retryAfter || 10) * 1000));
            }
            throw error;
          } finally {
            store.settle(ticket.id, complete && (usage.input || usage.output) ? usage : null);
          }
        }
        yield* withRetries(physical, pacedOnce ? SINGLE_ATTEMPT : DEFAULT_RETRY, sleep, signal);
      },
    };
  }
  function bindChat(
    resolve: (
      base: Provider,
      request: ModelRequest,
    ) => Pick<SpendRequest, "connection" | "limits"> | undefined,
  ) {
    if (!gate) throw Error("missing_gate");
    const meter = (base: Provider, request: ModelRequest, pacedOnce = false) => {
      const binding = resolve(base, request);
      if (!binding) return;
      return provider(
        base,
        {
          ...binding,
          automationId: null,
          runId: "",
          nodeId: "",
          attemptKey: "chat",
          input: 0,
          output: request.maxTokens ?? 1,
          info: lookup(request.model),
        },
        undefined,
        pacedOnce,
      );
    };
    gate.chatProvider = meter;
    return () => {
      if (gate.chatProvider === meter) gate.chatProvider = undefined;
    };
  }
  return {
    provider,
    bindChat,
    reserve: store.reserve.bind(store),
    settle: store.settle.bind(store),
  };
}
