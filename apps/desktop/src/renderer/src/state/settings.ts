// Настройки сервера (`GET/PATCH /settings`) для окна настроек и подсказок ленты и общий
// сигнал «настройки изменились».
import type { LunaClient, Settings, SettingsPatch } from "@luna/client";
import { readable } from "@luna/react";
import { useCallback, useEffect, useMemo, useState } from "react";

/** Подписчики «настройки изменились»: другие экземпляры настроек и состояние задач. */
const listeners = new Set<(source: symbol | null) => void>();

/**
 * Сообщить, что настройки изменились (после записи): всем перечитать их и `/state`.
 * `source` — экземпляр, который сам записал и уже держит ответ сервера: он не перечитывает.
 */
export function settingsChanged(source: symbol | null = null): void {
  for (const listener of [...listeners]) listener(source);
}

/** Подписаться на {@link settingsChanged}; возвращает отписку. */
export function onSettingsChanged(listener: (source: symbol | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Текст ошибки по-русски (коды сервера переводит `readable`). */
export const errorText = (err: unknown): string =>
  readable(err instanceof Error ? err : String(err));

export interface SettingsApi {
  /** `null` — ещё не получены (или нет связи). */
  settings: Settings | null;
  /** Ошибка чтения настроек по-русски. */
  error: string | null;
  /** Имена своих серверов модели. */
  customProviders: ReadonlySet<string>;
  /** Изменить настройки; ошибка сервера — исключение (`readable` даст текст). */
  patch(patch: SettingsPatch): Promise<Settings>;
}

/**
 * Настройки сервера. Перечитываются при смене клиента и по {@link settingsChanged}; после
 * своей записи сигнал получают все экземпляры (окно настроек, подсказки ленты, строка статуса).
 */
export function useSettings(client: LunaClient | null): SettingsApi {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // свой знак: ответ своей записи уже в состоянии, повторный GET не нужен
  const [self] = useState(() => Symbol("settings"));

  useEffect(
    () =>
      onSettingsChanged((source) => {
        if (source !== self) setVersion((v) => v + 1);
      }),
    [self],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` — повод перечитать
  useEffect(() => {
    if (client === null) return;
    let alive = true;
    client.getSettings().then(
      (next) => {
        if (!alive) return;
        setSettings(next);
        setError(null);
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [client, version]);

  const patch = useCallback(
    async (body: SettingsPatch) => {
      if (client === null) throw new Error("Нет связи с Luna.");
      const next = await client.patchSettings(body);
      setSettings(next);
      settingsChanged(self);
      return next;
    },
    [client, self],
  );

  const customProviders = useMemo(
    () =>
      new Set((settings?.providers ?? []).filter((p) => p.kind === "custom").map((p) => p.name)),
    [settings],
  );

  return { settings, error, customProviders, patch };
}
