import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Button } from "./buttons.ts";
import { safeReply } from "./files.ts";

type Offer = {
  binding: string;
  session: string;
  version: string;
  historyVersion?: string;
  threadId?: number;
  path: string;
  revision: string;
  expires: number;
};

/** Длинное имя «Итоги мая.csv» занимает весь фрагмент, включая «мая.csv». */
function mentions(answer: string, paths: Iterable<string>) {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const name = basename(path);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const found = new Set<string>();
  const used = new Uint8Array(answer.length);
  for (const name of [...counts.keys()].sort((a, b) => b.length - a.length)) {
    let offset = 0;
    while (offset < answer.length) {
      const start = answer.indexOf(name, offset);
      if (start < 0) break;
      offset = start + name.length;
      if (
        used.subarray(start, offset).includes(1) ||
        /[\p{L}\p{N}\p{M}_.-]$/u.test(answer.slice(0, start)) ||
        /^(?:[\p{L}\p{N}\p{M}_-]|\.[\p{L}\p{N}])/u.test(answer.slice(offset))
      )
        continue;
      used.fill(1, start, offset);
      if (counts.get(name) === 1) found.add(name);
    }
  }
  return found;
}

/** Opaque, one-shot buttons. No paths in callback_data and no file contents in the queue. */
export class Downloads {
  private offers = new Map<string, Offer>();

  clear() {
    this.offers.clear();
  }

  offer(
    location: Omit<Offer, "expires" | "revision" | "path">,
    files: Map<string, string>,
    answer: string,
  ) {
    const buttons: Button[] = [];
    const now = Date.now();
    for (const [key, item] of this.offers) if (item.expires <= now) this.offers.delete(key);
    const names = mentions(answer, files.keys());
    for (const [path, revision] of files) {
      const name = basename(path);
      if (!names.has(name) || name.length > 48 || safeReply(name) !== name) continue;
      const key = randomUUID().replaceAll("-", "");
      if (this.offers.size >= 64) {
        const first = this.offers.keys().next().value;
        if (first) this.offers.delete(first);
      }
      this.offers.set(key, { ...location, path, revision, expires: now + 15 * 60_000 });
      buttons.push({ label: `📎 Получить ${name}`, data: `/download ${key}` });
      if (buttons.length === 3) break;
    }
    return buttons;
  }
  take(key: string, binding: string, threadId: number | undefined) {
    const offer = this.offers.get(key);
    if (!offer || offer.binding !== binding || offer.threadId !== threadId) return;
    this.offers.delete(key);
    return Date.now() < offer.expires ? offer : undefined;
  }
}
