import { join } from "node:path";

export type FixtureName = "shlex" | "fnmatch" | "split" | "rules";

/** Читает эталонные ответы Python-версии (`<name>.json.gz`). */
export async function loadFixture<T>(name: FixtureName): Promise<T> {
  const path = join(import.meta.dir, `${name}.json.gz`);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  return JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes))) as T;
}
