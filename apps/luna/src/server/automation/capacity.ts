import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { AutomationCapacity } from "@luna/protocol";
import { userSetting } from "../../config/config.ts";
import { LunaConfigError } from "../../config/credentials.ts";

export type Limits = AutomationCapacity;
export type Load = { active?: number; cpu?: number; memory?: number; battery?: boolean };
export type Capacity = {
  base: number;
  limit: number;
  active: number;
  pressure: number;
  stable: number;
};
export type Job = "heavy" | "lease" | "manual" | "delivery";
export type Admission = { allowed: boolean };
export function readLimits(env: Record<string, string | undefined>): Limits {
  try {
    return parseLimits(userSetting("automations.capacity", env));
  } catch (error) {
    if (!(error instanceof LunaConfigError)) throw error;
    // При нечитаемом профиле userOffline уже запрещает сеть. Оставляем один слот.
    return { mode: "eco" };
  }
}
export function parseLimits(value: unknown): Limits {
  if (value == null) return { mode: "balanced" };
  const parsed = AutomationCapacity.safeParse(value);
  return parsed.success ? parsed.data : { mode: "balanced" };
}
export function capacity(config: Limits, sample: Load): Capacity {
  const base =
    config.mode === "custom" ? config.limit : { eco: 1, balanced: 3, performance: 6 }[config.mode];
  return { base, limit: base, active: sample.active ?? 0, pressure: 0, stable: 0 };
}
export function adjust(prev: Capacity, sample: Load): Capacity {
  const active = sample.active ?? prev.active;
  if (sample.cpu === undefined && sample.memory === undefined && sample.battery === undefined)
    return { ...prev, limit: prev.base, active, pressure: 0, stable: 0 };
  const high = (sample.cpu ?? 0) >= 0.92 || (sample.memory ?? 0) >= 0.94 || sample.battery;
  const pressure = high ? prev.pressure + 1 : 0;
  const stable = high ? 0 : prev.stable + 1;
  const delta = pressure >= 3 ? -1 : stable >= 5 ? 1 : 0;
  return {
    ...prev,
    active,
    limit: Math.min(prev.base, Math.max(1, prev.limit + delta)),
    pressure: delta ? 0 : pressure,
    stable: delta ? 0 : stable,
  };
}
export function admit(job: Job, state: Capacity): Admission {
  return { allowed: job !== "heavy" || state.active < state.limit };
}
/** Снимаем показания только при выдаче работы, без отдельного таймера. */
export class CapacityGate {
  private state = capacity({ mode: "balanced" }, {});
  private next = 0;
  configure(config: Limits) {
    this.state = capacity(config, {});
    this.next = 0;
  }
  sampleLoad(): Omit<Load, "active"> {
    const bytes = totalmem();
    return {
      ...(bytes > 0 ? { memory: 1 - freemem() / bytes } : {}),
      ...(process.platform === "win32"
        ? {}
        : { cpu: (loadavg()[0] ?? 0) / availableParallelism() }),
    };
  }
  free(active: number) {
    const now = performance.now();
    if (now >= this.next) {
      this.next = now + 5000;
      this.state = adjust(this.state, { ...this.sampleLoad(), active });
    }
    return Math.max(0, this.state.limit - active);
  }
}
