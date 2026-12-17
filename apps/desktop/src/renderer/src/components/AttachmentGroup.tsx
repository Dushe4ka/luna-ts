/** @jsxImportSource react */
import { type ReactNode, useId, useState } from "react";
import { FileStack, fileSize } from "./FilePreview.tsx";
import { Icon } from "./Icon.tsx";
import { plural } from "./ToolSummary.tsx";
import type { DraftCard } from "./useAttachmentDraft.ts";

export { FilePreviewButton, FileStack, FileThumbnail, fileSize } from "./FilePreview.tsx";

function progress(cards: readonly DraftCard[]) {
  const remaining = cards.filter((c) => c.phase !== "ready" && c.phase !== "failed");
  if (remaining.length === 0) return "";
  if (remaining.some((c) => c.phase === "removing")) return "Удаление…";
  const label = remaining.some((c) => c.phase === "uploading") ? "Загрузка" : "Обработка";
  if (cards.length === 1) return `${label}…`;
  const ready = cards.filter((c) => c.phase === "ready").length;
  return `${label} · готово ${ready} из ${cards.length}`;
}

type FileInfo = Pick<DraftCard, "key" | "name" | "size" | "file" | "material">;

export function AttachmentGroup({
  files,
  draft,
  children,
  label: customLabel,
}: {
  children: ReactNode;
  label?: string;
} & (
  | { draft: true; files: readonly DraftCard[] }
  | { draft?: false; files: readonly FileInfo[] }
)) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = customLabel ?? (draft ? "Вложения черновика" : "Вложения сообщения");
  const count = files.length;
  const title =
    count === 1 ? files[0]?.name : `${count} ${plural(count, ["файл", "файла", "файлов"])}`;
  const total = fileSize(files.reduce((sum, file) => sum + file.size, 0));
  const failed = draft ? files.filter((c) => c.phase === "failed") : [];
  const status = draft && !failed.length ? progress(files) : "";
  const error =
    failed.length === 1
      ? (failed[0]?.error ?? "Ошибка загрузки")
      : `${failed.length} ${plural(failed.length, ["ошибка", "ошибки", "ошибок"])} · Раскройте список`;
  return (
    <div className="attachment-group">
      <button
        type="button"
        className="attachment-group__toggle"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`${label}, ${title}, ${total}`}
        title={open ? "Свернуть вложения" : "Показать вложения"}
        onClick={() => setOpen((value) => !value)}
      >
        <FileStack files={files} />
        <bdi className="material__name" title={title}>
          {title}
        </bdi>
        <span className="material__meta">{total}</span>
        <Icon name="back" size={16} />
      </button>
      {status && (
        <div className="material__meta" role="status">
          {status}
        </div>
      )}
      {!open && failed.length > 0 && (
        <div className="material__error" role="alert">
          {error}
        </div>
      )}
      {open && (
        <ul id={id} className="material-list" aria-label={label}>
          {children}
        </ul>
      )}
    </div>
  );
}
