/** @jsxImportSource react */

import type { ProfileCard } from "@luna/protocol";
import { useCallback, useEffect, useState } from "react";
import type { LunaBridge, ServerState } from "../../shared/bridge.ts";
import { Composer } from "./components/Composer.tsx";
import { ConstellationBackground } from "./components/ConstellationBackground.tsx";
import { MaterialImageClient } from "./components/FilePreview.tsx";
import { useOrbPrefs } from "./orb/preferences.ts";
import { useAppearance } from "./state/appearance.ts";
import { ChannelOffline } from "./state/channel.ts";
import { defaultMakeClient, type MakeClient, useConnection } from "./state/connection.ts";
import { type StartTarget, useFirstRun } from "./state/firstRun.ts";
import type { OpenTask } from "./state/projects.ts";
import { useSessionCache } from "./state/session-cache.ts";
import { useSettings } from "./state/settings.ts";
import { useTheme } from "./state/theme.ts";
import { Chat } from "./views/Chat.tsx";
import {
  Connecting,
  type ConnectingAction,
  ConnectingScreen,
  LostBanner,
} from "./views/Connecting.tsx";
import { Settings, type SettingsSection } from "./views/Settings.tsx";
import { Extensions } from "./views/settings/Extensions.tsx";
import { Wizard } from "./views/Wizard.tsx";
import { type StoreTarget, type TaskSlot, Workshop } from "./views/Workshop.tsx";

/** Экран, который держится на время «Повторить» / «Остановить другую версию». */
type HeldState = Extract<ServerState, { kind: "failed" } | { kind: "busy-other" }>;

interface AppProps {
  bridge?: LunaBridge;
  makeClient?: MakeClient;
}

/**
 * Брошенный в окно файл ничего не делает, пока его не принял кто-то внутри («Мастерская»
 * слушает документ — он раньше окна): без этого Electron открыл бы файл вместо приложения
 * (экраны подключения, мастер). Слушаем `window` — уже после всех обработчиков документа.
 */
function useDropGuard(): void {
  useEffect(() => {
    // только файлы: текст и ссылки в поля ввода перетаскиваются как обычно
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const onDragOver = (event: DragEvent) => {
      if (event.defaultPrevented || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    const onDrop = (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
}

export function App({ bridge = window.luna, makeClient = defaultMakeClient }: AppProps) {
  const theme = useTheme();
  const appearance = useAppearance();
  const { state, client } = useConnection(bridge, makeClient);
  useDropGuard();
  // свои серверы модели — для подсказки под ошибкой «сервер недоступен»
  const { settings, error: settingsError, customProviders } = useSettings(client);
  // мастер первого запуска: решение по первым настройкам; после него «Мастерская» начинает
  // с выбранной папки или новой задачи
  const firstRun = useFirstRun(settings, settingsError);
  const [start, setStart] = useState<StartTarget | null>(null);
  const finishWizard = useCallback(
    (target: StartTarget) => {
      setStart(target);
      firstRun.finish();
      setSection("welcome");
    },
    [firstRun.finish],
  );
  // открытый раздел настроек; `null` — настройки закрыты
  const [section, setSection] = useState<SettingsSection | "welcome" | StoreTarget | null>(null);
  const [request, setRequest] = useState<{ id: string; card: ProfileCard } | null>(null);
  const clearRequest = useCallback(() => setRequest(null), []);
  const [orbPrefs] = useOrbPrefs();
  useEffect(() => {
    bridge.orbCommand?.({
      type: "configure",
      prefs: { ...orbPrefs, motion: orbPrefs.motion && !appearance.appearance.reduceMotion },
    });
  }, [bridge, orbPrefs, appearance.appearance.reduceMotion]);
  useEffect(
    () =>
      bridge.onOrb?.((event) => {
        if (event.type === "settings") setSection("appearance");
        if (event.type === "history" || event.type === "pasteMain" || event.type === "window")
          setSection(null);
      }),
    [bridge],
  );
  const openSettings = useCallback(() => setSection("model"), []);
  const closeSettings = useCallback(() => setSection(null), []);
  // после первого `ready` перезапуск сервера (`lost`, затем `starting` автоперезапуска или
  // «Повторить») — баннер поверх «Мастерской», а не экран «Luna запускается…»; `failed` и
  // `busy-other` — по-прежнему полноэкранные
  const [wasReady, setWasReady] = useState(false);
  if (state.kind === "ready" && !wasReady) setWasReady(true);
  // «Повторить» / «Остановить другую версию» на экране ошибки: экран остаётся, кнопка ждёт,
  // пока главный процесс не сообщит итог (новое состояние, кроме `starting`)
  const [held, setHeld] = useState<{ state: HeldState; action: ConnectingAction } | null>(null);
  if (held !== null && state.kind !== "starting" && state !== held.state) setHeld(null);
  const holding = held !== null && state.kind === "starting";
  const runAction = (action: ConnectingAction) => {
    if (state.kind === "failed" || state.kind === "busy-other") setHeld({ state, action });
    const call = action === "retry" ? bridge.retryServer() : bridge.replaceServer();
    // итог уже пришёл состоянием; если состояние не сменилось (действие не выполнялось) —
    // кнопка не должна ждать вечно
    void call.catch(() => {}).finally(() => setHeld(null));
  };
  const reconnecting =
    !holding && (state.kind === "lost" || (wasReady && state.kind === "starting"));
  const ready = state.kind === "ready" || reconnecting;
  // после первого клиента «Мастерская» не размонтируется при потере связи: выбор, открытая
  // задача и фильтр переживают переподключение, новый клиент просто подменяет старый
  const [hadClient, setHadClient] = useState(false);
  useEffect(() => {
    if (client !== null) setHadClient(true);
  }, [client]);
  // ленты задач живут, пока жив клиент: переключение задач не обрывает идущий ход
  const sessions = useSessionCache(client);
  // одна функция на мост: Markdown не пересобирает настройки на каждую перерисовку
  const openExternal = useCallback((url: string) => bridge.openExternal(url), [bridge]);
  const listFiles = useCallback(
    (workdir: string, prefix: string) => bridge.listFiles(workdir, prefix),
    [bridge],
  );
  const fileExists = useCallback(
    (workdir: string, path: string) => bridge.fileExists(workdir, path),
    [bridge],
  );
  const renderTask = useCallback(
    (slot: TaskSlot) => (
      <Chat
        key={slot.sessionId}
        {...slot}
        cache={sessions}
        openExternal={openExternal}
        composer={(session) => (
          <Composer
            {...slot}
            session={session}
            listFiles={listFiles}
            onProfiles={() => setSection("profiles")}
            profileRequest={request}
            onRequestHandled={clearRequest}
          />
        )}
        customProviders={customProviders}
        onCheckConnection={openSettings}
        documents={bridge}
        fileExists={fileExists}
      />
    ),
    [
      sessions,
      bridge,
      openExternal,
      listFiles,
      fileExists,
      customProviders,
      openSettings,
      request,
      clearRequest,
    ],
  );
  const { mode, setMode } = theme;
  const renderSettings = useCallback(
    (task: OpenTask | null) =>
      section === null ? null : typeof section === "object" && client ? (
        <div className="settings sidebar-store">
          <Extensions
            client={client}
            bridge={bridge}
            task={section.task}
            onProfiles={() => setSection("profiles")}
            onExit={closeSettings}
            onClose={() => {
              closeSettings();
              section.onChat();
            }}
          />
        </div>
      ) : (
        <Settings
          client={client}
          bridge={bridge}
          onApply={
            task
              ? (card) => {
                  setRequest({ id: task.id, card });
                  closeSettings();
                }
              : undefined
          }
          section={typeof section === "object" ? "extensions" : section}
          onSection={setSection}
          onClose={closeSettings}
          theme={{ mode, setMode }}
          appearance={appearance}
          task={task}
        />
      ),
    [client, bridge, section, closeSettings, mode, setMode, appearance],
  );
  return (
    <div className="app">
      <ConstellationBackground
        density={appearance.appearance.density}
        enabled={appearance.appearance.background}
        still={appearance.appearance.reduceMotion}
      />
      {ready ? (
        <>
          {reconnecting && <LostBanner />}
          {(client === null && !hadClient) ||
          (firstRun.wizard === null && settingsError === null) ? (
            <ConnectingScreen platform={bridge.platform} busy>
              <p className="connecting__title connecting__title--pending">Подключаюсь к Luna…</p>
            </ConnectingScreen>
          ) : firstRun.wizard === true ? (
            <Wizard client={client} bridge={bridge} onDone={finishWizard} />
          ) : (
            <ChannelOffline.Provider value={settingsError !== null || settings?.offline !== false}>
              <MaterialImageClient.Provider value={client}>
                <Workshop
                  sessions={sessions}
                  client={client}
                  bridge={bridge}
                  renderTask={renderTask}
                  onOpenPlugins={setSection}
                  onOpenSettings={openSettings}
                  renderSettings={section === null ? null : renderSettings}
                  start={start}
                />
              </MaterialImageClient.Provider>
            </ChannelOffline.Provider>
          )}
        </>
      ) : (
        <Connecting
          state={holding && held !== null ? held.state : state}
          pending={held?.action ?? null}
          platform={bridge.platform}
          onRetry={() => runAction("retry")}
          onReplace={() => runAction("replace")}
        />
      )}
    </div>
  );
}
