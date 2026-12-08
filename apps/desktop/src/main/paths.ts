// Проверка «путь внутри каталога». Копия `isWithin` из packages/core/src/util/fsx.ts
// (правило R2: десктоп не импортирует @luna/core); совпадение проверяет test/ipc.test.ts.
import { isAbsolute, relative, sep } from "node:path";

/** Лексически: `child` — сам `parent` или путь под ним (не сосед, не выход через `..`). */
export function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
