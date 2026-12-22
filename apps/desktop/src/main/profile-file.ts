import { constants } from "node:fs";
import { lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { PortableProfile } from "@luna/protocol";
import { PROFILE_FILE_BYTES } from "../shared/bridge.ts";

export interface ProfileDialogs {
  chooseProfileImport(): Promise<string | null>;
  chooseProfileExport(): Promise<string | null>;
}

const sensitive = [
  /(?:authorization|x-api-key|cookie)["']?\s*[:=]|\bbearer\s+\S/i,
  /(?:api[-_ ]?key|token|password|passwd|secret|signature|credential|пароль|токен)["']?\s*[:=]\s*\S/i,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{6,}/,
  /-----BEGIN [\w ]*PRIVATE KEY-----/,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /\/\/[^\s/?#]*@|[?&#](?:key|auth|sig|code|password|access_token)=/i,
  /(?:^|[\s"'(@=])(?:file:|[a-z]:[\\/]|\\\\|~?\/[^/\s]+\/)/i,
];

// Только после строгой схемы. Проверяем также имена ссылок и выбранную модель.
function hasSensitiveText(value: unknown): boolean {
  if (typeof value === "string") {
    const text = value
      .normalize("NFKC")
      .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    return sensitive.some((pattern) => pattern.test(text));
  }
  return !!value && typeof value === "object" && Object.values(value).some(hasSensitiveText);
}

class ProfileFileError extends Error {}

function validate(value: unknown): PortableProfile {
  const result = PortableProfile.safeParse(value);
  if (!result.success) throw new ProfileFileError("Неверный формат профиля");
  if (hasSensitiveText(result.data.spec)) {
    throw new ProfileFileError("В профиле обнаружен возможный секрет или локальный путь");
  }
  return result.data;
}

function checkSize(size: number) {
  if (size > PROFILE_FILE_BYTES) throw new ProfileFileError("Размер профиля превышает 64 КиБ");
}

function checkPath(path: string) {
  if (
    !isAbsolute(path) ||
    extname(path).toLowerCase() !== ".json" ||
    /^[\\/]{2}/.test(path) ||
    /[\\/:<>?"|*\p{Cc}\p{Cf}]/u.test(basename(path))
  ) {
    throw new ProfileFileError("Выберите локальный файл JSON");
  }
}

async function readProfile(path: string): Promise<PortableProfile> {
  checkPath(path);
  if (!(await lstat(path)).isFile()) throw new Error();
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error();
    checkSize(stat.size);
    // Даже если файл вырос после stat, читаем максимум лимит и один контрольный байт.
    const bytes = Buffer.alloc(PROFILE_FILE_BYTES + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
      checkSize(size);
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    } catch {
      throw new ProfileFileError("Неверный формат профиля");
    }
    return validate(value);
  } finally {
    await handle.close();
  }
}

async function saveProfile(
  path: string,
  text: string,
  current: () => boolean,
): Promise<"saved" | "cancelled"> {
  checkPath(path);
  const target = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (target && !target.isFile()) throw new Error();
  const dir = await mkdtemp(join(dirname(path), ".luna-profile-"));
  try {
    const file = join(dir, "export");
    await writeFile(file, text, { flag: "wx", mode: 0o600 });
    if (!current()) return "cancelled";
    await rename(file, path);
    return "saved";
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Диалог и операция с файлом принадлежат одному окну. Ошибки ОС не раскрывают путь. */
export function createProfileFiles(dialogs: ProfileDialogs) {
  let busy = false;
  return {
    async exportProfileFile(
      value: unknown,
      current: () => boolean,
    ): Promise<"saved" | "cancelled"> {
      if (busy || !current()) return "cancelled";
      busy = true;
      try {
        const text = JSON.stringify(validate(value), null, 2);
        checkSize(Buffer.byteLength(text));
        const path = await dialogs.chooseProfileExport();
        if (!path || !current()) return "cancelled";
        return await saveProfile(path, text, current);
      } catch (error) {
        if (error instanceof ProfileFileError) throw error;
        throw new Error("Не удалось сохранить профиль");
      } finally {
        busy = false;
      }
    },

    async importProfileFile(current: () => boolean): Promise<PortableProfile | null> {
      if (busy || !current()) return null;
      busy = true;
      try {
        const path = await dialogs.chooseProfileImport();
        if (!path || !current()) return null;
        const profile = await readProfile(path);
        return current() ? profile : null;
      } catch (error) {
        if (error instanceof ProfileFileError) throw error;
        throw new Error("Не удалось прочитать профиль");
      } finally {
        busy = false;
      }
    },
  };
}
