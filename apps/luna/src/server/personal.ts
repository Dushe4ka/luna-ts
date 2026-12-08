/**
 * «Личное»: одна папка для всех личных бесед (по умолчанию `<Документы>/Luna`) и ленивая
 * папка материалов беседы `<папка>/<ГГГГ-ММ-ДД название>/`. Сама папка беседы не создаётся:
 * агенту только сообщается её путь, он создаёт её при записи первого файла.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type AbsPath, isWithinReal, type ProjectIndex, toAbsPath } from "@luna/core";
import { userSetting } from "../config/config.ts";

type Env = Record<string, string | undefined>;

/** Сколько символов остаётся от названия беседы в имени папки. */
const TITLE_MAX = 60;

/** Зарезервированные имена Windows: само имя или имя перед расширением, без учёта регистра. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Папка «Личного»: `[personal] dir` пользовательского конфига, иначе `LUNA_PERSONAL_DIR`
 * (десктоп передаёт «Документы» ОС), иначе `<домашняя>/Documents/Luna`.
 */
export function personalDir(env: Env): string {
  return personalDirWithSource(env).dir;
}

/** Откуда взята папка «Личного» (поле `personal_dir_source` в `GET /settings`). */
export type PersonalDirSource = "config" | "env" | "default";

/** Папка «Личного» и откуда она взята (порядок — как у {@link personalDir}). */
export function personalDirWithSource(env: Env): { dir: string; source: PersonalDirSource } {
  const configured = userSetting("personal.dir", env);
  if (typeof configured === "string" && configured.trim() !== "") {
    return { dir: resolve(configured), source: "config" };
  }
  const fromEnv = env.LUNA_PERSONAL_DIR;
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { dir: resolve(fromEnv), source: "env" };
  }
  return {
    dir: join(env.HOME || env.USERPROFILE || homedir(), "Documents", "Luna"),
    source: "default",
  };
}

/** Реальный путь папки «Личного» (ключ сравнения, как у журнала и `ProjectIndex`). */
export function personalKey(env: Env): string {
  try {
    return toAbsPath(personalDir(env));
  } catch {
    return personalDir(env);
  }
}

/** Запрещённые символы → `_`, пробелы схлопнуты, точки и пробелы по краям срезаны. */
function cleanChars(name: string): string {
  return (
    name
      // biome-ignore lint/suspicious/noControlCharactersInRegex: управляющие символы запрещены в именах
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^ +/, "")
      .replace(/[. ]+$/, "")
  );
}

/** Безопасный сегмент пути для Windows и POSIX (без даты и без обрезки по длине). */
export function safeSegment(name: string): string {
  const out = cleanChars(name);
  return RESERVED.test(out) ? `${out}_` : out;
}

/** Обрезать `text` до `max` символов по границе слова (нет пробела — жёстко). */
function clip(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max);
  if (chars[max] === " ") return cut.join("");
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : cut).join("");
}

/** Имя папки материалов: `ГГГГ-ММ-ДД название` (дата — локальная, от времени создания). */
export function materialsName(created: number, title: string): string {
  const d = new Date(created * 1000);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  // сначала замена символов, потом обрезка: обрезанный хвост не оставит точку или пробел
  // (зарезервированные имена Windows не нужны: дата впереди делает имя безопасным)
  const clean = cleanChars(clip(cleanChars(title), TITLE_MAX));
  return `${date} ${clean || "беседа"}`;
}

/**
 * Создать папку «Личного» и отметить её доверенной. Возвращает реальный путь. Вызывается при
 * первой личной беседе: пользователь выбрал «Личное» сам, отдельного вопроса о доверии нет.
 */
export function ensurePersonal(env: Env, index: ProjectIndex): AbsPath {
  const dir = personalDir(env);
  mkdirSync(dir, { recursive: true });
  const real = toAbsPath(dir);
  if (!index.isTrusted(real)) index.trust(real);
  return real;
}

/** Лежит ли `path` строго внутри `root` (реальные пути, симлинки раскрыты). */
export function insideReal(root: string, path: string): boolean {
  try {
    return isWithinReal(path, root) && !isWithinReal(root, path);
  } catch {
    return false;
  }
}
