/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { Material, MaterialList } from "@luna/protocol";
import { useEffect, useId, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { CanvasLinks } from "../canvas/CanvasLinks.tsx";
import { useCanvas } from "../canvas/context.ts";
import { FilePreviewButton, FileStack, FileThumbnail, fileSize } from "./AttachmentGroup.tsx";
import { Icon } from "./Icon.tsx";
import "./materials-panel.css";

type ExportBridge = Pick<LunaBridge, "prepareResultExport" | "saveResultAs" | "startResultDrag">;

const time = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const INITIAL_ROWS = 4;

type ExportProps = {
  bridge: ExportBridge;
  client: LunaClient | null;
};

type RowProps = {
  file: Material;
  ordinal?: number | undefined;
};

function FileDetails({ file, ordinal }: RowProps) {
  const { displayName: name, byteSize: size } = file;
  const title = ordinal ? `№ ${ordinal} · ${time.format(file.createdAt * 1000)}` : name;
  return (
    <FilePreviewButton
      className="materials__file"
      name={name}
      size={size}
      material={file}
      title={ordinal ? `${name} · ${title} · ${fileSize(size)}` : `${name} · ${fileSize(size)}`}
    >
      <FileThumbnail name={name} material={file} />
      <span className="material__details">
        <bdi className="material__name">{title}</bdi>
        <span className="material__meta">{fileSize(size)}</span>
        {file.status === "processing" && <span className="material__meta">Обработка…</span>}
        {file.status === "failed" && (
          <span className="material__error" role="alert">
            Не удалось обработать файл.
          </span>
        )}
      </span>
    </FilePreviewButton>
  );
}

function ResultRow({ file, ordinal, bridge, client }: RowProps & ExportProps) {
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
  const saveLabel = `${saving ? "Сохранение" : "Сохранить как"}: ${file.displayName}${ordinal ? ` № ${ordinal}` : ""}`;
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
      <FileDetails file={file} ordinal={ordinal} />
      <button
        type="button"
        className="materials__save"
        title={saveLabel}
        aria-label={saveLabel}
        aria-busy={saving}
        disabled={!online || saving || file.status !== "ready" || !bridge.saveResultAs}
        onClick={() => void save()}
      >
        {saving ? "…" : <Icon name="download" size={18} />}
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

function MaterialRow({ file, ordinal, ...actions }: RowProps & ExportProps) {
  return file.kind === "result" ? (
    <ResultRow file={file} ordinal={ordinal} {...actions} />
  ) : (
    <li className="material-row">
      <FileDetails file={file} ordinal={ordinal} />
    </li>
  );
}

function NameGroup({
  name,
  files,
  ...actions
}: ExportProps & { name: string; files: readonly Material[] }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <li>
      <button
        type="button"
        className="materials__stack"
        title={name}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <FileStack
          files={files.map((material) => ({
            key: material.id,
            name,
            size: material.byteSize,
            material,
          }))}
        />
        <bdi className="material__name">{name}</bdi>
        <strong>×{files.length}</strong>
        <Icon name="back" size={16} />
      </button>
      {expanded && (
        <ul className="material-list materials__copies" id={id} aria-label={name}>
          {files.map((file, index) => (
            <MaterialRow key={file.id} file={file} ordinal={index + 1} {...actions} />
          ))}
        </ul>
      )}
    </li>
  );
}

function MaterialSection({
  label,
  files,
  empty,
  ...actions
}: ExportProps & { label: string; files: readonly Material[]; empty?: string }) {
  const [all, setAll] = useState(false);
  const id = useId();
  // Сервер возвращает файлы по времени создания. Сохраняем порядок и все отдельные ID.
  const groups = [...Map.groupBy(files, (file) => file.displayName)];
  if (!files.length && !empty) return null;
  return (
    <section className="materials__group" aria-label={label}>
      <h3>
        {label}
        <span>{files.length}</span>
      </h3>
      {files.length === 0 ? (
        <p className="info__empty">{empty}</p>
      ) : (
        <ul className="material-list" id={id} aria-label={label}>
          {(all ? groups : groups.slice(0, INITIAL_ROWS)).map(([name, items]) =>
            items.length === 1 && items[0] ? (
              <MaterialRow key={items[0].id} file={items[0]} {...actions} />
            ) : (
              <NameGroup key={`group:${name}`} name={name} files={items} {...actions} />
            ),
          )}
        </ul>
      )}
      {groups.length > INITIAL_ROWS && (
        <button
          type="button"
          className="materials__more"
          aria-controls={id}
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Свернуть" : `Показать ещё (${groups.length - INITIAL_ROWS})`}
          <Icon name="back" size={14} />
        </button>
      )}
    </section>
  );
}

export function MaterialsPanel({
  client,
  sessionId,
  status,
  bridge,
}: ExportProps & {
  sessionId: string;
  status: string | null;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const canvas = useCanvas();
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
        className="materials__toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="paperclip" size={18} />
        Материалы
        <Icon name="back" size={16} />
      </button>
      <div className="materials__body" id={bodyId} hidden={!open}>
        {open && (
          <>
            {canvas?.sessionId === sessionId && canvas.docs.length > 0 && (
              <section className="materials__group" aria-label="Холсты">
                <h3>
                  Холсты<span>{canvas.docs.length}</span>
                </h3>
                <CanvasLinks canvas={canvas} docs={canvas.docs} />
              </section>
            )}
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
                <MaterialSection
                  label="От вас"
                  files={files.inputs}
                  empty="Пока нет отправленных файлов."
                  client={client}
                  bridge={bridge}
                />
                <MaterialSection
                  label="От Luna"
                  files={files.results}
                  empty="Здесь появятся файлы, которые опубликует Luna."
                  client={client}
                  bridge={bridge}
                />
                <MaterialSection
                  label="Черновик"
                  files={files.draft}
                  client={client}
                  bridge={bridge}
                />
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
