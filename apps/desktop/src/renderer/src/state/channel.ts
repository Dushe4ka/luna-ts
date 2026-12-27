import type { LunaClient } from "@luna/client";
import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

// Политика уже загружена окном. Не запрашиваем /settings в каждой карточке.
export const ChannelOffline = createContext<boolean | undefined>(undefined);
const changed = "luna-channel-change";

// Тот же владелец может получить другую ревизию даже при прежнем составе папок.
export function channelKey({
  revision,
  state,
  bot,
  binding,
  account,
  control,
  projectMode,
  projects,
  expiresAt,
}: ChannelStatus) {
  return JSON.stringify([
    revision,
    state,
    bot,
    binding,
    account,
    control,
    projectMode,
    projects,
    expiresAt,
  ]);
}

type Write = { change: ChannelChange; seen: ChannelStatus };

export function useChannel(source: LunaClient | null) {
  const offline = useContext(ChannelOffline);
  const client =
    !offline &&
    source &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(source.baseUrl)
      ? source
      : null;
  const [snapshot, setSnapshot] = useState<{
    client: LunaClient;
    status: ChannelStatus;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const generation = useRef(0);
  const writing = useRef(false);

  // Ответ чтения до отвязки не должен восстанавливать старые права или ссылку.
  const request = useCallback(
    async (write?: Write) => {
      if (!client || writing.current) return;
      const id = ++generation.current;
      if (write) {
        writing.current = true;
        setBusy(true);
      } else setChecking(true);
      try {
        let status: ChannelStatus;
        if (!write) status = await client.channels();
        else {
          const { change, seen } = write;
          if (seen.revision !== undefined) {
            status = await client.channel({ ...change, expectedRevision: seen.revision });
          } else if (
            change.action === "projects" ||
            change.action === "control" ||
            change.action === "unlink"
          ) {
            // Старые серверы не умеют проверять ревизию атомарно.
            const current = await client.channels();
            if (id !== generation.current) return;
            status =
              channelKey(current) === channelKey(seen)
                ? await client.channel(change)
                : { ...current, error: "conflict" };
          } else status = await client.channel(change);
        }
        if (id !== generation.current) return;
        setSnapshot({ client, status });
        setFailed(false);
        if (write && (write.change.action !== "test" || status.error))
          window.dispatchEvent(new Event(changed));
        return status;
      } catch {
        // Ни исходная ошибка, ни тело запроса не попадают в UI и диагностику.
        if (id === generation.current && !write) setFailed(true);
      } finally {
        if (id === generation.current) {
          setChecking(false);
          writing.current = false;
          setBusy(false);
        }
      }
    },
    [client],
  );

  useEffect(() => {
    setSnapshot(null);
    setFailed(false);
    setBusy(false);
    setChecking(false);
    if (!client) return;
    const refresh = () => void request();
    refresh();
    window.addEventListener(changed, refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("luna-planner-change", refresh);
    return () => {
      generation.current++;
      writing.current = false;
      window.removeEventListener(changed, refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("luna-planner-change", refresh);
    };
  }, [client, request]);

  const status = snapshot?.client === client ? snapshot?.status : undefined;
  return {
    status,
    busy,
    checking,
    failed,
    request,
    visible: !!status && status.state !== "closed",
  };
}
