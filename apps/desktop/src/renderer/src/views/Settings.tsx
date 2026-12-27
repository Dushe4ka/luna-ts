/** @jsxImportSource react */
// Окно настроек поверх «Мастерской»: разделы слева, содержимое справа (спека «Настройки»).
// Настройки агента идут через сервер (`/settings`, `/permissions`, `/credentials`); внешний
// вид — настройки окна. Esc и «Назад» возвращают в «Мастерскую».
import type { LunaClient } from "@luna/client";
import type { ProfileCard } from "@luna/protocol";
import { type ReactNode, useContext, useEffect, useRef } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { Icon } from "../components/Icon.tsx";
import type { AppearanceApi } from "../state/appearance.ts";
import { ChannelOffline, useChannel } from "../state/channel.ts";
import { useTaskState } from "../state/commands.ts";
import type { OpenTask } from "../state/projects.ts";
import { useSettings } from "../state/settings.ts";
import { Access } from "./settings/Access.tsx";
import { Appearance, type ThemeControl } from "./settings/Appearance.tsx";
import { Extensions } from "./settings/Extensions.tsx";
import { Guide } from "./settings/Guide.tsx";
import { ModelServer } from "./settings/ModelServer.tsx";
import { Offline } from "./settings/Offline.tsx";
import { Preview } from "./settings/Preview.tsx";
import { Profiles } from "./settings/Profiles.tsx";
import { Projects } from "./settings/Projects.tsx";
import { Telegram } from "./settings/Telegram.tsx";

export type SettingsSection =
  | "guide"
  | "profiles"
  | "extensions"
  | "model"
  | "offline"
  | "access"
  | "projects"
  | "telegram"
  | "preview"
  | "appearance";

export const SECTIONS: readonly { id: SettingsSection; label: string }[] = [
  { id: "model", label: "Модель и сервер" },
  { id: "offline", label: "Без интернета" },
  { id: "access", label: "Доступ" },
  { id: "profiles", label: "Профили агентов" },
  { id: "extensions", label: "Плагины" },
  { id: "projects", label: "Проекты" },
  { id: "telegram", label: "Telegram" },
  { id: "preview", label: "Предпросмотр" },
  { id: "appearance", label: "Внешний вид" },
  { id: "guide", label: "Быстрый старт" },
];

export interface SettingsProps {
  /** `null` — связь потеряна: настройки агента недоступны, внешний вид — работает. */
  client: LunaClient | null;
  bridge?: LunaBridge;
  onApply?: ((card: ProfileCard) => void) | undefined;
  section: SettingsSection | "welcome";
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
  theme: ThemeControl;
  appearance: AppearanceApi;
  /** Открытая задача «Мастерской» (предупреждения офлайна для её проекта). */
  task: OpenTask | null;
}

function ProfileSettings({
  client,
  task,
  bridge,
  active,
  onExtensions,
  onApply,
}: {
  client: LunaClient;
  task: OpenTask | null;
  bridge: LunaBridge;
  active: boolean;
  onExtensions: () => void;
  onApply: SettingsProps["onApply"];
}) {
  const { state } = useTaskState(
    active && task ? client : null,
    task?.id ?? "",
    task?.workdir ?? "",
    !task,
    null,
  );
  return (
    <Profiles
      client={client}
      sessionId={task?.id ?? null}
      bridge={bridge}
      active={active}
      onExtensions={onExtensions}
      onApply={task ? onApply : undefined}
      current={state?.leadProfile}
    />
  );
}

export function Settings({
  client,
  bridge = window.luna,
  onApply,
  section,
  onSection,
  onClose,
  theme,
  appearance,
  task,
}: SettingsProps) {
  const profilesOpen = section === "profiles";
  const showProfilePanel = profilesOpen || section === "extensions";
  const previousSection = useRef<SettingsSection>("model");
  function changeSection(next: SettingsSection) {
    if (next === "extensions" && section !== "extensions" && section !== "welcome")
      previousSection.current = section;
    onSection(next);
  }
  const extensionsButton = useRef<HTMLButtonElement>(null);
  const { settings, error, patch } = useSettings(showProfilePanel ? null : client);
  const offline = useContext(ChannelOffline);
  const online = showProfilePanel ? offline === false : !error && settings?.offline === false;
  const channel = useChannel(online && section !== "welcome" ? client : null);

  // Esc закрывает настройки, если поверх нет диалога (у диалога свой Esc)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  if (section === "welcome") {
    return (
      <main className="settings guide-welcome">
        <Guide onClose={onClose} />
      </main>
    );
  }

  let panel: ReactNode;
  switch (section) {
    case "guide":
      panel = <Guide onClose={onClose} />;
      break;
    case "model":
      panel = <ModelServer client={client} settings={settings} patch={patch} />;
      break;
    case "offline":
      panel = <Offline client={client} settings={settings} patch={patch} task={task} />;
      break;
    case "access":
      panel = <Access client={client} settings={settings} patch={patch} />;
      break;
    case "profiles":
      panel = null;
      break;
    case "extensions":
      panel = (
        <Extensions
          key={task?.id}
          client={client}
          bridge={bridge}
          onExit={() => {
            onSection(previousSection.current);
            extensionsButton.current?.focus();
          }}
          onProfiles={() => onSection("profiles")}
          task={task}
          onClose={onClose}
        />
      );
      break;
    case "projects":
      panel = <Projects client={client} />;
      break;
    case "telegram":
      panel =
        client && channel.visible && channel.status ? (
          <Telegram client={client} bridge={bridge} channel={channel} status={channel.status} />
        ) : (
          <p className="st-hint" role="status">
            Настройки канала недоступны.
          </p>
        );
      break;
    case "preview":
      panel = <Preview client={client} />;
      break;
    case "appearance":
      panel = <Appearance bridge={bridge} theme={theme} {...appearance} />;
      break;
  }

  const showAgentStatus = section !== "guide" && section !== "preview";
  return (
    <section className="settings" aria-label="Настройки">
      <div className="settings__inner">
        <header className="settings__bar">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            <Icon name="back" size={16} />
            Назад
          </button>
          <h1 className="settings__title">Настройки</h1>
        </header>
        {showAgentStatus && client === null && section !== "appearance" && (
          <p className="st-outcome st-outcome--error" role="status">
            Нет связи с Luna — настройки агента изменить нельзя.
          </p>
        )}
        {showAgentStatus && !showProfilePanel && error !== null && client !== null && (
          <p className="st-outcome st-outcome--error" role="alert">
            Не удалось прочитать настройки: {error}
          </p>
        )}
        <div className="settings__layout">
          <nav className="settings__nav" aria-label="Разделы настроек">
            {SECTIONS.filter((item) => item.id !== "telegram" || channel.visible).map((item) => (
              <button
                key={item.id}
                ref={item.id === "extensions" ? extensionsButton : undefined}
                type="button"
                className="settings__nav-item"
                aria-current={item.id === section ? "page" : undefined}
                onClick={() => changeSection(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          {/* Один экземпляр редактора для перехода к расширениям и обратно. */}
          {client && showProfilePanel && (
            <ProfileSettings
              client={client}
              task={task}
              bridge={bridge}
              active={profilesOpen}
              onExtensions={() => {
                changeSection("extensions");
                extensionsButton.current?.focus();
              }}
              onApply={onApply}
            />
          )}
          {panel}
        </div>
      </div>
    </section>
  );
}
