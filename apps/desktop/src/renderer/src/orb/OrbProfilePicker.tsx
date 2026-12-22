/** @jsxImportSource react */
import type { TurnAuthor } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import type { OrbProfileResult, QuickProps } from "../../../shared/orb.ts";
import { Icon } from "../components/Icon.tsx";
import { ProfileAvatar } from "../components/ProfileAvatar.tsx";

export function OrbName({ person }: { person: TurnAuthor }) {
  return (
    <>
      <ProfileAvatar profile={person.ref} avatar={person.avatar} size={28} />
      <bdi>{person.name}</bdi>
    </>
  );
}

export function OrbProfilePicker({
  lead,
  disabled,
  load,
  openChat,
  focusInput,
}: {
  lead: TurnAuthor;
  disabled: boolean;
  load: QuickProps["onProfiles"];
  openChat: () => void;
  focusInput: () => void;
}) {
  const [data, setData] = useState<OrbProfileResult | null>(null);
  const [open, setOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLFieldSetElement>(null);
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  useEffect(() => {
    if (!data || !open) return;
    const el = list.current;
    const focus =
      el?.querySelector<HTMLButtonElement>("button[aria-pressed=true]:enabled") ??
      el?.querySelector<HTMLButtonElement>("button:enabled");
    focus?.focus();
  }, [data, open]);
  function close() {
    request.current++;
    setData(null);
    setOpen(false);
    trigger.current?.focus();
  }
  async function choose(key?: string) {
    if (!load || applying) return;
    const id = ++request.current;
    setOpen(true);
    setApplying(!!key);
    setData(null);
    const result = await load(key);
    if (request.current !== id) return;
    setApplying(false);
    if ("applied" in result) {
      close();
      requestAnimationFrame(focusInput);
    } else setData(result);
  }
  return (
    <>
      <button
        type="button"
        className="oq-profile"
        ref={trigger}
        aria-label={`Профиль агента · ${lead.name}`}
        title={`Ответит ${lead.name}`}
        disabled={disabled || !load || applying}
        aria-expanded={open}
        onClick={() => (open ? close() : void choose())}
        onKeyDown={(e) => {
          if (open && e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
      >
        <OrbName person={lead} />
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path d="M3 6l5 5 5-5" strokeWidth="1.6" />
        </svg>
      </button>
      {open && (
        <fieldset
          className="oq-profiles"
          ref={list}
          aria-label="Кто ответит"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !applying) {
              e.preventDefault();
              close();
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"),
              );
              const i =
                document.activeElement instanceof HTMLButtonElement
                  ? buttons.indexOf(document.activeElement)
                  : -1;
              if (i >= 0) {
                e.preventDefault();
                buttons[
                  (i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
                ]?.focus();
              }
            }
          }}
        >
          {!data && <span role="status">{applying ? "Меняю профиль…" : "Загружаю профили…"}</span>}
          {data &&
            "options" in data &&
            (data.options.length ? (
              data.options.map((option) => (
                <button
                  type="button"
                  className="oq-option"
                  key={option.key}
                  aria-pressed={option.active}
                  disabled={option.disabled}
                  onClick={() => (option.active ? close() : void choose(option.key))}
                >
                  <OrbName person={option} />
                  {option.disabled ? (
                    <small>Недоступен</small>
                  ) : option.active ? (
                    <Icon name="check" size={16} />
                  ) : (
                    option.ref.scope !== "builtin" && (
                      <small>{option.ref.scope === "project" ? "Проектный" : "Личный"}</small>
                    )
                  )}
                </button>
              ))
            ) : (
              <span role="status">Нет доступных профилей</span>
            ))}
          {data && "error" in data && (
            <>
              <span role="alert">{data.error}</span>
              {data.openChat && (
                <button
                  type="button"
                  className="oq-option"
                  onClick={() => {
                    close();
                    openChat();
                  }}
                >
                  Открыть чат в Luna
                </button>
              )}
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
