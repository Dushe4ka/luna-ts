import type { LunaClient } from "@luna/client";
import type { Material } from "@luna/protocol";
import { revisionOf } from "./ocr-page.ts";
import { materialData } from "./range.ts";
import type { TableReadings } from "./readings.ts";

export type Selection = { label: string; ids: readonly string[] };

/** Только совпадение ID всех выбранных страниц связывает выбор с конкретным вложением. */
export async function matchesOcr(
  client: LunaClient,
  selection: Selection,
  material: Material,
  file: File | undefined,
  signal: AbortSignal,
) {
  const kind = material.mediaType === "application/pdf" ? "pdf" : "image";
  const data = file ? { blob: file } : await materialData(client, material, kind, signal);
  const revision = await revisionOf(data, signal);
  signal.throwIfAborted();
  const pages = await client.ocrPages(material.sessionId, {
    origin: { kind: "material", id: material.id },
    revision,
  });
  return selection.ids.every((id) => pages.some((page) => page.id === id));
}

/** Один выбор на черновик. Текст распознавания остаётся на сервере. */
class OcrDraft {
  private value: Selection | null = null;
  private readonly listeners = new Set<() => void>();
  snapshot = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  set(selection: Selection | null) {
    this.value = selection;
    for (const notify of this.listeners) notify();
  }
  clear(ids: readonly string[]) {
    if (this.value?.ids.some((id) => ids.includes(id))) this.set(null);
  }
}
const drafts = new WeakMap<TableReadings, OcrDraft>();
export function ocrDraft(owner: TableReadings) {
  let draft = drafts.get(owner);
  if (!draft) {
    draft = new OcrDraft();
    drafts.set(owner, draft);
  }
  return draft;
}
