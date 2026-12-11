/** @jsxImportSource react */
import type { Material } from "@luna/protocol";
import { useEffect, useId, useState } from "react";
import { Icon } from "./Icon.tsx";
import type { DraftCard } from "./useAttachmentDraft.ts";

const PHASE = {
  uploading: "Загружается",
  processing: "Обрабатывается",
  ready: "Готово",
  failed: "Ошибка",
  removing: "Удаляется",
};

const quantity = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });

function fileSize(bytes: number) {
  if (bytes < 1_024) return `${bytes} Б`;
  if (bytes < 1_048_576) return `${quantity.format(bytes / 1_024)} КиБ`;
  return `${quantity.format(bytes / 1_048_576)} МиБ`;
}

export function MaterialDetails({
  name,
  size,
  type,
}: {
  name: string;
  size: number;
  type?: string | undefined;
}) {
  const format = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase() ?? type ?? "Файл";
  return (
    <div className="material__details">
      <bdi className="material__name" title={name}>
        {name}
      </bdi>
      <span className="material__meta">
        {format} · {fileSize(size)}
      </span>
    </div>
  );
}

export function AttachedMaterials({ materials }: { materials: readonly Material[] }) {
  if (materials.length === 0) return null;
  return (
    <ul className="material-list" aria-label="Вложения сообщения">
      {materials.map((file) => (
        <li key={file.id} className="material-row">
          <MaterialDetails name={file.displayName} size={file.byteSize} type={file.mediaType} />
        </li>
      ))}
    </ul>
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
  const [preview, setPreview] = useState<string | null>(null);
  const file = card.file;
  const image = /\.(png|jpe?g)$/i.test(card.name);
  useEffect(() => {
    if (!file || !image) {
      setPreview(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, image]);
  return (
    <li className="material-row material-row--draft" data-name={card.name}>
      <div className="material__preview">
        {preview ? (
          <img src={preview} alt={`Предпросмотр ${card.name}`} />
        ) : (
          <span className="material__file-icon">
            <Icon name="journal" size={30} />
          </span>
        )}
      </div>
      <div className="material__body">
        <MaterialDetails name={card.name} size={card.size} type={card.material?.mediaType} />
        <span
          id={statusId}
          role={card.phase === "failed" ? "alert" : "status"}
          className={
            card.phase === "failed"
              ? "material__error"
              : card.phase === "ready"
                ? "visually-hidden"
                : "material__meta"
          }
        >
          <span className="visually-hidden">{card.name}: </span>
          {card.error ?? PHASE[card.phase]}
        </span>
      </div>
      <div className="material__actions">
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
    <ul className="material-list material-list--draft" aria-label="Вложения черновика">
      {cards.map((card) => (
        <AttachmentCard
          key={card.key}
          card={card}
          disabled={disabled}
          onRemove={() => onRemove(card)}
          onRetry={() => onRetry(card)}
        />
      ))}
    </ul>
  );
}
