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
