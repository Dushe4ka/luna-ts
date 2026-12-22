/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { PluginSource, ProbeRequest, ProbeResult } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";

export function publicAddress(value: string) {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

const states = {
  connected: "Подключено",
  needs_login: "Нужен вход",
  denied: "Нет доступа к адресу",
  failed: "Не удалось проверить",
};

type Props = {
  client: LunaClient;
  sessionId: string;
  scope: ProbeRequest["scope"];
  server?: Pick<ProbeRequest, "name" | "url" | "oauth" | "packageId">;
  tokenAuth?: boolean;
  onCredentialChange?: ((message: string) => void) | undefined;
  reviewId?: string;
  onInspect?: (source: PluginSource) => void;
};

export function PluginProbe({
  client,
  sessionId,
  scope,
  server,
  reviewId,
  onInspect,
  tokenAuth,
  onCredentialChange,
}: Props) {
  const token = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(server ?? { name: "", url: "", oauth: false });
  const [result, setResult] = useState<ProbeResult>();
  const [pending, setPending] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const address = publicAddress(draft.url);
  const request = { ...draft, name: draft.name.trim(), url: draft.url.trim(), scope };
  const validName =
    /^[\w.-]{1,80}$/.test(request.name) &&
    !["__proto__", "constructor", "prototype"].includes(request.name);
  function edit(patch: Partial<typeof draft>) {
    setDraft({ ...draft, ...patch });
    setResult(undefined);
  }
  async function probe(action?: "login" | "logout") {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setResult(undefined);
    try {
      const replacing = !!(tokenAuth && token.current?.value.trim());
      const data = await client.probeMcp(
        sessionId,
        {
          ...request,
          ...(tokenAuth && action !== "logout" && token.current?.value.trim()
            ? { token: token.current.value.trim() }
            : {}),
          ...(!server?.packageId && result?.probeId ? { draftId: result.probeId } : {}),
          ...(action ? { [action]: true } : {}),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        if ((action === "logout" || data.status === "connected") && token.current)
          token.current.value = "";
        setResult(data);
        if (
          server?.packageId &&
          tokenAuth &&
          (action === "logout" || (replacing && data.status === "connected"))
        ) {
          onCredentialChange?.(
            action === "logout"
              ? "Токен удалён. При необходимости отзовите его в самом сервисе."
              : "Токен сохранён. Отключите старый доступ профиля и выдайте его заново.",
          );
        }
      }
    } catch (err) {
      if (!controller.signal.aborted)
        setResult({
          status: err instanceof ServerError && err.status === 403 ? "denied" : "failed",
          tools: [],
        });
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setPending(false);
      }
    }
  }
  const verified = result?.status === "connected" && result.tools.length > 0 && result.probeId;
  return (
    <div className="ext-group">
      {!server && (
        <>
          <label className="st-field">
            Имя сервера
            <input
              className="st-input"
              disabled={pending}
              maxLength={256}
              value={draft.name}
              onInput={(e) => edit({ name: e.currentTarget.value })}
            />
          </label>
          <label className="st-field">
            Адрес MCP-сервера
            <input
              className="st-input"
              type="url"
              autoComplete="off"
              placeholder="https://…/mcp"
              disabled={pending}
              maxLength={4096}
              value={draft.url}
              onInput={(e) => edit({ url: e.currentTarget.value })}
            />
          </label>
          <label className="pl-check">
            <input
              type="checkbox"
              checked={draft.oauth}
              disabled={pending}
              onChange={(e) => edit({ oauth: e.currentTarget.checked })}
            />
            Использовать OAuth
          </label>
        </>
      )}
      {request.name && !validName && (
        <p role="alert">
          Выберите другое имя до 80 символов. Разрешены латинские буквы, цифры, точка, дефис и
          подчёркивание.
        </p>
      )}
      {address ? (
        <p className="st-hint">
          Luna запросит список инструментов у <bdi>{address.host}</bdi> без вызова инструментов. При
          работе сервер получит аргументы запросов.{draft.oauth && " Вход откроет браузер."}
        </p>
      ) : (
        <p className="st-hint">
          Укажите HTTP или HTTPS без логина, пароля, параметров и фрагмента.
        </p>
      )}
      {tokenAuth && (
        <label className="st-field">
          {server?.packageId ? "Новый токен для замены сохранённого" : "Токен сервиса"}
          <input
            ref={token}
            className="st-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={8192}
            disabled={pending}
          />
          {server?.packageId && (
            <span className="st-hint">
              Оставьте поле пустым, чтобы проверить текущий доступ. После замены токена заново
              выдайте доступ профилям.
            </span>
          )}
        </label>
      )}
      <div className="pl-actions">
        {pending ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              active.current?.abort();
              active.current = null;
              setPending(false);
            }}
          >
            Отменить проверку
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn"
              disabled={!validName || !address}
              onClick={() => void probe()}
            >
              Проверить подключение
            </button>
            {tokenAuth && server?.packageId && (
              <button type="button" className="btn btn--ghost" onClick={() => void probe("logout")}>
                Удалить токен
              </button>
            )}
            {draft.oauth && address && validName && (
              <>
                <button type="button" className="btn" onClick={() => void probe("login")}>
                  Войти
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => void probe("logout")}
                >
                  Выйти
                </button>
              </>
            )}
          </>
        )}
      </div>
      <div role="status">
        {pending && "Проверяю подключение…"}
        {result && (
          <>
            <strong>{states[result.status]}</strong>
            {result.message && <p>{result.message}</p>}
            {result.status === "connected" &&
              (result.tools.length ? (
                <p>Инструменты · {result.tools.join(", ")}</p>
              ) : (
                <p>Не хватает инструментов. Проверьте права учётной записи.</p>
              ))}
            {result.status === "connected" && onInspect && !result.probeId && (
              <p>Подтверждение не получено. Повторите проверку.</p>
            )}
          </>
        )}
      </div>
      {verified && onInspect && (
        <button
          className="btn btn--primary"
          type="button"
          onClick={() =>
            onInspect(
              reviewId
                ? { kind: "review", reviewId, name: request.name, probeId: verified }
                : {
                    kind: "direct",
                    name: request.name,
                    url: request.url,
                    oauth: draft.oauth,
                    probeId: verified,
                  },
            )
          }
        >
          {reviewId ? "Применить проверку" : "Посмотреть состав"}
        </button>
      )}
    </div>
  );
}
