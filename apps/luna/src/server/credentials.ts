/**
 * `POST /credentials`: сохранить API-ключ провайдера в обход команд (порт
 * `PY/luna/server/credentials.py`).
 *
 * Ключ идёт только в теле этого запроса — никогда строкой slash-команды, поэтому не попадает
 * ни в транскрипт, ни в журнал событий, ни в историю. Он пишется через `setApiKey` (файл
 * 0600, как `luna config set-key`), никогда не экспортируется в окружение процесса и не
 * логируется: ответы-ошибки несут только машинный код.
 */
import { strip, userConfigDir } from "@luna/core";
import type { Hono } from "hono";
import { loadConfig } from "../config/config.ts";
import { BadApiKeyError, checkApiKey, LunaConfigError, setApiKey } from "../config/credentials.ts";
import { mergeProviders, PROVIDERS, type ProviderSpec } from "../config/providers.ts";
import type { ServerState } from "./app.ts";
import { trustError } from "./trust.ts";

type Env = Record<string, string | undefined>;

/** Ключ намного меньше 1 КиБ; всё больше отклоняется, не дочитываясь до конца. */
export const MAX_BODY = 8 * 1024;

/** Тело запроса или `null`, если оно больше {@link MAX_BODY}. */
async function readCapped(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_BODY) return null;
  if (request.body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const error = (code: string, status: 400 | 413 | 500 = 400) =>
  Response.json({ error: code }, { status });

/** Встроенные провайдеры и свои, видимые из `workdir`. */
function registry(workdir: string | undefined, env: Env): Record<string, ProviderSpec> {
  try {
    // без `workdir` (сервер без проверки доверия) cwd сервера — чужая папка: её `.luna.toml`
    // не читается, вместо неё — каталог настроек пользователя
    const cfg = loadConfig({ env, cwd: workdir ?? userConfigDir(env) });
    return mergeProviders(cfg.customProviders);
  } catch (err) {
    if (err instanceof LunaConfigError) return { ...PROVIDERS };
    throw err;
  }
}

/** `POST /credentials`. */
export function credentialRoutes(app: Hono, state: ServerState): void {
  /** Проверить и сохранить `{"provider", "key"}`; ответ `{"ok", "provider"}`. */
  app.post("/credentials", async (c) => {
    const raw = await readCapped(c.req.raw);
    if (raw === null) return error("too_large", 413);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return error("bad_request");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return error("bad_request");
    }
    const { provider, key, workdir } = body as Record<string, unknown>;
    if (typeof provider !== "string" || typeof key !== "string") return error("bad_request");
    if (workdir !== undefined && workdir !== null && typeof workdir !== "string") {
      return error("bad_request");
    }
    // без папки (десктоп на чистой установке) доверие не нужно: тогда читается только
    // пользовательский реестр провайдеров, проектный конфиг — никогда (R6)
    if (workdir !== undefined && workdir !== null && workdir !== "") {
      const denied = trustError(state.trustCheck, workdir);
      if (denied !== null) return denied;
    }
    const providers = registry(workdir || undefined, state.env);
    const spec = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    if (spec === undefined) return error("unknown_provider");
    if (!spec.envVar) return error("key_not_needed");
    if (!strip(key)) return error("empty_key");
    let clean: string;
    try {
      clean = checkApiKey(key);
    } catch (err) {
      if (err instanceof BadApiKeyError || err instanceof LunaConfigError) return error("bad_key");
      throw err;
    }
    try {
      setApiKey(provider, clean, { env: state.env, registry: providers });
    } catch {
      // только код: сообщение могло бы процитировать ключ
      return error("cannot_store", 500);
    }
    return c.json({ ok: true, provider });
  });
}
