import type { MaterialReading } from "@luna/protocol";
import type { PreviewSource } from "./sources.ts";

// Владелец настроек — конкретный чат. Имена файлов могут повторяться.
// Пока идёт загрузка, File ещё не получил идентификатор от сервера.
export class TableReadings {
  private readonly local = new WeakMap<File, MaterialReading>();
  private readonly ids = new WeakMap<File, string>();
  private readonly readings = new Map<string, MaterialReading>();

  private readonly pending = new Set<PreviewSource>();

  begin(source: PreviewSource) {
    this.pending.add(source);
    return () => {
      this.pending.delete(source);
    };
  }

  pendingFor(ids: readonly string[]) {
    for (const source of this.pending) {
      const id =
        source.kind === "material"
          ? source.material.id
          : source.kind === "local"
            ? this.ids.get(source.file)
            : undefined;
      if (id && ids.includes(id)) return true;
    }
    return false;
  }

  private readonly bindings = new Set<() => void>();

  getId(file: File) {
    return this.ids.get(file);
  }

  subscribeBindings = (notify: () => void) => {
    this.bindings.add(notify);
    return () => {
      this.bindings.delete(notify);
    };
  };

  bind(file: File, id: string) {
    if (this.ids.get(file) === id) return;
    this.ids.set(file, id);
    const pending = this.local.get(file);
    if (pending) {
      this.local.delete(file);
      this.store(id, pending);
    }
    for (const notify of this.bindings) notify();
  }

  private store(id: string, reading: MaterialReading | null) {
    this.readings.delete(id);
    if (!reading) return;
    this.readings.set(id, reading);
    for (const key of this.readings.keys()) {
      if (this.readings.size <= 64) break;
      this.readings.delete(key);
    }
  }

  get(source: PreviewSource) {
    if (source.kind === "material") return this.readings.get(source.material.id);
    if (source.kind !== "local") return;
    const id = this.ids.get(source.file);
    return id ? this.readings.get(id) : this.local.get(source.file);
  }

  set(source: PreviewSource, reading: MaterialReading | null) {
    if (source.kind === "material") this.store(source.material.id, reading);
    if (source.kind === "local") {
      const id = this.ids.get(source.file);
      if (id) this.store(id, reading);
      else if (reading) this.local.set(source.file, reading);
      else this.local.delete(source.file);
    }
  }

  forTurn(ids: readonly string[]) {
    const result: Record<string, MaterialReading> = {};
    for (const id of ids) {
      const reading = this.readings.get(id);
      if (reading) result[id] = reading;
    }
    return Object.keys(result).length ? result : undefined;
  }
}

export function tableLabel(name: string, reading: MaterialReading) {
  const separator = reading.separator === "\t" ? "табуляция" : `«${reading.separator}»`;
  return `${name} · ${reading.encoding.toUpperCase()} · разделитель ${separator} · ${reading.header ? "с заголовком" : "без заголовка"}`;
}
