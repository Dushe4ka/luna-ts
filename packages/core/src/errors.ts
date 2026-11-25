export class LunaError extends Error {
  override name = "LunaError";
}

export type ToolErrorKind = "outside_workspace" | "invalid_path" | "invalid_args" | "failed";

/** Ошибка, которую модель увидит как результат инструмента (не исключение из цикла). */
export class ToolError extends LunaError {
  override name = "ToolError";
  constructor(
    message: string,
    readonly kind: ToolErrorKind = "failed",
  ) {
    super(message);
  }
}

export type ProviderErrorKind =
  | "auth"
  | "rate_limit"
  | "context_length"
  | "bad_request"
  | "server"
  | "network"
  | "unknown";

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(["rate_limit", "server", "network"]);

export class ProviderError extends LunaError {
  override name = "ProviderError";
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly status: number | null = null,
    /** Секунды из заголовка Retry-After. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}
