import type { LunaClient, Material } from "@luna/client";
import { FILE_ACCEPT } from "../components/useAttachmentDraft.ts";

export function invalidFile(file: File): string | null {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  if (!FILE_ACCEPT.split(",").includes(ext)) return "Формат файла не поддерживается.";
  if (!file.size) return "Файл пуст.";
  const limit = /\.(png|jpe?g)$/.test(ext) ? 5 : 25;
  return file.size > limit * 1024 * 1024 ? `Размер файла превышает ${limit} МиБ.` : null;
}

/** До отправки вложение принадлежит сфере. Отмена удаляет только её черновик. */
async function prepareMaterial(
  client: LunaClient,
  id: string,
  file: File,
  signal: AbortSignal,
): Promise<Material> {
  const request = crypto.randomUUID();
  const cancel = () => void client.cancelMaterialUpload(id, request).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  let material: Material | undefined;
  try {
    material = await client.uploadMaterial(id, file, request, signal);
    const deadline = Date.now() + 120_000;
    while (material.status === "processing") {
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw new Error("timeout");
      await new Promise((resolve) => setTimeout(resolve, 500));
      signal.throwIfAborted();
      material = await client.getMaterial(id, material.id);
    }
    signal.throwIfAborted();
    if (material.status !== "ready") throw new Error("failed");
    return material;
  } catch (error) {
    if (material) await client.deleteDraftMaterial(id, material.id).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** IPC пересоздаёт File при повторной отправке. Сравниваем только после потери подтверждения. */
async function sameFile(a: File, b: File): Promise<boolean> {
  if (a === b) return true;
  if (a.name !== b.name || a.size !== b.size) return false;
  const first = new Uint8Array(await a.arrayBuffer());
  const second = new Uint8Array(await b.arrayBuffer());
  return first.every((byte, index) => byte === second[index]);
}

export async function sameFiles(a: File[], b: File[]): Promise<boolean> {
  if (a.length !== b.length) return false;
  for (const [index, file] of a.entries()) {
    const other = b[index];
    if (!other || !(await sameFile(file, other))) return false;
  }
  return true;
}

export async function deleteDrafts(client: LunaClient, id: string, materialIds: string[]) {
  await Promise.allSettled(
    materialIds.map((materialId) => client.deleteDraftMaterial(id, materialId)),
  );
}

export async function prepareMaterials(
  client: LunaClient,
  id: string,
  files: File[],
  signal: AbortSignal,
): Promise<Material[]> {
  const ready: Material[] = [];
  try {
    for (const file of files) {
      signal.throwIfAborted();
      ready.push(await prepareMaterial(client, id, file, signal));
    }
    return ready;
  } catch (error) {
    // Текущий файл очищает prepareMaterial, здесь остаются только предыдущие.
    await deleteDrafts(
      client,
      id,
      ready.map((m) => m.id),
    );
    throw error;
  }
}
