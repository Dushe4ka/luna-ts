/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { Material, MaterialList } from "@luna/protocol";
import { useEffect, useId, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { MaterialDetails } from "./AttachmentCards.tsx";

type ExportBridge = Pick<LunaBridge, "prepareResultExport" | "saveResultAs" | "startResultDrag">;

function ResultRow({
  file,
  bridge,
  client,
}: {
  file: Material;
  bridge: ExportBridge;
  client: LunaClient | null;
}) {
  const { id, sessionId } = file;
  const { prepareResultExport, startResultDrag } = bridge;
  const online = client !== null;
  const [handle, setHandle] = useState<string | null>(null);
  const [dragError, setDragError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  useEffect(() => {
    setHandle(null);
    setDragError(null);
    if (client === null || file.status !== "ready" || !prepareResultExport) return;
    let active = true;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const prepare = async () => {
      try {
        const value = await prepareResultExport(sessionId, id);
        if (!active) return;
        setHandle(value.handle);
        refreshTimer = setTimeout(
          () => {
            setHandle(null);
            void prepare();
          },
          Math.max(0, value.expiresAt - Date.now()),
        );
      } catch {
        if (active) {
          setDragError("Перетаскивание недоступно. Можно сохранить файл.");
        }
      }
    };
    void prepare();
    return () => {
      active = false;
      clearTimeout(refreshTimer);
    };
  }, [client, file.status, id, prepareResultExport, sessionId]);

  const save = async () => {
    if (!bridge.saveResultAs) return;
    setSaving(true);
    setMessage(null);
    try {
      if ((await bridge.saveResultAs(sessionId, id)) === "saved") {
        setMessage({ error: false, text: "Файл сохранён." });
      }
    } catch {
      setMessage({ error: true, text: "Не удалось сохранить файл. Повторите попытку." });
    } finally {
      setSaving(false);
    }
  };

  const draggable =
    online && file.status === "ready" && handle !== null && startResultDrag !== undefined;
  return (
    <li
      className="material-row"
      draggable={draggable}
      onDragStart={async (event) => {
        event.preventDefault();
        if (!draggable) return;
        setDragError(null);
        try {
          if (await startResultDrag(handle)) return;
        } catch {
          // IPC может быть недоступен, например при закрытии окна.
        }
        setDragError("Не удалось перетащить файл. Сохраните его через диалог.");
      }}
    >
      <MaterialDetails name={file.displayName} size={file.byteSize} type={file.mediaType} />
      <button
        type="button"
        className="btn btn--small material__action"
        aria-label={`${saving ? "Сохранение" : "Сохранить как"}: ${file.displayName}`}
        disabled={!online || saving || file.status !== "ready" || !bridge.saveResultAs}
        onClick={() => void save()}
      >
        {saving ? "Сохранение…" : "Сохранить как…"}
      </button>
      {dragError && (
        <span className="material__error" role="alert">
          {dragError}
        </span>
      )}
      {message && (
        <span
          className={message.error ? "material__error" : "material__meta"}
          role={message.error ? "alert" : "status"}
        >
          {message.text}
        </span>
      )}
    </li>
  );
}

export function MaterialsPanel({
  client,
  sessionId,
  status,
  bridge,
}: {
  client: LunaClient | null;
  sessionId: string;
  status: string | null;
  bridge: ExportBridge;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const [files, setFiles] = useState<MaterialList | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: статус хода и явный повтор обновляют коллекцию
  useEffect(() => {
    if (!open || client === null || typeof client.listMaterials !== "function") return;
    let active = true;
    setFailed(false);
    void client.listMaterials(sessionId).then(
      (items) => {
        if (active) setFiles(items);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [client, sessionId, status, open, revision]);

  return (
    <section className="materials">
      <button
        type="button"
        className="disclosure materials__toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        Материалы
      </button>
      <div className="materials__body" id={bodyId} hidden={!open}>
        {open && (
          <>
            {client === null && <p className="info__empty">Список обновится после подключения.</p>}
            {failed && (
              <>
                <p className="material__error" role="alert">
                  Не удалось получить список материалов.
                </p>
                <button
                  type="button"
                  className="btn btn--small material__action"
                  disabled={client === null}
                  onClick={() => setRevision((value) => value + 1)}
                >
                  Обновить список
                </button>
              </>
            )}
            {files === null && !failed && client !== null && (
              <p className="info__empty" role="status">
                Загрузка материалов…
              </p>
            )}
            {files && (
              <>
                <section className="materials__group">
                  <h3>От вас</h3>
                  {files.inputs.length === 0 ? (
                    <p className="info__empty">Пока нет отправленных файлов.</p>
                  ) : (
                    <ul className="material-list">
                      {files.inputs.map((file) => (
                        <li key={file.id} className="material-row">
                          <MaterialDetails
                            name={file.displayName}
                            size={file.byteSize}
                            type={file.mediaType}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="materials__group">
                  <h3>Результаты</h3>
                  {files.results.length === 0 ? (
                    <p className="info__empty">Здесь появятся файлы, которые опубликует Luna.</p>
                  ) : (
                    <ul className="material-list">
                      {files.results.map((file) => (
                        <ResultRow key={file.id} file={file} bridge={bridge} client={client} />
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
