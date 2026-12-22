import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { assertTarget, directFetch, type PluginPolicy } from "@luna/core";
import { check, PluginStoreError } from "./store.ts";

export const MAX_PACKAGE = 64 * 1024 * 1024;
export function catalogUrl(raw: string) {
  const url = new URL(raw);
  check(
    url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
    403,
  );
  return url;
}
export async function download(
  raw: string,
  policy: PluginPolicy,
  abort: AbortSignal,
  max = MAX_PACKAGE,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(60_000)]);
  const source = catalogUrl(raw);
  let target = source;
  for (let i = 0; i <= 5; i++) {
    signal.throwIfAborted();
    check(
      target.origin === source.origin &&
        target.pathname.startsWith(new URL(".", source).pathname) &&
        policy.mode !== "local",
      403,
    );
    assertTarget(policy, "catalog", target);
    const options: RequestInit = { redirect: "manual", credentials: "omit", signal };
    const res =
      policy.mode !== "online" || policy.targets
        ? await directFetch(fetcher, target.href, options)
        : await fetcher(target.href, options);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      check(location);
      target = catalogUrl(new URL(location, target).href);
      continue;
    }
    if (!res.ok || !res.body || Number(res.headers.get("content-length")) > max) {
      await res.body?.cancel();
      throw new PluginStoreError(res.ok ? 413 : 400);
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        check(size <= max, 413);
        chunks.push(value);
      }
      return Buffer.concat(chunks, size);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  throw new PluginStoreError(403);
}

/** Сервер читает только файл из проверенного корня каталога. */
export async function readLocal(
  path: string,
  signal: AbortSignal,
  limit: number,
  identity?: string,
) {
  signal.throwIfAborted();
  check((await realpath(path)) === resolve(path), 403);
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const original = await handle.stat({ bigint: true });
    const snapshot = (s: typeof original) => [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
    check(!identity || snapshot(original) === identity, 409);
    const stat = await handle.stat();
    check(stat.isFile() && stat.nlink === 1);
    check(stat.size <= limit, 413);
    const buffer = Buffer.alloc(stat.size);
    for (let at = 0; at < stat.size; ) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, at, Math.min(65536, stat.size - at), at);
      check(bytesRead > 0);
      at += bytesRead;
    }
    check(
      snapshot(original) === snapshot(await handle.stat({ bigint: true })) &&
        (await realpath(path)) === resolve(path),
      409,
    );
    return buffer;
  } finally {
    await handle.close();
  }
}
