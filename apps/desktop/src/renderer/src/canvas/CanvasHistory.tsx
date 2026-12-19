/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { CanvasDoc, CanvasVersion } from "@luna/protocol";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import type { CanvasSession } from "./session.ts";

export interface CanvasHistoryProps {
  client: Pick<LunaClient, "canvasVersions" | "canvasVersion"> | null;
  session: Pick<CanvasSession, "sessionId" | "doc" | "get" | "flush" | "restore">;
  doc: CanvasDoc;
  busy: boolean;
  onClose: () => void;
}

interface History {
  signal: AbortSignal;
  base: number;
  versions: Omit<CanvasVersion, "content">[];
  selected: number;
}

/** Открывать с key={doc.id}. Основа восстановления фиксируется после сохранения черновика. */
export function CanvasHistory({ client, session, doc, busy, onClose }: CanvasHistoryProps) {
  const [history, setHistory] = useState<History>();
  const [snapshot, setSnapshot] = useState<CanvasVersion>();
  const [error, setError] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [date] = useState(
    () => new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" }),
  );
  const { id } = doc;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setHistory(undefined);
    setSnapshot(undefined);
    setError("");
    async function load() {
      if (!client) return;
      const saved = await session.flush();
      if (signal.aborted) return;
      const current = session.doc;
      if (!saved || current?.id !== id || session.get().dirty) {
        setError(session.get().error || "Сначала сохраните холст.");
        return;
      }
      const base = current.version;
      const versions = await client.canvasVersions(session.sessionId, id, signal);
      if (signal.aborted) return;
      if (versions[0]?.version !== base) {
        setError("Документ изменился. Обновите холст и откройте историю снова.");
        return;
      }
      setHistory({ signal, base, versions, selected: versions[1]?.version ?? base });
    }
    void load().catch(() => {
      if (!signal.aborted) setError("Не удалось загрузить историю. Откройте её снова.");
    });
    return () => controller.abort();
  }, [client, session, id]);

  useEffect(() => {
    if (!client || !history || history.signal.aborted || history.selected === history.base) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.canvasVersion(session.sessionId, id, history.selected, signal).then(
      (result) => {
        if (!signal.aborted) setSnapshot(result);
      },
      () => {
        if (!signal.aborted)
          setError("Не удалось загрузить версию. Выберите другую или откройте историю снова.");
      },
    );
    return () => controller.abort();
  }, [client, session, id, history]);

  const state = session.get();
  const changed = history && (history.base !== doc.version || state.dirty);
  const problem = !client
    ? "Нет соединения с сервером."
    : changed
      ? "Документ изменился. Откройте историю снова."
      : error;
  const content =
    history && history.selected === history.base
      ? doc.content
      : snapshot && snapshot.version === history?.selected
        ? snapshot.content
        : undefined;
  const disabled =
    !!problem ||
    busy ||
    restoring ||
    !!doc.changes.length ||
    content === undefined ||
    content === doc.content;

  async function restore() {
    if (disabled || !history || content === undefined || session.doc?.id !== id) return;
    setRestoring(true);
    try {
      const saved = await session.restore(content, history.base);
      if (history.signal.aborted) return;
      if (saved) onClose();
      else setError(session.get().error || "Не удалось восстановить версию.");
    } catch {
      if (!history.signal.aborted) setError("Не удалось восстановить версию.");
    } finally {
      setRestoring(false);
    }
  }

  return (
    <ConfirmDialog
      title="История версий"
      confirmLabel="Восстановить"
      cancelLabel="Закрыть"
      confirmDisabled={disabled}
      onCancel={onClose}
      onConfirm={() => void restore()}
    >
      <div className="canvas-form">
        {history && (
          <label>
            Версия
            <select
              value={history.selected}
              disabled={restoring || changed}
              onChange={(event) => {
                setSnapshot(undefined);
                setError("");
                setHistory({ ...history, selected: Number(event.currentTarget.value) });
              }}
            >
              {history.versions.map((v) => (
                <option key={v.version} value={v.version}>
                  № {v.version} · {date.format(v.createdAt)}
                </option>
              ))}
            </select>
          </label>
        )}
        {problem ? (
          <span role="alert">{problem}</span>
        ) : content === undefined ? (
          <span role="status">{history ? "Загружаю версию…" : "Загружаю историю…"}</span>
        ) : (
          <>
            <pre key={history?.selected}>{content || "Пустой документ"}</pre>
            <small>
              {doc.changes.length
                ? "Сначала разберите предложенные правки."
                : "При восстановлении появится новая версия."}
            </small>
          </>
        )}
      </div>
    </ConfirmDialog>
  );
}
