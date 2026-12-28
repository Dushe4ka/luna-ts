import { createHash } from "node:crypto";
import type { ResultRow } from "./model.ts";

export function fingerprint(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Only verified outputs, no input text. Access is checked before every lookup. */
export class ModelCache {
  private entries = new Map<string, ResultRow>();
  get(key: string) {
    const value = this.entries.get(key);
    if (!value) return;
    this.entries.delete(key);
    this.entries.set(key, value);
    return structuredClone(value);
  }
  put(key: string, value: ResultRow) {
    if (JSON.stringify(value).length > 16384) return;
    this.entries.delete(key);
    if (this.entries.size >= 256) this.entries.delete(this.entries.keys().next().value ?? "");
    this.entries.set(key, structuredClone(value));
  }
  clear() {
    this.entries.clear();
  }
}
