/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import {
  type LeadProfile,
  type PluginAction,
  type PluginCard,
  type PluginChange,
  type ProfileRecord,
  partId,
} from "@luna/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { ProfileAvatar } from "../../components/ProfileAvatar.tsx";
import { profileKey, profileLabels } from "./PluginAccess.tsx";
import { StoreLogo, storeExample } from "./StoreShelf.tsx";

type Props = {
  client: LunaClient;
  sessionId: string;
  initial: PluginCard;
  connect: boolean;
  starred: boolean;
  lead: LeadProfile | null | undefined;
  close: (changed: boolean) => void;
  manage: (card: PluginCard) => void;
  tryChat: (card: PluginCard) => boolean;
};
type Plan = { action: PluginAction; change: PluginChange };
const tokens = new Set(["github", "y-mail", "y-disk", "y-calendar", "y-meet"]);
function failure(err: unknown) {
  if (err instanceof ServerError) {
    if (err.status === 403 && err.code === "policy_denied" && err.detail) return err.detail;
    if (err.status === 403) return "Доступ запрещён. Проверьте режим сети и права профиля.";
    if (err.status === 409)
      return "Состав, права или данные входа изменились. Закройте карточку и повторите проверку.";
  }
  return "Не удалось завершить действие. Проверьте соединение и повторите попытку.";
}

export function StoreConnection({
  client,
  sessionId: id,
  initial,
  connect,
  starred,
  lead,
  close,
  manage,
  tryChat,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const changed = useRef(false);
  // Временный вход принадлежит проверке до фиксации установки.
  const discard = useRef<(() => void) | null>(null);
  const [busy, wait] = useState<"read" | "write">();
  const [error, report] = useState("");
  const [card, setCard] = useState(initial);
  const [plan, setPlan] = useState<Plan>();
  const [tools, setTools] = useState<string[]>();
  const [records, setRecords] = useState<ProfileRecord[]>();
  const [choice, pick] = useState("");
  const [done, finish] = useState("");
  const [start, setStart] = useState(
    connect || initial.installed || initial.parts[0]?.kind === "skill",
  );
  const part = card.parts[0];
  const server = part?.server;
  const token = tokens.has(card.curated ?? "");
  const endpoint = server?.url;
  const leadKey =
    lead === null ? "builtin:main" : lead?.status === "ready" ? profileKey(lead.ref) : "";
  const names = profileLabels(records ?? []);
  const available = (records ?? []).filter((p) => p.ref.scope !== "builtin" || p.ref.id === "main");
  const current = available.find((p) => profileKey(p.ref) === (choice || leadKey));
  const granted = card.profiles.some((p) => profileKey(p) === profileKeyOrEmpty(current));
  const here = card.profiles.some((p) => profileKey(p) === leadKey);
  const writing = busy === "write";

  useLayoutEffect(() => {
    const box = dialog.current;
    box?.showModal();
    return () => {
      request.current?.abort();
      request.current = null;
      discard.current?.();
      discard.current = null;
      box?.close();
    };
  }, []);
  function leave() {
    if (writing) return;
    request.current?.abort();
    close(changed.current);
  }
  const run = useCallback(
    async (job: (signal: AbortSignal) => Promise<void>, mode: "read" | "write" = "read") => {
      if (request.current) return;
      const ctrl = new AbortController();
      request.current = ctrl;
      wait(mode);
      report("");
      try {
        await job(ctrl.signal);
      } catch (err) {
        if (!ctrl.signal.aborted) report(failure(err));
      } finally {
        if (request.current === ctrl) {
          request.current = null;
          wait(undefined);
        }
      }
    },
    [],
  );
  const preview = useCallback(
    async (action: PluginAction, signal: AbortSignal) => {
      const change = await client.previewPluginChange(id, action, signal);
      signal.throwIfAborted();
      setPlan({ action, change });
    },
    [client, id],
  );
  const inspect = useCallback(
    async (signal: AbortSignal, login = false) => {
      const scope = card.scope;
      const value = secret.current?.value.trim();
      if (token && !value) {
        report("Введите токен сервиса.");
        return;
      }
      discard.current?.();
      discard.current = null;
      setTools(undefined);
      const review = await client.inspectPlugin(
        id,
        { scope, source: { kind: "entry", id: card.id } },
        signal,
      );
      signal.throwIfAborted();
      const item = review.parts[0];
      if (
        !item ||
        review.parts.length !== 1 ||
        item.issue ||
        review.replacement ||
        item.kind !== part?.kind ||
        item.name !== part.name
      ) {
        report("Состав изменился. Откройте настройки плагина для проверки.");
        return;
      }
      let reviewId = review.reviewId;
      if (item.kind === "mcp") {
        const url = item.server?.url;
        if (
          !url ||
          new URL(url).href !== new URL(endpoint ?? "").href ||
          !!item.server?.oauth !== !!server?.oauth
        ) {
          report("Адрес сервиса изменился. Обновите каталог.");
          return;
        }
        const result = await client.probeMcp(
          id,
          {
            scope,
            name: item.name,
            url,
            oauth: !!server?.oauth,
            ...(login ? { login: true } : {}),
            ...(token && value ? { token: value } : {}),
          },
          signal,
        );
        if (result.probeId && (token || server?.oauth)) {
          const draftId = result.probeId;
          const cancel = () =>
            void client
              .probeMcp(id, {
                scope,
                name: item.name,
                url,
                oauth: !!server?.oauth,
                draftId,
                logout: true,
              })
              .catch(() => {});
          if (signal.aborted) cancel();
          else discard.current = cancel;
        }
        signal.throwIfAborted();
        if (result.status !== "connected" || !result.probeId || !result.tools.length) {
          report(
            result.status === "needs_login"
              ? token
                ? "Проверьте токен и его права."
                : "Для подключения нужен вход в сервис."
              : result.status === "connected"
                ? "Сервис не предоставил инструментов. Проверьте права учётной записи."
                : "Не удалось получить список инструментов. Проверьте подключение и доступ к сервису.",
          );
          return;
        }
        const verified = await client.inspectPlugin(
          id,
          { scope, source: { kind: "review", reviewId, name: item.name, probeId: result.probeId } },
          signal,
        );
        signal.throwIfAborted();
        const checked = verified.parts[0];
        if (
          !checked?.fingerprint ||
          checked.issue ||
          checked.name !== item.name ||
          checked.fingerprint !== result.fingerprint
        ) {
          report("Список инструментов изменился. Повторите проверку.");
          return;
        }
        reviewId = verified.reviewId;
        setTools(result.tools);
      }
      await preview({ action: "install", reviewId, parts: [partId(item)] }, signal);
    },
    [card.scope, card.id, client, id, part, endpoint, server?.oauth, token, preview],
  );
  useEffect(() => {
    if (!start || card.installed || endpoint) return;
    void run((signal) => inspect(signal));
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [start, card.installed, endpoint, run, inspect]);
  useEffect(() => {
    if (!card.installed) return;
    let live = true;
    client.profiles(id).then(
      (catalog) => {
        if (live) setRecords(catalog.cards.map((c) => c.record));
      },
      () => {
        if (live) report("Не удалось загрузить профили. Откройте карточку заново.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, id, card.installed]);
  const selected = profileKeyOrEmpty(current);
  useEffect(() => {
    if (!current || !card.installed || done) return;
    const ctrl = new AbortController();
    setPlan(undefined);
    void preview(
      {
        action: granted ? "disable" : "enable",
        profile: current.ref,
        id: card.id,
        expectedRevision: card.revision,
      },
      ctrl.signal,
    ).catch((e) => {
      if (!ctrl.signal.aborted) report(failure(e));
    });
    return () => ctrl.abort();
  }, [current, card, done, granted, preview]);

  async function apply(signal: AbortSignal) {
    if (!plan) return;
    const { action, change } = plan;
    if (
      (action.action === "disable" || action.action === "enable") &&
      (!action.profile || profileKey(action.profile) !== selected)
    ) {
      report("Профиль изменился. Проверьте выбранный профиль.");
      return;
    }
    const result = await client.applyPlugin(
      id,
      change.confirmation ? { ...action, confirmation: change.confirmation } : action,
      signal,
    );
    discard.current = null;
    changed.current = true;
    setPlan(undefined);
    signal.throwIfAborted();
    const data = await client.listPlugins(id, { query: card.name, limit: 100 }, signal);
    signal.throwIfAborted();
    const fresh = data.items.find(
      (p) =>
        p.installed &&
        p.curated === card.curated &&
        p.scope === card.scope &&
        p.origin === card.origin &&
        (!card.installed || p.id === card.id),
    );
    if (!fresh) {
      report(`${result.message}. Откройте магазин заново, чтобы проверить доступ.`);
      return;
    }
    if (action.action === "install" && starred && !fresh.favorite) {
      try {
        await client.applyPlugin(
          id,
          { action: "favorite", id: fresh.id, expectedRevision: fresh.revision, value: true },
          signal,
        );
        signal.throwIfAborted();
        const updated = await client.listPlugins(id, { query: fresh.name, limit: 100 }, signal);
        setCard(updated.items.find((p) => p.id === fresh.id) ?? fresh);
      } catch {
        report("Установлено. Не удалось сохранить отметку в избранном.");
        setCard(fresh);
      }
    } else setCard(fresh);
    if (action.action === "enable" || action.action === "disable") {
      if (fresh.profiles.some((p) => profileKey(p) === selected) !== (action.action === "enable")) {
        report("Доступ изменился. Проверьте настройки плагина.");
        return;
      }
      finish(action.action === "enable" ? "Доступ разрешён" : "Доступ отключён");
    }
  }
  const example = storeExample(card);
  return (
    <dialog
      ref={dialog}
      className="shop-connect"
      aria-labelledby="connect-name"
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        leave();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          leave();
        }
      }}
    >
      <header>
        <StoreLogo card={card} />
        <div>
          <h2 id="connect-name">{card.name}</h2>
          <span>
            {endpoint ? "Сервис MCP" : "Навык Luna"} ·{" "}
            {card.installed ? "Установлен" : endpoint ? "Онлайн" : "Работает офлайн"}
          </span>
        </div>
        <button
          type="button"
          className="shop-x"
          aria-label="Закрыть карточку"
          title="Закрыть"
          disabled={writing}
          onClick={leave}
        >
          <Icon name="close" />
        </button>
      </header>
      <p>{card.description}</p>
      {endpoint && (
        <div className="shop-recipient">
          <Icon name="shield" size={18} />
          <div>
            <bdi>{endpoint}</bdi>
            <p>
              При проверке Luna запросит список инструментов. Во время работы сервис получит
              аргументы вызовов.
            </p>
          </div>
        </div>
      )}
      {!start && (
        <>
          <h3>Пример запроса</h3>
          <blockquote>{example}</blockquote>
          <button className="btn shop-primary" type="button" onClick={() => setStart(true)}>
            {endpoint ? "Подключить" : "Добавить навык"}
          </button>
        </>
      )}
      {start && !card.installed && !plan && endpoint && (
        <>
          {token ? (
            <label className="shop-token">
              {card.curated === "github" ? "Персональный токен GitHub" : "OAuth-токен Яндекса"}
              <input
                className="st-input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={8192}
                ref={secret}
              />
              <small>
                Укажите только необходимые права. Токен хранится отдельно от настроек плагина.
              </small>
            </label>
          ) : server?.oauth ? (
            <p>Откроется браузер. После входа вернитесь в Luna, чтобы выбрать профиль.</p>
          ) : (
            <p>Для проверки не нужен аккаунт.</p>
          )}
          <button
            type="button"
            className="btn shop-primary"
            disabled={!!busy}
            onClick={() => void run((s) => inspect(s, !!server?.oauth))}
          >
            {server?.oauth ? `Войти через ${card.name}` : "Проверить подключение"}
          </button>
        </>
      )}
      {!!tools?.length && (
        <details>
          <summary>Инструменты · {tools.length}</summary>
          <ul>
            {tools.map((t) => (
              <li key={t}>
                <bdi>{t}</bdi>
              </li>
            ))}
          </ul>
        </details>
      )}
      {plan?.action.action === "install" && (
        <p>
          Плагин сохранится в личной библиотеке. Доступ для профиля можно выбрать на следующем шаге.
        </p>
      )}
      {card.installed &&
        (!done ? (
          records && (
            <>
              <h3>Доступ к плагину</h3>
              <div className="shop-target">
                {current && <ProfileAvatar profile={current.ref} avatar={current.spec.avatar} />}
                <select
                  className="st-input"
                  aria-label="Профиль"
                  value={selected}
                  disabled={writing}
                  onChange={(e) => {
                    setPlan(undefined);
                    report("");
                    pick(e.target.value);
                  }}
                >
                  <option value="" disabled>
                    Выберите профиль
                  </option>
                  {available.map((p) => (
                    <option key={profileKey(p.ref)} value={profileKey(p.ref)}>
                      {names.get(profileKey(p.ref))}
                    </option>
                  ))}
                </select>
              </div>
              <p>
                {!current
                  ? "Выберите, какому профилю разрешить доступ."
                  : granted
                    ? "У этого профиля уже есть доступ."
                    : "После подтверждения профиль сможет пользоваться плагином."}{" "}
                {current &&
                  current.ref.scope !== "project" &&
                  card.scope === "user" &&
                  "Доступ действует во всех проектах."}
              </p>
              {leadKey && selected !== leadKey && (
                <p>
                  В текущем чате выбран другой профиль. Для встроенного специалиста создайте копию в
                  настройках профилей.
                </p>
              )}
            </>
          )
        ) : (
          <>
            <h3 className="shop-ok">
              <Icon name="check" /> {done}
            </h3>
            <p>
              {current?.spec.name} · {card.name}
            </p>
            <button type="button" className="btn" onClick={() => finish("")}>
              Изменить доступ
            </button>
          </>
        ))}
      {plan && (
        <>
          {!!plan.change.issues.length && (
            <details>
              <summary>Состав и разрешения</summary>
              {plan.change.issues.map((issue) => (
                <p key={issue}>{issue}</p>
              ))}
            </details>
          )}
          <button
            type="button"
            className="btn shop-primary"
            disabled={!!busy}
            onClick={() => void run(apply, "write")}
          >
            {plan.action.action === "install"
              ? "Установить"
              : plan.action.action === "disable"
                ? "Отключить у профиля"
                : "Разрешить доступ"}
          </button>
        </>
      )}
      {card.installed && (
        <>
          {here && lead !== undefined && (
            <>
              <blockquote>{example}</blockquote>
              <button
                type="button"
                className="btn shop-primary"
                disabled={!!busy}
                onClick={() => {
                  if (!tryChat(card)) report("Сейчас чат недоступен. Скопируйте пример запроса.");
                }}
              >
                Попробовать в чате
              </button>
            </>
          )}
          <button
            type="button"
            className="btn btn--ghost"
            disabled={!!busy}
            onClick={() => manage(card)}
          >
            Настройки плагина
          </button>
        </>
      )}
      {busy && (
        <p role="status">
          {writing ? "Сохраняю…" : endpoint ? "Ожидаю ответ сервиса…" : "Проверяю состав…"}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {error && !endpoint && !card.installed && !plan && (
        <button
          className="btn"
          type="button"
          disabled={!!busy}
          onClick={() => void run((s) => inspect(s))}
        >
          Повторить
        </button>
      )}
    </dialog>
  );
}
function profileKeyOrEmpty(record?: ProfileRecord) {
  return record ? profileKey(record.ref) : "";
}
