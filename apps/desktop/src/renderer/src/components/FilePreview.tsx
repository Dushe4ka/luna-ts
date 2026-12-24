/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { Material } from "@luna/protocol";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "./Icon.tsx";
import "./file-preview.css";
import { useCanvas } from "../canvas/context.ts";
import { type PreviewImage, previewImage } from "../preview/image-preview.ts";
import { QuickReader } from "../preview/Readers.tsx";
import { format, isMarkdown } from "../preview/sources.ts";

type ImageClient = Pick<LunaClient, "materialImage">;
export const MaterialImageClient = createContext<ImageClient | null>(null);

const quantity = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
export function fileSize(bytes: number) {
  if (bytes < 1_024) return `${bytes} Б`;
  if (bytes < 1_048_576) return `${quantity.format(bytes / 1_024)} КиБ`;
  return `${quantity.format(bytes / 1_048_576)} МиБ`;
}

interface Source {
  name: string;
  file?: File | undefined;
  material?: Material | undefined;
}

function FileBadge({ name }: { name: string }) {
  const format = isMarkdown(name)
    ? "MD"
    : (/\.([a-z0-9]{1,4})$/i.exec(name)?.[1]?.toUpperCase() ?? "Файл");
  return (
    <span aria-hidden="true" className="material__file-icon" data-format={format}>
      {format}
    </span>
  );
}

// Стопка, список, боковая панель и просмотр одновременно используют один запрос.
// При смене профиля и сервера данные не переходят к другому клиенту.
interface ImageRequest {
  users: number;
  controller: AbortController;
  blob: Promise<Blob>;
}
const requests = new WeakMap<ImageClient, Map<string, ImageRequest>>();
function acquireImage(client: ImageClient, material: Material) {
  const key = JSON.stringify([material.sessionId, material.id]);
  const map = requests.get(client) ?? new Map<string, ImageRequest>();
  requests.set(client, map);
  let request = map.get(key);
  if (!request) {
    const controller = new AbortController();
    request = { users: 0, controller, blob: client.materialImage(material, controller.signal) };
    map.set(key, request);
  }
  const current = request;
  current.users++;
  return {
    blob: current.blob,
    release: () => {
      if (--current.users === 0) {
        map.delete(key);
        current.controller.abort();
      }
    },
  };
}

function isPhoto({ file, material, name }: Source) {
  return file
    ? /\.(png|jpe?g)$/i.test(name) && file.size <= 5 * 1024 * 1024
    : material?.status === "ready" &&
        (material.mediaType === "image/png" || material.mediaType === "image/jpeg");
}

export function FileThumbnail({
  name,
  file,
  material,
  alt = "",
  full = false,
}: Source & { alt?: string; full?: boolean }) {
  const client = useContext(MaterialImageClient);
  const host = useRef<HTMLSpanElement>(null);
  const [{ url: src, error }, setImage] = useState<PreviewImage>({});
  const photo = isPhoto({ file, material, name });
  useEffect(() => {
    const node = host.current;
    setImage({});
    if (!node || !photo) return;
    if (file) return previewImage(file, setImage);
    if (!material || !client?.materialImage) {
      setImage({ error: "Изображение недоступно" });
      return;
    }
    let stop: (() => void) | undefined;
    function visible(show: boolean) {
      if (!show) {
        stop?.();
        stop = undefined;
        setImage({});
        return;
      }
      if (stop || !client || !material) return;
      setImage({});
      const request = acquireImage(client, material);
      let active = true;
      let releaseUrl: (() => void) | undefined;
      void request.blob
        .then((blob) => {
          if (!active) return;
          releaseUrl = previewImage(blob, setImage);
        })
        .catch(() => {
          if (active) setImage({ error: "Изображение недоступно" });
        });
      stop = () => {
        active = false;
        releaseUrl?.();
        request.release();
      };
    }
    if (full || typeof IntersectionObserver === "undefined") {
      visible(true);
      return () => stop?.();
    }
    let observing = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (observing) for (const entry of entries) visible(entry.isIntersecting);
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => {
      observing = false;
      observer.disconnect();
      stop?.();
    };
  }, [client, file, material, photo, full]);
  return (
    <span ref={host} className="material__preview">
      {src ? (
        <img
          src={src}
          alt={alt}
          draggable={false}
          onError={() => setImage({ error: "Изображение недоступно" })}
        />
      ) : (
        <FileBadge name={name} />
      )}
      {full && photo && (
        <span className="preview-state" role="status">
          {error ?? (!src ? "Загрузка…" : "")}
        </span>
      )}
    </span>
  );
}

export function FileStack({ files }: { files: readonly (Source & { key: string })[] }) {
  return (
    <span className="attachment-group__stack" aria-hidden="true">
      {files
        .slice(0, 3)
        .reverse()
        .map((f) => (
          <FileThumbnail key={f.key} name={f.name} file={f.file} material={f.material} />
        ))}
    </span>
  );
}

function FileViewer({ source, size, close }: { source: Source; size: number; close: () => void }) {
  const canvas = useCanvas();
  const kind = format(source.name);
  const local = kind && kind !== "image" && size <= 25 * 1024 * 1024 ? source.file : undefined;
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      className="file-viewer"
      ref={ref}
      aria-labelledby={id}
      onCancel={close}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation();
      }}
    >
      <div className="file-viewer__bar">
        <bdi id={id}>{source.name}</bdi>
        <button type="button" title="Закрыть" aria-label="Закрыть просмотр" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {local ? <QuickReader file={local} /> : <FileThumbnail {...source} full alt={source.name} />}
      <div className="file-viewer__meta">
        {fileSize(size)}
        {isPhoto(source) && canvas?.preview && (
          <button
            type="button"
            onClick={() => {
              close();
              if (source.file) canvas.preview?.({ kind: "local", file: source.file });
              else if (source.material)
                canvas.preview?.({ kind: "material", material: source.material });
            }}
          >
            Открыть рядом
          </button>
        )}
        {!local && !isPhoto(source) && " · Просмотр этого файла недоступен"}
      </div>
    </dialog>
  );
}

export function FilePreviewButton({
  children,
  className = "",
  title,
  size,
  ...source
}: Source & {
  children: ReactNode;
  className?: string;
  title?: string;
  size: number;
}) {
  const [open, setOpen] = useState(false);
  const preview = useCanvas()?.preview;
  const inline =
    !!preview && !!format(source.name) && !isPhoto(source) && !!(source.file || source.material);
  return (
    <>
      <button
        className={`file-preview-button ${className}`}
        type="button"
        aria-haspopup={inline ? undefined : "dialog"}
        aria-label={`Посмотреть ${title ?? source.name}`}
        title={title ?? `Посмотреть ${source.name}`}
        onClick={() => {
          if (inline && source.file) preview({ kind: "local", file: source.file });
          else if (inline && source.material)
            preview({ kind: "material", material: source.material });
          else setOpen(true);
        }}
      >
        {children}
      </button>
      {open && <FileViewer source={source} size={size} close={() => setOpen(false)} />}
    </>
  );
}
