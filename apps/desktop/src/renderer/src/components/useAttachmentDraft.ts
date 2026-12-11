import { type LunaClient, ServerError } from "@luna/client";
import type { Material } from "@luna/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

export const FILE_ACCEPT = ".pdf,.docx,.xlsx,.pptx,.txt,.md,.csv,.png,.jpg,.jpeg";
const FORMATS = new Set(FILE_ACCEPT.split(","));
const IMAGE = /\.(png|jpe?g)$/i;
const MIB = 1024 * 1024;

export interface DraftCard {
  key: string;
  name: string;
  size: number;
  phase: "uploading" | "processing" | "ready" | "failed" | "removing";
  file?: File;
  material?: Material;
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
      return "В PDF нет текстового слоя. Добавьте версию с выделяемым текстом.";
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

/** Владелец хука перемонтируется при смене sessionId. */
export function useAttachmentDraft(client: LunaClient | null, sessionId: string) {
  const [cards, setCards] = useState<DraftCard[]>([]);
  const [load, setLoad] = useState<"pending" | "ready" | "failed">("pending");
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const current = useRef<DraftCard[]>([]);
  const removed = useRef(new Set<string>());
  const cancelUpload = useRef(new Set<string>());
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
              updateCards((all) => all.filter((entry) => entry.key !== card.key));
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

  const upload = (card: DraftCard, file: File) => {
    if (client === null) return;
    enqueue(client, sessionId, async () => {
      let existing = card.material;
      try {
        if (existing) {
          await client.deleteDraftMaterial(sessionId, existing.id);
          removed.current.add(existing.id);
          existing = undefined;
        }
        if (!cancelUpload.current.has(card.key)) {
          existing = await client.uploadMaterial(sessionId, file, card.key);
        }
        if (cancelUpload.current.has(card.key)) {
          if (existing) {
            await client.deleteDraftMaterial(sessionId, existing.id);
            removed.current.add(existing.id);
          }
          updateCards((all) => all.filter((item) => item.key !== card.key));
        } else if (existing) {
          const uploaded = existing;
          replace(card.key, () => cardFor(uploaded, card));
        }
      } catch (error) {
        const material = existing;
        replace(card.key, () => ({
          key: card.key,
          name: file.name,
          size: file.size,
          file,
          ...(material ? { material } : {}),
          phase: "failed",
          retryable: true,
          error: cancelUpload.current.has(card.key)
            ? "Не удалось удалить файл. Повторите попытку."
            : uploadError(error),
        }));
      } finally {
        cancelUpload.current.delete(card.key);
      }
    });
  };

  const add = (files: File[]) => {
    const next = files.map((file): DraftCard => {
      const error = validationError(file);
      return {
        key: crypto.randomUUID(),
        name: file.name,
        size: file.size,
        file,
        phase: error ? "failed" : "uploading",
        error,
      };
    });
    updateCards((all) => [...all, ...next]);
    for (const card of next) if (card.phase === "uploading" && card.file) upload(card, card.file);
  };

  const remove = (card: DraftCard) => {
    if (client === null || card.phase === "removing") return;
    setNotice(null);
    if (card.phase === "uploading") {
      cancelUpload.current.add(card.key);
      replace(card.key, (entry) => ({ ...entry, error: undefined, phase: "removing" }));
      return;
    }
    const material = card.material;
    if (!material) {
      updateCards((all) => all.filter((item) => item.key !== card.key));
      return;
    }
    replace(card.key, (entry) => ({ ...entry, error: undefined, phase: "removing" }));
    enqueue(client, sessionId, async () => {
      try {
        await client.deleteDraftMaterial(sessionId, material.id);
        forget(material.id);
      } catch (error) {
        if (error instanceof ServerError && error.status === 404) forget(material.id);
        else {
          replace(card.key, () => card);
          setNotice(`Не удалось удалить «${card.name}». Повторите попытку.`);
        }
      }
    });
  };

  const retry = (card: DraftCard, file: File | undefined = card.file) => {
    if (client === null || !file) return;
    const error = validationError(file);
    if (error) {
      replace(card.key, (entry) => ({ ...entry, error }));
      return;
    }
    const next: DraftCard = {
      key: card.material ? crypto.randomUUID() : card.key,
      name: file.name,
      size: file.size,
      file,
      phase: "uploading",
      ...(card.material ? { material: card.material } : {}),
    };
    replace(card.key, () => next);
    upload(next, file);
  };

  return {
    cards,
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
