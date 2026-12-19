/** @jsxImportSource react */
// Окно настроек поверх «Мастерской»: разделы слева, содержимое справа (спека «Настройки»).
// Настройки агента идут через сервер (`/settings`, `/permissions`, `/credentials`); внешний
// вид — настройки окна. Esc и «Назад» возвращают в «Мастерскую».
import type { LunaClient } from "@luna/client";
import { type ReactNode, useEffect } from "react";
import { Icon } from "../components/Icon.tsx";
import type { AppearanceApi } from "../state/appearance.ts";
import type { OpenTask } from "../state/projects.ts";
import { useSettings } from "../state/settings.ts";
import { Access } from "./settings/Access.tsx";
import { Appearance, type ThemeControl } from "./settings/Appearance.tsx";
import { Extensions } from "./settings/Extensions.tsx";
import { Guide } from "./settings/Guide.tsx";
import { ModelServer } from "./settings/ModelServer.tsx";
import { Offline } from "./settings/Offline.tsx";
import { Preview } from "./settings/Preview.tsx";
import { Projects } from "./settings/Projects.tsx";

export type SettingsSection =
  | "guide"
  | "extensions"
  | "model"
  | "offline"
  | "access"
  | "projects"
  | "preview"
  | "appearance";

export const SECTIONS: readonly { id: SettingsSection; label: string }[] = [
  { id: "model", label: "Модель и сервер" },
  { id: "offline", label: "Без интернета" },
  { id: "access", label: "Доступ" },
  { id: "extensions", label: "Скилы и MCP" },
  { id: "projects", label: "Проекты" },
  { id: "preview", label: "Предпросмотр" },
  { id: "appearance", label: "Внешний вид" },
  { id: "guide", label: "Быстрый старт" },
];

export interface SettingsProps {
  /** `null` — связь потеряна: настройки агента недоступны, внешний вид — работает. */
  client: LunaClient | null;
  section: SettingsSection | "welcome";
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
  theme: ThemeControl;
  appearance: AppearanceApi;
  /** Открытая задача «Мастерской» (предупреждения офлайна для её проекта). */
  task: OpenTask | null;
}

export function Settings({
  client,
  section,
  onSection,
  onClose,
  theme,
  appearance,
  task,
}: SettingsProps) {
  const { settings, error, patch } = useSettings(client);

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
    case "extensions":
      panel = <Extensions key={task?.id} client={client} task={task} onClose={onClose} />;
      break;
    case "projects":
      panel = <Projects client={client} />;
      break;
    case "preview":
      panel = <Preview />;
      break;
    case "appearance":
      panel = <Appearance theme={theme} {...appearance} />;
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
        {showAgentStatus && error !== null && client !== null && (
          <p className="st-outcome st-outcome--error" role="alert">
            Не удалось прочитать настройки: {error}
          </p>
        )}
        <div className="settings__layout">
          <nav className="settings__nav" aria-label="Разделы настроек">
            {SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="settings__nav-item"
                aria-current={item.id === section ? "page" : undefined}
                onClick={() => onSection(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          {panel}
        </div>
      </div>
    </section>
  );
}
