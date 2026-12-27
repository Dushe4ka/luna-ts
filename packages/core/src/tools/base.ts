import type { ResultPart, TurnEvent } from "@luna/protocol";
import { z } from "zod";
import { ToolError } from "../errors.ts";
import type { Agent } from "../loop.ts";
import type { RelPath } from "../platform/paths.ts";
import { splitWords } from "../policy/pystr.ts";
import type { Sandbox } from "../sandbox.ts";
import type { Session } from "../session.ts";
import type { SourceLedger } from "../sources.ts";
import { untilAborted } from "../util/abort.ts";
import type { Workspace } from "../workspace.ts";
import type { Todo } from "./todos.ts";

export interface ToolOutput {
  content: ResultPart[];
  isError: boolean;
  /** Короткая строка для интерфейса. */
  detail: string;
}

export const ok = (text: string, detail = ""): ToolOutput => ({
  content: [{ type: "text", text }],
  isError: false,
  detail,
});

export const fail = (text: string): ToolOutput => ({
  content: [{ type: "text", text }],
  isError: true,
  detail: (text.split("\n")[0] ?? "").slice(0, 120),
});

/** Состояние инструментов одной сессии. */
export interface ToolState {
  /** Файлы, которые агент прочитал или записал: перезаписывать можно только их. */
  seen: Set<RelPath>;
  /** План агента от `write_todos`. */
  todos?: Todo[];
}

export const newToolState = (): ToolState => ({ seen: new Set() });

export interface ToolContext {
  operationRevision?: string | undefined;
  workspace: Workspace;
  signal: AbortSignal;
  sessionId: string;
  callId: string;
  runId?: string;
  state: ToolState;
  /** Где идут команды `execute`. */
  sandbox: Sandbox;
  /** Событие в поток текущего хода (например, обновление списка задач). */
  emit: (event: TurnEvent) => void;
  /** Агент, чей ход вызвал инструмент (`Agent.runTools` заполняет всегда; нужен `task`). */
  agent?: Agent;
  /** Сессия хода (сам объект, а не только id: подтверждения детей, фоновые задачи). */
  session?: Session;
  /** Id текущего хода. */
  turnId?: string;
  sources?: SourceLedger | undefined;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface CommonDef<S extends z.ZodObject> {
  name: string;
  description: string;
  params: S;
  timeoutMs?: number;
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolOutput>;
}

/** Мутирующий инструмент обязан описать действие для диалога подтверждения. */
export type ToolDef<S extends z.ZodObject> = CommonDef<S> &
  (
    | { mutating?: false; describe?: (args: z.output<S>) => string }
    | { mutating: true; describe: (args: z.output<S>) => string }
  );

type OperationReview = { description: string; revision: string };

export interface Tool {
  /** Внешнее действие требует разового подтверждения конкретной ревизии. */
  reviewOperation?(
    session: Session,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): OperationReview | Promise<OperationReview>;
  readonly name: string;
  readonly description: string;
  readonly mutating: boolean;
  /**
   * Спрашивать подтверждение у каждого вызова, как у имени из `approvalTools` политики
   * (мутирующие MCP-инструменты); встроенные инструменты флаг не ставят.
   */
  readonly requiresApproval?: boolean;
  readonly spec: ToolSpec;
  describe(args: Record<string, unknown>): string;
  /** Никогда не бросает: любая ошибка — результат с `isError`. */
  invoke(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): Tool {
  const { $schema: _drop, ...parameters } = z.toJSONSchema(def.params, {
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return {
    name: def.name,
    description: def.description,
    mutating: def.mutating === true,
    spec: { name: def.name, description: def.description, parameters },
    describe(args) {
      const parsed = def.params.safeParse(args);
      return parsed.success && def.describe ? def.describe(parsed.data) : argsPreview(args);
    },
    async invoke(ctx, args) {
      try {
        if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
        const parsed = def.params.safeParse(args);
        if (!parsed.success) {
          return fail(`invalid arguments for ${def.name}: ${z.prettifyError(parsed.error)}`);
        }
        const signals = [ctx.signal];
        if (def.timeoutMs) signals.push(AbortSignal.timeout(def.timeoutMs));
        const signal = AbortSignal.any(signals);
        try {
          return await untilAborted(def.run(parsed.data, { ...ctx, signal }), signal);
        } catch (err) {
          if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
          if (signal.aborted && def.timeoutMs) {
            return fail(`${def.name} timed out after ${def.timeoutMs / 1000}s`);
          }
          throw err;
        }
      } catch (err) {
        if (err instanceof ToolError) return fail(`${def.name}: ${err.message}`);
        return failure(def.name, err);
      }
    },
  };
}

/** Python `Tool.invoke`: исключение обработчика — результат `<name> failed: <Тип>: <текст>`. */
export function failure(name: string, err: unknown): ToolOutput {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return fail(`${name} failed: ${text}`);
}

/**
 * Короткое превью аргументов (Python `args_preview`): первая строка-аргумент не из одних
 * пробелов, пробелы (по правилам Python `str.split()`) схлопнуты, длина — в кодовых точках.
 *
 * Всё значение, а не первая строка: `"echo hi\nrm -rf ~"` в окне подтверждения должно
 * показать обе команды.
 */
export function argsPreview(args: Record<string, unknown>, limit = 40): string {
  for (const value of Object.values(args)) {
    if (typeof value !== "string") continue;
    const words = splitWords(value);
    if (!words.length) continue;
    const text = Array.from(words.join(" "));
    return text.length <= limit ? text.join("") : `${text.slice(0, limit - 1).join("")}…`;
  }
  return "";
}
