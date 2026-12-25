/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState } from "react";
import type { BackgroundPatch, BackgroundSettings, Platform } from "../../../../shared/bridge.ts";
import { type Outcome, OutcomeLine, Switch } from "./controls.tsx";

const closeHint: Record<Exclude<Platform, "linux">, string> = {
  darwin:
    "После закрытия окна Luna по умолчанию остаётся в Dock. Чтобы закрыть приложение, нажмите Cmd+Q.",
  win32:
    "При активном расписании Luna после закрытия окна остаётся в трее. Выйти можно через меню значка.",
};

interface Props {
  platform: Exclude<Platform, "linux">;
  read: () => Promise<BackgroundSettings>;
  save: (patch: BackgroundPatch) => Promise<BackgroundSettings>;
}

/** Обе операции возвращают фактическое состояние приложения, включая поддержку автозапуска. */
export function BackgroundControls({ platform, read, save }: Props) {
  const [settings, setSettings] = useState<BackgroundSettings | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const request = useRef(0);
  const update = useCallback(
    async (patch?: BackgroundPatch) => {
      const id = ++request.current;
      setOutcome({ kind: "busy", text: patch ? "Сохраняю…" : "Загружаю настройки запуска…" });
      try {
        const next = await (patch ? save(patch) : read());
        if (id !== request.current) return;
        setSettings(next);
        setOutcome(null);
      } catch {
        if (id !== request.current) return;
        setOutcome({
          kind: "error",
          text: patch
            ? "Не удалось сохранить настройку. Попробуйте ещё раз."
            : "Не удалось загрузить настройки запуска.",
        });
      }
    },
    [read, save],
  );

  useEffect(() => {
    void update();
    return () => {
      request.current++;
    };
  }, [update]);

  const disabled = !settings || outcome?.kind === "busy";
  return (
    <>
      <Switch
        label="Работать в фоновом режиме"
        hint={`${closeHint[platform]} Даже без этого режима Luna дождётся завершения текущих задач.`}
        checked={settings?.background ?? true}
        disabled={disabled}
        onChange={(background) => void update({ background })}
      />
      <Switch
        label="Оставлять сервер после выхода"
        hint="Расписания продолжат работать даже после выхода из Luna. Для остановки сервера выключите эту опцию и выйдите из приложения."
        checked={settings?.keepServer ?? true}
        disabled={disabled}
        onChange={(keepServer) => void update({ keepServer })}
      />
      <Switch
        label="Запускать при входе в систему"
        hint={
          settings?.supported === false
            ? "Автозапуск недоступен в этой системе."
            : "Luna запустится без открытия окна."
        }
        checked={settings?.autoStart ?? false}
        disabled={disabled || !settings?.supported}
        onChange={(autoStart) => void update({ autoStart })}
      />
      <OutcomeLine outcome={outcome} />
      {!settings && outcome?.kind === "error" && (
        <button type="button" className="btn btn--small" onClick={() => void update()}>
          Повторить
        </button>
      )}
    </>
  );
}
