// Настройки сервера (`GET/PATCH /settings`) для окна настроек и подсказок ленты, общий
// сигнал «настройки изменились» и папка, через которую сохраняется ключ провайдера.
import type { LunaClient, Settings, SettingsPatch } from "@luna/client";
import { readable } from "@luna/react";
import { useCallback, useEffect, useMemo, useState } from "react";

/** Подписчики «настройки изменились»: другие экземпляры настроек и состояние задач. */
const listeners = new Set<() => void>();

/** Сообщить, что настройки изменились (после записи): всем перечитать их и `/state`. */
export function settingsChanged(): void {
  for (const listener of [...listeners]) listener();
}

/** Подписаться на {@link settingsChanged}; возвращает отписку. */
export function onSettingsChanged(listener: () => void): () => void {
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

  useEffect(() => onSettingsChanged(() => setVersion((v) => v + 1)), []);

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
      settingsChanged();
      return next;
    },
    [client],
  );

  const customProviders = useMemo(
    () =>
      new Set((settings?.providers ?? []).filter((p) => p.kind === "custom").map((p) => p.name)),
    [settings],
  );

  return { settings, error, customProviders, patch };
}

/** Нет ни одной доверенной папки, через которую сервер примет ключ. */
export const NO_KEY_FOLDER =
  "Ключ сохранится после первой беседы в «Личном» или после того, как вы откроете папку проекта.";

/**
 * Папка для `POST /credentials` (сервер проверяет доверие к ней; сам ключ общий для всех
 * папок): «Личное», если оно уже есть в проектах; иначе папка «Личного» из настроек — её
 * доверяют через `POST /projects` (сервер не создаёт папку: несуществующую он отклонит);
 * иначе — любой существующий проект.
 */
export async function keyFolder(client: LunaClient, personalDir: string | null): Promise<string> {
  const projects = await client.listProjects();
  const personal = projects.find((p) => p.kind === "personal");
  if (personal !== undefined) return personal.workdir;
  if (personalDir !== null && personalDir !== "") {
    try {
      return (await client.addProject(personalDir)).workdir;
    } catch {
      // папки «Личного» ещё нет (создаётся с первой беседой) — пробуем проекты
    }
  }
  const project = projects.find((p) => p.exists);
  if (project !== undefined) return project.workdir;
  throw new Error(NO_KEY_FOLDER);
}
