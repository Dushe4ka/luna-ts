import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { userStateDir } from "@luna/core";
import type { OcrPackInfo } from "../materials/ocr/provider.ts";
import { uploadBytes } from "./materials.ts";

export interface OcrPolicy {
  readonly trustedSha256?: readonly string[];
  readonly canSave?: boolean;
}

export class OcrFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 409 | 413 = 409,
  ) {
    super(message);
  }
}

export const denied = () => new OcrFailure("denied", "Нет доступа к источнику.", 403);
export const invalid = () =>
  new OcrFailure("invalid_page", "Проверьте формат и номер страницы.", 400);
export const limit = () =>
  new OcrFailure("limit", "Превышен лимит OCR. Очистите страницы или уменьшите размер файла.", 413);
export const busy = () => new OcrFailure("busy", "Распознавание уже выполняется.");

/** Единственный путь назначает сервер. Доверие исходит только из кода сборки T8 или хоста. */
export class LocalPack {
  private readonly folder: string;
  readonly path: string;
  private readonly trust: readonly string[] | undefined;
  private verified?: { stamp: string; info: OcrPackInfo };
  constructor(env: Record<string, string | undefined>, policy: OcrPolicy) {
    this.folder = join(userStateDir(env), "ocr");
    this.path = join(this.folder, "module.lunaocr");
    this.trust = policy.trustedSha256?.slice();
  }

  private async checkDirectory() {
    if (!isAbsolute(this.folder) || /^[\\/]{2}/.test(this.folder)) throw denied();
    const stat = await lstat(this.folder).catch((err) => {
      if (err.code !== "ENOENT") throw denied();
    });
    if (stat && !stat.isDirectory()) throw denied();
  }

  private async stamp() {
    await this.checkDirectory();
    const stat = await lstat(this.path).catch((err) => {
      if (err.code === "ENOENT")
        throw new OcrFailure("missing", "Локальный комплект OCR не найден.");
      throw denied();
    });
    if (!stat.isFile()) throw new OcrFailure("invalid_pack", "Некорректный комплект OCR.");
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
  }

  async inspect(receipt: { stamp: string; version: string } | null) {
    const stamp = await this.stamp();
    if (!receipt || receipt.stamp !== stamp)
      throw new OcrFailure("untrusted", "Комплект изменён. Установите проверенную копию.");
    return receipt;
  }

  async check(receipt: { stamp: string; version: string } | null) {
    const { stamp } = await this.inspect(receipt);
    if (this.verified?.stamp === stamp) return this.verified.info;
    const { verifyOcrPack } = await import("../materials/ocr/provider.ts");
    const info = await verifyOcrPack(this.path, this.trust);
    this.verified = { stamp, info };
    return info;
  }

  async install(request: Request, signal: AbortSignal) {
    const { verifyOcrPack, OCR_MAX_PACK_BYTES } = await import("../materials/ocr/provider.ts");
    if (Number(request.headers.get("content-length")) > OCR_MAX_PACK_BYTES) throw limit();
    await this.checkDirectory();
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    await this.checkDirectory();
    const temp = join(this.folder, `${crypto.randomUUID()}.part`);
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        let size = 0;
        for await (const part of uploadBytes(request.body, signal)) {
          size += part.byteLength;
          if (size > OCR_MAX_PACK_BYTES) throw limit();
          await file.writeFile(part);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const { version } = await verifyOcrPack(temp, this.trust);
      signal.throwIfAborted();
      await rename(temp, this.path);
      return { version, stamp: await this.stamp() };
    } finally {
      await rm(temp, { force: true });
    }
  }

  async remove() {
    await this.checkDirectory();
    await rm(this.path, { force: true });
  }
}
