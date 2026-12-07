/** scheme://host[:port]/path в нижнем регистре, без завершающего слэша. */
export function normalizeBaseUrl(url: string | null | undefined): string {
  try {
    const u = new URL((url ?? "").trim());
    const port = u.port ? `:${u.port}` : "";
    return `${u.protocol.replace(/:$/, "").toLowerCase()}://${u.hostname.toLowerCase()}${port}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return (url ?? "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

/** Адрес в локальной сети или на этом компьютере (для предупреждений режима «Без интернета»). */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
