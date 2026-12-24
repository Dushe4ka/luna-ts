import { type LunaClient, ServerError } from "@luna/client";
import type { Material } from "@luna/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

import { matchesOcr, type Selection } from "../preview/ocr-draft.ts";
import { previewAccept } from "../preview/sources.ts";

export const FILE_ACCEPT = previewAccept;
const FORMATS = new Set(FILE_ACCEPT.split(","));
const IMAGE = /\.(png|jpe?g)$/i;
const MIB = 1024 * 1024;

export interface DraftCard {
  key: string;
  name: string;
  size: number;
  phase: "uploading" | "processing" | "ready" | "failed" | "removing";
  file?: File;
  material?: Material | undefined;
  requestId?: string | undefined;
  error?: string | undefined;
  retryable?: boolean;
}

/** Сериализация сохраняет порядок даже при уходе из задачи во время загрузки. */
const queues = new WeakMap<LunaClient, Map<string, Promise<void>>>();

function enqueue(client: LunaClient, sessionId: string, work: () => Promise<void>) {
  const tasks = queues.get(client) ?? new Map<string, Promise<void>>();
  queues.set(client, tasks);
  const next = (tasks.get(sessionId) ?? Promise.resolve()).then(work);
  tasks.set(sessionId, next);
  const clear = () => {
    if (tasks.get(sessionId) === next) tasks.delete(sessionId);
  };
  void next.then(clear, clear);
}

function materialError(code?: string) {
  switch (code) {
    case "corrupt":
      return "Файл повреждён или не соответствует формату.";
    case "password_required":
      return "Снимите пароль с файла и добавьте его снова.";
    case "no_text":
      return "В PDF нет текстового слоя. Откройте файл для распознавания или добавьте PDF с текстом.";
    case "limit":
      return "В файле слишком много данных для обработки.";
    case "timeout":
      return "Обработка заняла слишком много времени.";
    case "interrupted":
      return "Обработка прервалась.";
    default:
      return "Не удалось обработать файл.";
  }
}

function uploadError(error: unknown) {
  if (error instanceof ServerError) {
    if (error.status === 413) return "Файл или набор вложений превышает лимит.";
    if (error.status === 415) return "Формат файла не поддерживается.";
  }
  return "Не удалось загрузить файл. Повторите попытку.";
}

function cardFor(material: Material, previous?: DraftCard): DraftCard {
  return {
    ...previous,
    key: previous?.key ?? material.id,
    name: material.displayName,
    size: material.byteSize,
    phase: material.status,
    material,
    error: material.status === "failed" ? materialError(material.errorCode) : undefined,
    retryable: material.status === "failed",
  };
}

function validationError(file: File) {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  if (!FORMATS.has(ext)) return "Формат файла не поддерживается.";
  if (file.size === 0) return "Файл пуст.";
  const max = IMAGE.test(file.name) ? 5 : 25;
  return file.size > max * MIB ? `Размер файла превышает ${max} МиБ.` : undefined;
}

function ocrCandidate({ material, file, phase }: DraftCard, selection: Selection) {
  if (!material || (phase !== "ready" && !(phase === "failed" && material.errorCode === "no_text")))
    return false;
  if (!["application/pdf", "image/png", "image/jpeg"].includes(material.mediaType)) return false;
  // Подпись лишь сужает проверку, чтобы не читать посторонние файлы.
  // Даже у одноимённых копий сверяем ID страниц для конкретной ревизии.
  return [file?.name, material.displayName].some(
    (name) => name && (selection.label === name || selection.label.startsWith(`${name} · с. `)),
  );
}

/** Сверяем оригинал только при явном выборе страниц в панели распознавания. */
function useOcrInput(client: LunaClient | null, cards: DraftCard[], selection: Selection | null) {
  const [checked, setChecked] = useState<{
    client: LunaClient;
    cards: DraftCard[];
    selection: Selection;
    original?: Material;
    failed?: boolean;
  }>();
  const verified = checked?.client === client && checked.selection === selection ? checked : null;
  const original = verified?.original;
  const matched =
    original && cards.some((card) => card.material === original && card.phase === original.status);
  useEffect(() => {
    if (matched) return;
    if (!client || !selection || !cards.length) {
      setChecked(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const check = async () => {
      for (const card of cards) {
        if (!card.material || !ocrCandidate(card, selection)) continue;
        signal.throwIfAborted();
        if (await matchesOcr(client, selection, card.material, card.file, signal))
          return card.material;
      }
    };
    const current = { client, selection, cards };
    void check().then(
      (original) => {
        if (!signal.aborted) setChecked(original ? { ...current, original } : current);
      },
      () => {
        if (!signal.aborted) setChecked({ ...current, failed: true });
      },
    );
    return () => controller.abort();
  }, [client, cards, selection, matched]);
  if (!selection || !cards.length || !client) return {};
  if (matched) return { original };
  if (verified?.cards !== cards) return { pending: true };
  return { failed: verified.failed };
}

/** Владелец хука перемонтируется при смене sessionId. */
export function useAttachmentDraft(
  client: LunaClient | null,
  sessionId: string,
  selection: Selection | null,
) {
  const [cards, setCards] = useState<DraftCard[]>([]);
  const [load, setLoad] = useState<"pending" | "ready" | "failed">("pending");
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const current = useRef<DraftCard[]>([]);
  const removed = useRef(new Set<string>());
  const uploads = useRef(new Map<string, AbortController>());
  const canLoad = client !== null && typeof client.listMaterials === "function";

  const updateCards = useCallback((apply: (all: DraftCard[]) => DraftCard[]) => {
    current.current = apply(current.current);
    setCards(current.current);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: версия меняется при явном обновлении
  useEffect(() => {
    if (client === null || typeof client.listMaterials !== "function") return;
    let alive = true;
    const update = async () => {
      try {
        const before = new Set(current.current);
        const { draft } = await client.listMaterials(sessionId);
        if (!alive) return;
        updateCards((all) => {
          const listed = new Map(draft.map((item) => [item.id, item]));
          const keep = all.filter(
            (card) =>
              !before.has(card) ||
              !card.material ||
              card.phase === "uploading" ||
              card.phase === "removing" ||
              listed.has(card.material.id),
          );
          const localIds = new Set(
            keep.flatMap((card) => (card.material ? [card.material.id] : [])),
          );
          const restored = draft
            .filter((item) => !removed.current.has(item.id) && !localIds.has(item.id))
            .map((item) => cardFor(item));
          return [...restored, ...keep];
        });
        setLoad("ready");
      } catch {
        if (alive) setLoad("failed");
      }
    };
    // Сначала дождаться незавершённых загрузок этой задачи из прошлого монтирования.
    const queued = queues.get(client)?.get(sessionId);
    if (queued) {
      void queued.then(() => {
        if (alive) return update();
      });
    } else void update();
    return () => {
      alive = false;
    };
  }, [client, sessionId, version, updateCards]);

  const processing = cards.some((card) => card.phase === "processing");
  useEffect(() => {
    if (!processing || client === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const candidates = current.current.filter(
        (card) => card.phase === "processing" && card.material !== undefined,
      );
      await Promise.all(
        candidates.map(async (card) => {
          const id = card.material?.id;
          if (!id) return;
          try {
            const item = await client.getMaterial(sessionId, id);
            if (active)
              updateCards((all) =>
                all.map((entry) =>
                  entry.key === card.key && entry.phase === "processing"
                    ? cardFor(item, entry)
                    : entry,
                ),
              );
          } catch (error) {
            if (active && error instanceof ServerError && error.status === 404) {
              updateCards((all) =>
                all.filter((entry) => entry.key !== card.key || entry.phase !== "processing"),
              );
            }
          }
        }),
      );
      if (active) timer = setTimeout(poll, 500);
    };
    timer = setTimeout(poll, 500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, processing, sessionId, updateCards]);

  const replace = (key: string, apply: (card: DraftCard) => DraftCard) =>
    updateCards((all) => all.map((card) => (card.key === key ? apply(card) : card)));

  const forget = (id: string) => {
    removed.current.add(id);
    updateCards((all) => all.filter((card) => card.material?.id !== id));
  };

  const upload = (card: DraftCard, file: File, requestId: string) => {
    if (client === null) return;
    const controller = new AbortController();
    uploads.current.set(card.key, controller);
    enqueue(client, sessionId, async () => {
      try {
        if (controller.signal.aborted) return;
        if (card.material) {
          await client.deleteDraftMaterial(sessionId, card.material.id);
          removed.current.add(card.material.id);
          replace(card.key, (entry) => ({ ...entry, material: undefined }));
        }
        if (controller.signal.aborted) return;
        const item = await client.uploadMaterial(sessionId, file, requestId, controller.signal);
        if (!controller.signal.aborted) {
          replace(card.key, (entry) => cardFor(item, { ...entry, requestId: undefined }));
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        replace(card.key, (entry) => ({
          ...entry,
          phase: "failed",
          retryable: true,
          error: uploadError(error),
        }));
      } finally {
        uploads.current.delete(card.key);
      }
    });
  };

  const add = (files: File[]) => {
    const next = files.map((file): DraftCard => {
      const error = validationError(file);
      const key = crypto.randomUUID();
      return {
        key,
        requestId: error ? undefined : key,
        name: file.name,
        size: file.size,
        file,
        phase: error ? "failed" : "uploading",
        error,
      };
    });
    updateCards((all) => [...all, ...next]);
    for (const card of next) {
      if (card.file && card.requestId) upload(card, card.file, card.requestId);
    }
  };

  const remove = (card: DraftCard) => {
    if (client === null || card.phase === "removing") return;
    setNotice(null);
    if (!card.material && !card.requestId) {
      updateCards((all) => all.filter((item) => item.key !== card.key));
      return;
    }
    replace(card.key, (entry) => ({ ...entry, error: undefined, phase: "removing" }));
    const cancellation = card.requestId
      ? client.cancelMaterialUpload(sessionId, card.requestId).then(
          () => true,
          (error: unknown) => error instanceof ServerError && error.status === 404,
        )
      : undefined;
    uploads.current.get(card.key)?.abort();
    enqueue(client, sessionId, async () => {
      const entry = current.current.find((item) => item.key === card.key) ?? card;
      try {
        if (cancellation && !(await cancellation)) throw new Error("Upload cancellation failed");
        if (entry.material) {
          try {
            await client.deleteDraftMaterial(sessionId, entry.material.id);
          } catch (error) {
            if (!(error instanceof ServerError && error.status === 404)) throw error;
          }
          forget(entry.material.id);
        }
        updateCards((all) => all.filter((item) => item.key !== card.key));
      } catch {
        replace(card.key, () =>
          entry.requestId ? { ...entry, phase: "failed", retryable: false } : card,
        );
        setNotice(`Не удалось удалить «${card.name}». Повторите попытку.`);
      }
    });
    // Обновление дождётся отмены, включая случай, когда список уже запросили.
    if (card.requestId) setVersion((revision) => revision + 1);
  };

  const retry = (card: DraftCard, file: File | undefined = card.file) => {
    if (client === null || !file) return;
    const error = validationError(file);
    if (error) {
      replace(card.key, (entry) => ({ ...entry, error }));
      return;
    }
    const requestId = card.requestId ?? crypto.randomUUID();
    const next: DraftCard = {
      key: requestId,
      requestId,
      name: file.name,
      size: file.size,
      file,
      phase: "uploading",
      ...(card.material ? { material: card.material } : {}),
    };
    replace(card.key, () => next);
    upload(next, file, requestId);
  };

  const ocr = useOcrInput(client, cards, selection);
  return {
    cards: ocr.original ? cards.filter((card) => card.material !== ocr.original) : cards,
    ocr,
    add,
    remove,
    retry,
    notice,
    failed: canLoad && load === "failed",
    loading: canLoad && load === "pending",
    reload: () => setVersion((revision) => revision + 1),
    accepted: (ids: readonly string[]) => {
      for (const id of ids) removed.current.add(id);
      updateCards((all) => all.filter((card) => !card.material || !ids.includes(card.material.id)));
    },
  };
}
