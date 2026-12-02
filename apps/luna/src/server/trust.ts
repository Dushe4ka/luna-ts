/**
 * Проверка доверия к `workdir` на каждом запросе к локальному серверу (порт
 * `PY/luna/server/trust.py` и `run.py` `make_trust_check`).
 *
 * Сервер долгоживущий и общий для всех проектов, поэтому доверие проверяется заново на каждом
 * запросе, а не берётся со слов клиента: будущий веб- или десктоп-клиент не должен обойти
 * вопрос о доверии, который задаёт CLI.
 */
import { isAbsolute, win32 } from "node:path";
import { ProjectIndex, toAbsPath } from "@luna/core";
import { dbPath } from "../store.ts";

type Env = Record<string, string | undefined>;

/** Можно ли работать в абсолютной папке `workdir`. */
export type TrustCheck = (workdir: string) => boolean;

/** Python `Path.is_absolute()`: на Windows нужен диск или UNC, `\\x` — не абсолютный. */
function absolute(path: string): boolean {
  if (process.platform !== "win32") return isAbsolute(path);
  return /^[A-Za-z]:[\\/]/.test(path) || (win32.isAbsolute(path) && /^[\\/]{2}/.test(path));
}

/**
 * Ответ-ошибка, если `workdir` использовать нельзя, иначе `null`. Без проверки (`null` —
 * тесты, встраивание) — ничего не проверяется.
 */
export function trustError(check: TrustCheck | null, workdir: unknown): Response | null {
  if (check === null) return null;
  if (typeof workdir !== "string" || !workdir) {
    return Response.json({ error: "workdir_required" }, { status: 400 });
  }
  if (!absolute(workdir)) {
    // Сервер общий для всех проектов: "." означало бы *его* cwd — того проекта, который
    // его запустил, — и смешало бы данные проектов.
    return Response.json({ error: "workdir_not_absolute", workdir }, { status: 400 });
  }
  if (!check(workdir)) {
    return Response.json({ error: "workdir_not_trusted", workdir }, { status: 403 });
  }
  return null;
}

/**
 * Проверка доверия сервера по `luna_projects`. Индекс открывается заново на каждый вызов:
 * доверие пишет отдельный процесс CLI, возможно, много позже запуска сервера, и оно должно
 * действовать сразу. Ошибка базы — не доверена (fail closed).
 */
export function makeTrustCheck(env: Env): TrustCheck {
  return (workdir) => {
    const index = new ProjectIndex(dbPath(env));
    try {
      return index.isTrusted(toAbsPath(workdir));
    } catch {
      return false;
    } finally {
      index.close();
    }
  };
}
