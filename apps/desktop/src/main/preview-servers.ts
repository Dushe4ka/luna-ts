import { randomUUID } from "node:crypto";
import { isPreviewHours, type PreviewHours, type PreviewStatus } from "../shared/preview.ts";

export const HOUR = 3600000;
export const PROJECT_IDLE_MS = 24 * HOUR;
type Start = (
  signal: AbortSignal,
  exit: () => void,
  activity: () => void,
  save: (data: Uint8Array) => void,
) => Promise<URL>;
type Reason = "idle" | "stop" | "error" | "replace";
type Entry = {
  id: string;
  key: string;
  title: string;
  controller: AbortController;
  url?: URL;
  pending: Promise<URL>;
  lastUsed: number;
  pinned: boolean;
  external: boolean;
  users: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
};
type Options = {
  hours?: unknown;
  hourMs?: number;
  stopped: (key: string, users: string[], reason: Reason) => void;
};
export class PreviewServers {
  private readonly entries = new Map<string, Entry>();
  private readonly snapshots = new Map<string, { data: Uint8Array; users: Set<string> }>();
  private hours: PreviewHours;
  constructor(private options: Options) {
    this.hours = isPreviewHours(options.hours) ? options.hours : 24;
  }
  status(): PreviewStatus {
    return {
      hours: this.hours,
      servers: Array.from(this.entries.values()).flatMap((e) =>
        e.url
          ? [{ id: e.id, title: e.title, url: e.url.href, pinned: e.pinned, lastUsed: e.lastUsed }]
          : [],
      ),
    };
  }
  setHours(hours: PreviewHours) {
    this.hours = hours;
    for (const entry of this.entries.values()) this.schedule(entry);
  }
  byId(id: string) {
    return [...this.entries.values()].find((e) => e.id === id);
  }
  byUser(id: string) {
    return [...this.entries.values()].find((e) => e.users.has(id));
  }
  cached(key: string, user: string) {
    const saved = this.snapshots.get(key);
    return saved?.users.has(user) ? saved.data : undefined;
  }
  forget(user: string) {
    for (const [key, saved] of this.snapshots) {
      if (this.entries.has(key)) continue;
      saved.users.delete(user);
      if (!saved.users.size) this.snapshots.delete(key);
    }
  }
  private schedule(e: Entry) {
    clearTimeout(e.timer);
    if (e.pinned || !this.hours || !e.url) return;
    const remaining = e.lastUsed + this.hours * (this.options.hourMs ?? HOUR) - Date.now();
    if (remaining <= 0) {
      this.end(e, "idle");
      return;
    }
    // Повторно сверяем часы после сна и смены срока. События мыши не создают таймеров.
    e.timer = setTimeout(() => this.schedule(e), remaining);
  }
  sweep() {
    for (const e of this.entries.values()) this.schedule(e);
  }
  touch(id: string) {
    const e = this.byUser(id);
    if (e) e.lastUsed = Date.now();
  }
  markExternal(id: string) {
    const e = this.byId(id);
    if (e) {
      e.external = true;
      e.lastUsed = Date.now();
    }
  }
  pin(id: string) {
    const e = this.byId(id);
    if (!e) return;
    e.pinned = !e.pinned;
    e.lastUsed = Date.now();
    this.schedule(e);
  }
  private end(e: Entry, reason: Reason) {
    if (this.entries.get(e.key) !== e) return;
    this.entries.delete(e.key);
    clearTimeout(e.timer);
    e.controller.abort();
    if (reason !== "idle" || !e.users.size) this.snapshots.delete(e.key);
    this.options.stopped(e.key, [...e.users], reason);
  }
  stop(id: string) {
    const e = this.byId(id);
    if (e) this.end(e, "stop");
  }
  release(user: string) {
    const e = this.byUser(user);
    if (!e) return;
    e.users.delete(user);
    if (!e.users.size && !e.pinned && !e.external) this.end(e, "stop");
  }
  close() {
    for (const e of this.entries.values()) this.end(e, "stop");
    this.snapshots.clear();
  }
  async use(user: string, key: string, title: string, start: Start, rebuild = false) {
    const entry = this.entries.get(key);
    if (this.byUser(user) !== entry) this.release(user);
    if (entry && !rebuild) {
      entry.users.add(user);
      entry.lastUsed = Date.now();
      return entry.pending;
    }
    // Сборка ограничена 32 МиБ. Никогда не вытесняем закреплённый или открытый в браузере адрес.
    if (!entry && this.entries.size >= 8)
      throw new Error("Уже запущено 8 серверов. Остановите лишние в настройках предпросмотра.");
    if (entry) {
      entry.users.delete(user);
      this.end(entry, "replace");
    }
    const saved = this.snapshots.get(key);
    if (saved && !saved.users.has(user)) this.snapshots.delete(key);
    const controller = new AbortController();
    const e: Entry = {
      id: randomUUID(),
      key,
      title,
      controller,
      users: new Set([user]),
      pinned: entry?.pinned ?? false,
      external: false,
      lastUsed: Date.now(),
      pending: Promise.resolve().then(async () => {
        if (controller.signal.aborted) throw new Error("Запуск отменён.");
        const timeout = setTimeout(() => this.end(e, "error"), 90000);
        try {
          const url = await start(
            controller.signal,
            () => this.end(e, "error"),
            () => {
              e.lastUsed = Date.now();
            },
            (data) => {
              if (controller.signal.aborted || data.byteLength > 8 * 1024 * 1024) return;
              this.snapshots.delete(key);
              this.snapshots.set(key, { data, users: e.users });
              // До трёх сжатых снимков, только в этом процессе, без файлов на диске.
              for (const old of this.snapshots.keys()) {
                if (this.snapshots.size <= 3) break;
                this.snapshots.delete(old);
              }
            },
          );
          if (controller.signal.aborted) throw new Error("Запуск отменён.");
          e.url = url;
          e.lastUsed = Date.now();
          this.schedule(e);
          return url;
        } catch (error) {
          if (!controller.signal.aborted) {
            this.entries.delete(key);
            this.snapshots.delete(key);
            controller.abort();
          }
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      }),
    };
    // Повторное засыпание после восстановления принадлежит уже текущим вкладкам.
    if (saved?.users.has(user)) saved.users = e.users;
    this.entries.set(key, e);
    return e.pending;
  }
}
