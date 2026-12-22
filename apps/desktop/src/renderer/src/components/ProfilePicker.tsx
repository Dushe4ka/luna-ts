/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { LeadProfile, ProfileCard, ProfileChoice } from "@luna/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./Icon.tsx";
import { ProfileAvatar } from "./ProfileAvatar.tsx";
import { accessText, ProfileRecipients, ProfileTransfer } from "./ProfileTransfer.tsx";
import "../styles/profile-picker.css";

export type ProfileActions = {
  startProfileChat?: ((choice: ProfileChoice, summary?: string) => Promise<void>) | undefined;
  onProfiles?: (() => void) | undefined;
  profileRequest?: { id: string; card: ProfileCard } | null | undefined;
  onRequestHandled?: (() => void) | undefined;
};
type Props = ProfileActions & {
  client: LunaClient;
  sessionId: string;
  disabled: boolean;
  ready: boolean;
  openRequest?: (() => void) | undefined;
  current?: LeadProfile | undefined;
  currentModel?: string | undefined;
  reload: () => void;
  onBusy: (busy: boolean) => void;
  onSettings: () => void;
};
const statuses = {
  ready: "",
  removed: "сохранённая версия",
  changed: "есть обновление",
  blocked: "нужна проверка",
};
const choice = ({ record, reviewId }: ProfileCard): ProfileChoice => ({
  ref: record.ref,
  revision: record.revision,
  reviewId,
});
const scopes = { builtin: "Встроенный", user: "Личный", project: "Проектный" };

export function ProfilePicker({
  client,
  sessionId,
  disabled,
  current,
  currentModel,
  ready,
  openRequest,
  reload,
  onBusy,
  onSettings,
  startProfileChat,
  profileRequest,
  onRequestHandled,
}: Props) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [cards, setCards] = useState<ProfileCard[]>();
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<{ card: ProfileCard; history: boolean }>();
  const [busy, setBusy] = useState(false);
  const applying = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLFieldSetElement>(null);
  const id = useId();
  const name = current?.name ?? "Основной";
  const note = current ? statuses[current.status] : "";
  const primary = cards?.find(
    (c) => c.record.ref.scope === "builtin" && c.record.ref.id === "main",
  );
  const previous = current?.recipients ?? (current ? [] : primary?.recipients) ?? [];
  const title = note ? `${name} · ${note}` : name;

  useEffect(() => {
    if (!openRequest || !ready || disabled || busy) return;
    openRequest();
    trigger.current?.focus();
    if (open) return;
    setCards(undefined);
    setError("");
    setOpen(true);
  }, [openRequest, ready, disabled, busy, open]);

  useEffect(() => {
    if (!open) return;
    setDetails(false);
    let alive = true;
    client.profiles(sessionId).then(
      ({ cards }) => {
        if (alive) setCards(cards);
      },
      () => {
        if (alive) setError("Не удалось загрузить профили. Откройте список ещё раз.");
      },
    );
    function outside(event: Event) {
      const el = event.target as Node;
      if (!trigger.current?.contains(el) && !list.current?.contains(el)) setOpen(false);
    }
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const options = list.current?.querySelectorAll<HTMLButtonElement>(
          "button[aria-pressed]:not([disabled])",
        );
        if (!options?.length) return;
        if (!(document.activeElement instanceof HTMLButtonElement)) return;
        const index = Array.from(options).indexOf(document.activeElement);
        if (index < 0) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === "ArrowDown" ? 1 : -1;
        options[(index + step + options.length) % options.length]?.focus();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", handleKey);
    return () => {
      alive = false;
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [client, sessionId, open]);
  useEffect(() => {
    if (open && cards && document.activeElement === trigger.current) {
      const active = list.current?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:not([disabled])',
      );
      (active ?? list.current?.querySelector<HTMLButtonElement>("button:not([disabled])"))?.focus();
    }
  }, [cards, open]);

  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!restoreFocus.current || open || busy || dialog) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) trigger.current?.focus();
  }, [open, busy, dialog]);

  async function apply(
    card: ProfileCard,
    confirmHistory = false,
    transfer = false,
    summary?: string,
  ) {
    if (applying.current) return;
    setOpen(false);
    setError("");
    if (disabled || !ready) {
      setError("Дождитесь завершения текущей операции и повторите выбор.");
      return;
    }
    restoreFocus.current = open || !!dialog;
    applying.current = true;
    setBusy(true);
    onBusy(true);
    try {
      if (transfer) {
        if (!startProfileChat) throw new Error("unavailable");
        await startProfileChat(choice(card), summary);
      } else {
        const expected = current?.reviewId ?? null;
        if (confirmHistory) await client.applyProfile(sessionId, choice(card), expected, true);
        else await client.applyProfile(sessionId, choice(card), expected);
        reload();
      }
      setDialog(undefined);
    } catch (e) {
      const code = e instanceof ServerError ? e.code : undefined;
      if (
        !transfer &&
        (code === "profile_confirm_history" || code === "profile_new_chat_required")
      ) {
        setDialog({ card, history: code === "profile_confirm_history" });
      } else {
        if (!transfer) setDialog(undefined);
        reload();
        setError(
          code === "profile_busy"
            ? "Дождитесь окончания работы агента."
            : code === "profile_conflict"
              ? "Профиль изменился. Проверьте список и выберите заново."
              : "Проверьте модель и подключения в настройках профиля.",
        );
      }
    } finally {
      applying.current = false;
      setBusy(false);
      onBusy(false);
    }
  }
  const handled = useRef<Props["profileRequest"]>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: событие из настроек обрабатывается однократно
  useEffect(() => {
    if (!profileRequest || profileRequest === handled.current || !ready) return;
    handled.current = profileRequest;
    onRequestHandled?.();
    if (profileRequest.id === sessionId) void apply(profileRequest.card);
  }, [profileRequest, sessionId, ready]);

  return (
    <>
      <button
        type="button"
        className="badge profile-trigger"
        title={title}
        aria-label="Профиль агента"
        aria-description={title}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled || busy || !ready}
        ref={trigger}
        onClick={() => {
          setCards(undefined);
          setError("");
          setOpen(!open);
        }}
      >
        <ProfileAvatar profile={current?.ref} avatar={current?.avatar} size={22} />
        <span>{title}</span>
      </button>
      {open && (
        <fieldset className="menu profile-list" id={id} ref={list} aria-label="Профили агентов">
          <div className="profile-options">
            {cards?.length === 0 && <span role="status">Нет доступных профилей</span>}
            {!cards && !error && <span role="status">Загружаю профили…</span>}
            {cards?.map((card) => {
              const { ref, spec } = card.record;
              const active = current
                ? current.reviewId === card.reviewId &&
                  current.ref.scope === ref.scope &&
                  current.ref.id === ref.id
                : ref.scope === "builtin" && ref.id === "main";
              const problem = card.blocked[0] ?? card.missing[0];
              const recipient = card.recipients[0];
              return (
                <div key={`${ref.scope}:${ref.id}`}>
                  <button
                    type="button"
                    className="menu__item"
                    aria-pressed={active}
                    disabled={!!problem}
                    onClick={() => {
                      if (active && (!current || current.status === "ready")) {
                        setOpen(false);
                        trigger.current?.focus();
                      } else void apply(card);
                    }}
                  >
                    <ProfileAvatar profile={ref} avatar={spec.avatar} size={36} />
                    <span className="profile-option__label">
                      <strong>{spec.name}</strong>
                      {ref.scope !== "builtin" && ` · ${scopes[ref.scope]}`}
                      <small>{problem ?? recipient?.model ?? accessText(spec.capabilities)}</small>
                    </span>
                    {active && <Icon name="check" size={16} />}
                  </button>
                  {details && (
                    <div className="profile-option__details">
                      <div>{accessText(spec.capabilities)}</div>
                      <ProfileRecipients recipients={card.recipients} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="profile-list__actions">
            {!!cards?.length && (
              <button
                type="button"
                className="menu__item"
                aria-expanded={details}
                onClick={() => setDetails(!details)}
              >
                {details ? "Скрыть детали" : "Подробности"}
              </button>
            )}
            <button
              type="button"
              className="menu__item"
              onClick={() => {
                setOpen(false);
                onSettings();
              }}
            >
              Настроить профили
            </button>
          </div>
        </fieldset>
      )}
      {error && !dialog && (
        <span role="alert" className="composer__hint">
          {error}
        </span>
      )}
      {dialog && (
        <ProfileTransfer
          error={error}
          busy={busy}
          previous={[name, currentModel, ...new Set(previous.map((r) => r.address))]
            .filter(Boolean)
            .join(" · ")}
          name={dialog.card.record.spec.name}
          profile={dialog.card.record.ref}
          avatar={dialog.card.record.spec.avatar}
          history={dialog.history}
          recipients={dialog.card.recipients}
          capabilities={dialog.card.record.spec.capabilities}
          onCancel={() => {
            if (!busy) {
              setDialog(undefined);
              setError("");
              trigger.current?.focus();
            }
          }}
          onProceed={(summary) => void apply(dialog.card, dialog.history, !dialog.history, summary)}
        />
      )}
    </>
  );
}
