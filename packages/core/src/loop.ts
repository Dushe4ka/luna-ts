import {
  addUsage,
  emptyUsage,
  type ImageBlock,
  type ToolCallBlock,
  type ToolResultBlock,
  type TurnEvent,
  toolCalls,
  toolResultsMessage,
  userMessage,
} from "@luna/protocol";
import { ProviderError, ToolError } from "./errors.ts";
import { StreamAccumulator } from "./providers/accumulator.ts";
import { readableError } from "./providers/retry.ts";
import type { ModelRequest, Provider, StopReason } from "./providers/types.ts";
import { buildContext, cancelledResult } from "./store/context.ts";
import type { EventLog } from "./store/eventlog.ts";
import { argsPreview, newToolState, type Tool, type ToolState } from "./tools/base.ts";
import { Channel } from "./util/channel.ts";
import { PathLocks } from "./util/pathlocks.ts";
import type { Workspace } from "./workspace.ts";

export type Decision = { type: "approve" } | { type: "reject"; message?: string };
export type Authorize = (call: ToolCallBlock, tool: Tool) => Promise<Decision>;

export const approveAll: Authorize = async () => ({ type: "approve" });
/** По умолчанию до фазы 3: читать можно, менять — нет. */
export const readOnlyOnly: Authorize = async (_call, tool) =>
  tool.mutating
    ? { type: "reject", message: `${tool.name} needs approval; rerun with --yes to allow changes` }
    : { type: "approve" };

export interface AgentOptions {
  provider: Provider;
  model: string;
  system: string;
  tools: Tool[];
  workspace: Workspace;
  log: EventLog;
  authorize?: Authorize;
  maxSteps?: number;
}

export interface TurnInput {
  text: string;
  images?: ImageBlock[];
}

const DEFAULT_MAX_STEPS = 50;
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

export class Agent {
  private readonly tools: ReadonlyMap<string, Tool>;
  private readonly states = new Map<string, ToolState>();
  private readonly locks = new PathLocks();
  private readonly authorize: Authorize;
  private readonly maxSteps: number;

  constructor(private readonly opts: AgentOptions) {
    this.tools = new Map(opts.tools.map((t) => [t.name, t]));
    this.authorize = opts.authorize ?? readOnlyOnly;
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  }

  async *run(
    sessionId: string,
    input: TurnInput,
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<TurnEvent> {
    const { log, provider } = this.opts;
    const turnId = newId();
    log.append(sessionId, "turn_started", { turn_id: turnId });
    yield { event: "turn_started", turn_id: turnId };
    log.append(sessionId, "user", { message: userMessage(input.text, input.images ?? []) });

    let total = emptyUsage();
    let steps = 0;
    let stopReason: StopReason | "max_steps" = "end";
    for (;;) {
      if (signal.aborted) {
        yield this.cancelled(sessionId, turnId);
        return;
      }
      if (steps >= this.maxSteps) {
        yield {
          event: "notice",
          level: "warn",
          text: `stopped after maxSteps=${this.maxSteps} model calls`,
        };
        stopReason = "max_steps";
        break;
      }
      steps++;
      const acc = new StreamAccumulator(provider.name);
      try {
        for await (const event of provider.stream(this.request(sessionId, signal))) {
          acc.feed(event);
          if (event.type === "text_delta") yield { event: "text_delta", text: event.text };
          else if (event.type === "thinking_delta" && event.text)
            yield { event: "thinking_delta", text: event.text };
        }
      } catch (err) {
        this.recordPartial(sessionId, acc);
        if (signal.aborted) {
          yield this.cancelled(sessionId, turnId);
          return;
        }
        const error =
          err instanceof ProviderError ? err : new ProviderError(String(err), "unknown");
        const message = readableError(error, provider.name);
        log.append(sessionId, "turn_error", { turn_id: turnId, message, kind: error.kind });
        yield { event: "error", message, kind: error.kind };
        return;
      }
      const message = acc.message();
      log.append(sessionId, "assistant", { message, usage: acc.usage });
      total = addUsage(total, acc.usage);
      yield { event: "usage_delta", usage: acc.usage };
      const calls = toolCalls(message);
      if (calls.length === 0) {
        stopReason = acc.stopReason;
        if (stopReason === "max_tokens")
          yield { event: "notice", level: "warn", text: "the answer was cut off at max_tokens" };
        break;
      }
      const results: ToolResultBlock[] = [];
      yield* this.runTools(sessionId, calls, signal, results);
      log.append(sessionId, "tool_results", { message: toolResultsMessage(results) });
      if (signal.aborted) {
        yield this.cancelled(sessionId, turnId);
        return;
      }
    }
    log.append(sessionId, "turn_done", {
      turn_id: turnId,
      usage: total,
      cost: null,
      stop_reason: stopReason,
    });
    yield { event: "turn_done", usage: total, cost: null, stop_reason: stopReason };
  }

  private request(sessionId: string, signal: AbortSignal): ModelRequest {
    return {
      model: this.opts.model,
      system: this.opts.system,
      messages: buildContext(this.opts.log.records(sessionId)),
      tools: [...this.tools.values()].map((t) => t.spec),
      cache: true,
      signal,
    };
  }

  private async *runTools(
    sessionId: string,
    calls: ToolCallBlock[],
    signal: AbortSignal,
    out: ToolResultBlock[],
  ): AsyncGenerator<TurnEvent> {
    const results = new Map<string, ToolResultBlock>();
    const refuse = (call: ToolCallBlock, text: string): TurnEvent => {
      results.set(call.id, {
        type: "tool_result",
        call_id: call.id,
        content: [{ type: "text", text }],
        is_error: true,
        name: call.name,
      });
      return {
        event: "tool_finished",
        call_id: call.id,
        name: call.name,
        ok: false,
        detail: text.slice(0, 120),
        duration: 0,
      };
    };

    const approved: Array<{ call: ToolCallBlock; tool: Tool }> = [];
    for (const call of calls) {
      const tool = this.tools.get(call.name);
      if (!tool) {
        yield refuse(call, `unknown tool: ${call.name}`);
        continue;
      }
      if ("__invalid_json__" in call.args) {
        yield refuse(
          call,
          `the arguments for ${call.name} were not valid JSON; send a JSON object`,
        );
        continue;
      }
      let decision: Decision;
      try {
        decision = await this.authorize(call, tool);
      } catch (err) {
        decision = { type: "reject", message: err instanceof Error ? err.message : String(err) };
      }
      if (decision.type === "reject") {
        yield refuse(call, `rejected${decision.message ? `: ${decision.message}` : ""}`);
        continue;
      }
      approved.push({ call, tool });
    }

    const state = this.stateFor(sessionId);
    const channel = new Channel<TurnEvent>();
    const tasks = approved.map(({ call, tool }) =>
      this.locks.hold(this.lockKeys(tool, call.args), async () => {
        if (signal.aborted) return;
        channel.push({
          event: "tool_started",
          call_id: call.id,
          name: call.name,
          args: call.args,
          args_preview: argsPreview(call.args),
        });
        const started = performance.now();
        const output = await tool.invoke(
          { workspace: this.opts.workspace, signal, sessionId, callId: call.id, state },
          call.args,
        );
        results.set(call.id, {
          type: "tool_result",
          call_id: call.id,
          content: output.content,
          is_error: output.isError,
          name: call.name,
        });
        channel.push({
          event: "tool_finished",
          call_id: call.id,
          name: call.name,
          ok: !output.isError,
          detail: output.detail,
          duration: (performance.now() - started) / 1000,
        });
      }),
    );
    void Promise.allSettled(tasks).then(() => channel.close());
    yield* channel;

    out.length = 0;
    for (const call of calls) out.push(results.get(call.id) ?? cancelledResult(call));
  }

  private lockKeys(tool: Tool, args: Record<string, unknown>): string[] {
    const root = this.opts.workspace.root;
    if (tool.name === "execute") return [`${root}:shell`];
    if (!tool.mutating) return [];
    const raw = args.file_path ?? args.path;
    if (typeof raw !== "string" || raw === "") return [`${root}:*`];
    try {
      return [`${root}:${this.opts.workspace.rel(this.opts.workspace.resolve(raw))}`];
    } catch (err) {
      if (err instanceof ToolError) return [`${root}:${raw}`];
      return [`${root}:*`];
    }
  }

  private stateFor(sessionId: string): ToolState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = newToolState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  /** Уже показанный пользователю текст сохраняем; незавершённые tool calls — нет. */
  private recordPartial(sessionId: string, acc: StreamAccumulator): void {
    const kept = acc.message().content.filter((b) => b.type !== "tool_call");
    if (kept.some((b) => b.type === "text" && b.text)) {
      this.opts.log.append(sessionId, "assistant", {
        message: { v: 1, role: "assistant", content: kept },
        usage: acc.usage,
      });
    }
  }

  private cancelled(sessionId: string, turnId: string): TurnEvent {
    this.opts.log.append(sessionId, "cancelled", { turn_id: turnId });
    return { event: "cancelled" };
  }
}
