/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import { ServiceFields, type ServiceState, sameService } from "@luna/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";

const errors: Record<string, string> = {
  service_auth: "Сервер отклонил вход. Проверьте способ входа и учётные данные.",
  service_start: "Не удалось запустить встроенный MCP. Проверьте комплектность установки Luna.",
  service_failed: "Нет ответа от сервиса. Проверьте адрес и доступ к сети организации.",
  service_conflict: "Настройки уже изменились. Закройте это окно и откройте заново.",
  service_credentials: "Введите учётные данные для этого подключения.",
  invalid_service: "Проверьте адрес, параметры входа и время ожидания.",
  service_unavailable:
    "Не удалось открыть или сохранить профиль Windows. Проверьте доступ к папке настроек.",
};

export function ServiceEditor({
  client,
  session,
  title,
  shadowed,
  close,
}: {
  client: LunaClient;
  session: string;
  title: string;
  shadowed: boolean;
  close: (changed: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [initial, setInitial] = useState<ServiceState>();
  const [fields, setFields] = useState<ServiceFields>();
  const [secret, setSecret] = useState("");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState<"test" | "save" | "clear">();
  const [confirm, setConfirm] = useState<"clear" | "discard">();
  const [error, setError] = useState<{ message: string; field?: string }>();
  const [checked, setChecked] = useState(false);
  const probe = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    client.serviceSettings(session, { action: "read" }, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        const { url, auth, user, verify, ca, timeout } = value;
        setInitial(value);
        setFields({ url, auth, user, verify, ca, timeout });
      },
      () => {
        if (!controller.signal.aborted)
          setError({
            message:
              "Не удалось прочитать настройки подключения. Закройте окно и повторите попытку.",
          });
      },
    );
    return () => {
      controller.abort();
      probe.current?.abort();
    };
  }, [client, session]);
  useLayoutEffect(() => {
    if (pending || !error?.field) return;
    const el = dialog.current?.querySelector<HTMLElement>(`#service-${error.field}`);
    const details = el?.closest("details");
    if (details) details.open = true;
    el?.focus();
  }, [pending, error]);
  const same = initial && fields && sameService(initial, fields);
  const reuse = same && initial?.hasSecret;
  const secretName =
    fields?.auth === "token" ? "токен" : fields?.auth === "cookie" ? "Cookie" : "пароль";
  const toggleLabel = `${visible ? "Скрыть" : "Показать"} ${secretName}`;
  const dirty = initial && fields && (!same || initial.timeout !== fields.timeout || !!secret);
  function reset() {
    setError(undefined);
    setChecked(false);
    setConfirm(undefined);
  }
  function change(patch: Partial<ServiceFields>) {
    if (!fields) return;
    const next = { ...fields, ...patch };
    // Привязка сохранённого секрета строже: sameService учитывает ещё и настройки TLS.
    if (next.url !== fields.url || next.auth !== fields.auth || next.user !== fields.user) {
      setSecret("");
      setVisible(false);
    }
    setFields(next);
    reset();
  }
  function dismiss() {
    if (pending === "test") {
      probe.current?.abort();
      return;
    }
    if (pending) return;
    if (confirm) setConfirm(undefined);
    else if (dirty) setConfirm("discard");
    else close(false);
  }
  async function run(action: "test" | "save" | "clear") {
    if (!fields || !initial || pending) return;
    reset();
    const { revision } = initial;
    const parsed = ServiceFields.safeParse({
      ...fields,
      user: fields.auth === "password" ? fields.user : "",
      ca: fields.verify ? fields.ca : "",
    });
    function invalid(field: string, message: string) {
      setError({ field, message });
    }
    if (action !== "clear") {
      if (!parsed.success) {
        const id = String(parsed.error.issues[0]?.path[0]);
        return invalid(
          id,
          id === "url"
            ? "Введите HTTPS-адрес без логина, пароля и параметров запроса."
            : id === "timeout"
              ? "Укажите от 1 до 600 секунд."
              : "Проверьте значение поля.",
        );
      }
      if (fields.auth === "password" && !fields.user.trim())
        return invalid("user", "Введите логин.");
      if (fields.auth !== "none" && !reuse && !secret.trim())
        return invalid(
          "secret",
          initial.hasSecret
            ? `Настройки подключения изменились. Введите ${secretName} заново.`
            : `Введите ${secretName}.`,
        );
    }
    const controller = new AbortController();
    if (action === "test") probe.current = controller;
    setVisible(false);
    setPending(action);
    try {
      await client.serviceSettings(
        session,
        action === "clear"
          ? { action, revision }
          : { action, revision, ...(parsed.data ?? fields), secret },
        controller.signal,
      );
      if (action !== "test") close(true);
      else if (!controller.signal.aborted) setChecked(true);
    } catch (e) {
      if (controller.signal.aborted) return;
      const code = e instanceof ServerError ? e.code : undefined;
      if (code === "service_tls") {
        invalid(
          fields.verify ? "ca" : "verify",
          fields.verify
            ? "Не удалось проверить сертификат сервера (TLS). Укажите путь к сертификату CA вашей организации и повторите проверку."
            : "Ошибка TLS. Включите проверку сертификата и укажите путь к сертификату CA вашей организации.",
        );
      } else {
        setError({
          message:
            (code && errors[code]) ||
            "Операция не завершена. Проверьте подключение и повторите попытку.",
        });
      }
    } finally {
      probe.current = null;
      setPending(undefined);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="skill-editor service-editor"
      aria-labelledby="service-title"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          dismiss();
        }
      }}
    >
      <header>
        <div>
          <h2 id="service-title">{title}</h2>
          <div className="st-hint">Для всех проектов · Профиль Windows</div>
        </div>
        <button
          type="button"
          className="btn btn--ghost"
          aria-label="Закрыть настройки подключения"
          title="Закрыть настройки подключения"
          disabled={!!pending && pending !== "test"}
          onClick={dismiss}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      {!fields && !error && <div role="status">Загружаю настройки…</div>}
      {fields && initial && (
        <div className="service-scroll">
          <fieldset className="service-fields" disabled={!!pending || !!confirm}>
            {initial.unreadable && (
              <div role="alert">
                Профиль не читается. Введите данные заново или удалите подключение.
              </div>
            )}
            {shadowed && (
              <div className="st-hint">
                После сохранения Luna будет использовать это подключение вместо одноимённого MCP.
                Его настройки сохранятся.
              </div>
            )}
            <div className="st-field">
              <label htmlFor="service-url">Адрес сервера</label>
              <input
                className="st-input"
                type="url"
                id="service-url"
                autoComplete="off"
                spellCheck={false}
                value={fields.url}
                onChange={(e) => change({ url: e.target.value })}
              />
            </div>
            <div className="st-field">
              <label htmlFor="service-auth">Способ входа</label>
              <select
                id="service-auth"
                className="st-input"
                value={fields.auth}
                onChange={(e) =>
                  change({ auth: e.target.value as ServiceFields["auth"], user: "" })
                }
              >
                <option value="password">Логин и пароль</option>
                <option value="token">Токен</option>
                <option value="cookie">Cookie</option>
                <option value="none">Без авторизации</option>
              </select>
            </div>
            {fields.auth === "password" && (
              <div className="st-field">
                <label htmlFor="service-user">Логин</label>
                <input
                  className="st-input"
                  id="service-user"
                  autoComplete="off"
                  spellCheck={false}
                  value={fields.user}
                  onChange={(e) => change({ user: e.target.value })}
                />
              </div>
            )}
            {fields.auth !== "none" && (
              <div className="st-field service-credential">
                <div className="service-secret-heading">
                  <label htmlFor="service-secret">
                    {secretName.charAt(0).toUpperCase() + secretName.slice(1)}
                  </label>
                  <span className="st-hint service-eye-hint" aria-hidden="true">
                    {toggleLabel}
                  </span>
                </div>
                <div className="service-secret">
                  <input
                    className="st-input"
                    id="service-secret"
                    type={visible ? "text" : "password"}
                    spellCheck={false}
                    autoComplete="new-password"
                    maxLength={16384}
                    value={secret}
                    placeholder={
                      reuse
                        ? "Оставьте пустым, чтобы не менять"
                        : initial.hasSecret
                          ? "Введите заново"
                          : ""
                    }
                    onChange={(e) => {
                      setSecret(e.target.value);
                      if (!e.target.value) setVisible(false);
                      reset();
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn--ghost service-eye"
                    aria-label={toggleLabel}
                    aria-controls="service-secret"
                    disabled={!secret}
                    onClick={() => setVisible(!visible)}
                  >
                    <svg
                      width="20"
                      height="20"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                      <circle cx="12" cy="12" r="3" />
                      {visible && <path d="M3 3l18 18" />}
                    </svg>
                  </button>
                </div>
                <span className="st-hint">Данные шифруются для вашей учётной записи Windows.</span>
              </div>
            )}
            <details>
              <summary>Сертификат и время ожидания</summary>
              <label className="service-check">
                <input
                  type="checkbox"
                  id="service-verify"
                  aria-describedby={error?.field === "verify" ? "service-error" : undefined}
                  checked={fields.verify}
                  onChange={(e) => change({ verify: e.target.checked, ca: "" })}
                />
                Проверять сертификат сервера
              </label>
              {fields.verify ? (
                <div className="st-field">
                  <label htmlFor="service-ca">Путь к сертификату CA · необязательно</label>
                  <input
                    className="st-input"
                    id="service-ca"
                    aria-describedby={error?.field === "ca" ? "service-error" : undefined}
                    placeholder="C:\certs\ca.pem"
                    value={fields.ca}
                    onChange={(e) => change({ ca: e.target.value })}
                  />
                </div>
              ) : (
                <p className="st-outcome st-outcome--error" role="alert">
                  Без проверки сертификата данные входа могут попасть на поддельный сервер.
                </p>
              )}
              <div className="st-field">
                <label htmlFor="service-timeout">Время ожидания запроса, сек.</label>
                <input
                  className="st-input"
                  id="service-timeout"
                  min={1}
                  max={600}
                  type="number"
                  value={fields.timeout || ""}
                  onChange={(e) => change({ timeout: Number(e.target.value) })}
                />
              </div>
            </details>
            {initial.saved && (
              <button
                type="button"
                className="btn btn--ghost service-clear"
                onClick={() => setConfirm("clear")}
              >
                Удалить подключение
              </button>
            )}
          </fieldset>
        </div>
      )}
      {error && (
        <div id="service-error" className="st-outcome st-outcome--error" role="alert">
          {error.message}
        </div>
      )}
      {checked && (
        <div role="status" className="st-hint st-hint--ok">
          Сервис ответил на проверку. Данные пока не сохранены.
        </div>
      )}
      {confirm ? (
        <footer>
          <span>
            {confirm === "clear"
              ? "Отключить MCP и удалить сохранённые данные?"
              : "Закрыть без сохранения?"}
          </span>
          <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
            Отмена
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => (confirm === "clear" ? void run("clear") : close(false))}
          >
            {confirm === "clear" ? "Удалить" : "Закрыть"}
          </button>
        </footer>
      ) : (
        fields && (
          <footer>
            <button
              type="button"
              className="btn"
              disabled={!!pending && pending !== "test"}
              onClick={() => (pending === "test" ? dismiss() : void run("test"))}
            >
              {pending === "test" ? "Отменить проверку" : "Проверить"}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={!!pending}
              onClick={() => void run("save")}
            >
              {pending === "save" ? "Сохраняю…" : "Сохранить и включить"}
            </button>
          </footer>
        )
      )}
    </dialog>
  );
}
