import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConnectionIdentity,
  connectionKey,
  loginGeneration,
  readTextBounded,
} from "@luna/core";

/** Закрытые данные остаются в замыкании. Возвращает откат только своих новых файлов. */
type Restore = (dir: string) => () => void;
export type ProbeDraft = { probeId: string; connectionId: string; restore?: Restore };

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw Error("invalid_oauth_directory");
}

/** Ядро публикует OAuth в tokenDir. На время проверки даём ему отдельный каталог. */
export function temporaryLogin(connection: ConnectionIdentity, previous?: Restore) {
  const dir = mkdtempSync(join(tmpdir(), "luna-oauth-"));
  const close = () => rmSync(dir, { recursive: true, force: true });
  try {
    previous?.(dir);
  } catch (error) {
    close();
    throw error;
  }
  return {
    dir,
    close,
    snapshot(): Restore | undefined {
      const binding = `${connectionKey(connection)}.binding`;
      const path = join(dir, binding);
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      const key = readTextBounded(path, 64);
      if (!/^[0-9a-f]{64}$/.test(key)) throw Error("invalid_oauth_binding");
      const file = join("connections", `${key}.json`);
      const raw = readTextBounded(join(dir, file), 256 * 1024);
      const generation = loginGeneration(connection, dir);
      if (!generation) throw Error("invalid_oauth_binding");
      return (target) => {
        privateDirectory(target);
        privateDirectory(join(target, "connections"));
        const created: string[] = [];
        const undo = () => {
          for (const path of created.reverse()) rmSync(path, { force: true });
        };
        try {
          for (const [name, data] of [
            [file, raw],
            [binding, key],
          ] as const) {
            const path = join(target, name);
            const fd = openSync(path, "wx", 0o600);
            created.push(path);
            try {
              writeFileSync(fd, data);
            } finally {
              closeSync(fd);
            }
          }
          if (loginGeneration(connection, target) !== generation)
            throw Error("invalid_oauth_binding");
          return undo;
        } catch (error) {
          undo();
          throw error;
        }
      };
    },
  };
}
