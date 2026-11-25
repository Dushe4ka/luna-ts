import { type CatalogEntries, lookup } from "./models/catalog.ts";
import type { Provider } from "./providers/types.ts";

export const ROLES = ["fast", "plan", "vision", "summarize", "strong"] as const;
export type Role = (typeof ROLES)[number];
export type RoleTarget = string | { provider: Provider; model: string };

/** Незаданная роль берёт модель другой роли до модели по умолчанию. */
const FALLBACK: Partial<Record<Role, Role>> = { strong: "plan" };

/** Модели по ролям; незаданная роль — модель по умолчанию (strong сначала берёт plan). */
export class ModelRoles {
  constructor(private readonly targets: Partial<Record<Role, RoleTarget>> = {}) {}

  has(role: Role): boolean {
    return this.targets[role] !== undefined;
  }

  get(role: Role, provider: Provider, model: string): { provider: Provider; model: string } {
    const target = this.targets[role];
    if (target === undefined) {
      const fallback = FALLBACK[role];
      return fallback ? this.get(fallback, provider, model) : { provider, model };
    }
    return typeof target === "string" ? { provider, model: target } : target;
  }

  /** Модель хода: vision для картинок, которых не видит основная; plan в режиме плана. */
  forTurn(
    provider: Provider,
    model: string,
    opts: { images: boolean; plan: boolean; overrides?: CatalogEntries },
  ): { provider: Provider; model: string; role: Role | null } {
    if (opts.images && this.has("vision") && !lookup(model, opts.overrides).vision)
      return { ...this.get("vision", provider, model), role: "vision" };
    if (opts.plan && this.has("plan"))
      return { ...this.get("plan", provider, model), role: "plan" };
    return { provider, model, role: null };
  }
}
