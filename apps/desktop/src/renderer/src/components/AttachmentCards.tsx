/** @jsxImportSource react */
import type { Material } from "@luna/protocol";
import { useId } from "react";
import { AttachmentGroup, FilePreviewButton, FileThumbnail, fileSize } from "./AttachmentGroup.tsx";
import { Icon } from "./Icon.tsx";
import type { DraftCard } from "./useAttachmentDraft.ts";

const PHASE = {
  uploading: "Загружается",
  processing: "Обрабатывается",
  ready: "Готово",
  failed: "Ошибка",
  removing: "Удаляется",
};

export function MaterialDetails({
  name,
  size,
  type,
  compact = false,
  status,
}: {
  name: string;
  size: number;
  type?: string | undefined;
  compact?: boolean;
  status?: string | undefined;
}) {
  const format = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase() ?? type ?? "Файл";
  return (
    <span className="material__details">
      <bdi className="material__name" title={name}>
        {name}
      </bdi>
      <span className="material__meta">
        {!compact && `${format} · `}
        {status ?? fileSize(size)}
      </span>
    </span>
  );
}

export function AttachedMaterials({ materials }: { materials: readonly Material[] }) {
  if (materials.length === 0) return null;
  return (
    <AttachmentGroup
      files={materials.map((m) => ({
        key: m.id,
        name: m.displayName,
        size: m.byteSize,
        material: m,
      }))}
    >
      {materials.map((file) => (
        <li key={file.id} className="material-row">
          <FilePreviewButton name={file.displayName} size={file.byteSize} material={file}>
            <FileThumbnail name={file.displayName} material={file} />
            <MaterialDetails compact name={file.displayName} size={file.byteSize} />
          </FilePreviewButton>
        </li>
      ))}
    </AttachmentGroup>
  );
}

function AttachmentCard({
  card,
  disabled,
  onRemove,
  onRetry,
}: {
  card: DraftCard;
  disabled: boolean;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const statusId = useId();
  const pending = card.phase !== "failed" && card.phase !== "ready";
  return (
    <li className="material-row material-row--draft" data-name={card.name}>
      <div className="material__body">
        <FilePreviewButton
          name={card.name}
          size={card.size}
          file={card.file}
          material={card.material}
        >
          <FileThumbnail
            name={card.name}
            file={card.file}
            material={card.material}
            alt={`Предпросмотр ${card.name}`}
          />
          <MaterialDetails
            compact
            name={card.name}
            size={card.size}
            status={pending ? PHASE[card.phase] : undefined}
          />
        </FilePreviewButton>
        <span
          id={statusId}
          role={card.phase === "failed" ? "alert" : undefined}
          className={card.phase === "failed" ? "material__error" : "visually-hidden"}
        >
          <span className="visually-hidden">{card.name}: </span>
          {card.error ?? PHASE[card.phase]}
        </span>
        {card.phase === "failed" && card.retryable && (
          <button
            type="button"
            className="btn btn--small material__action material__retry"
            aria-label={`Повторить загрузку ${card.name}`}
            aria-describedby={statusId}
            disabled={disabled}
            onClick={onRetry}
          >
            {card.file ? "Повторить" : "Выбрать файл заново"}
          </button>
        )}
      </div>
      <div className="material__actions">
        <button
          type="button"
          className="btn btn--small material__action material__remove"
          aria-label={`Удалить ${card.name}`}
          aria-describedby={statusId}
          title="Удалить файл"
          disabled={disabled || card.phase === "removing"}
          onClick={onRemove}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </li>
  );
}

export function AttachmentCards({
  cards,
  disabled,
  onRemove,
  onRetry,
}: {
  cards: readonly DraftCard[];
  disabled: boolean;
  onRemove: (card: DraftCard) => void;
  onRetry: (card: DraftCard) => void;
}) {
  if (cards.length === 0) return null;
  return (
    <AttachmentGroup files={cards} draft>
      {cards.map((card) => (
        <AttachmentCard
          key={card.key}
          card={card}
          disabled={disabled}
          onRemove={() => onRemove(card)}
          onRetry={() => onRetry(card)}
        />
      ))}
    </AttachmentGroup>
  );
}
