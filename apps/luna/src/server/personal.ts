/**
 * «Личное»: одна папка для всех личных бесед (для новых профилей в каталоге состояния) и ленивая
 * папка материалов беседы `<папка>/<ГГГГ-ММ-ДД название>/`. Сама папка беседы не создаётся:
 * агенту только сообщается её путь, он создаёт её при записи первого файла.
 */
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type AbsPath, isWithinReal, ProjectIndex, toAbsPath, userStateDir } from "@luna/core";
import { userSetting } from "../config/config.ts";
import { dbPath } from "../store.ts";

type Env = Record<string, string | undefined>;

/** Сколько символов остаётся от названия беседы в имени папки. */
const TITLE_MAX = 60;

/** Зарезервированные имена Windows: само имя или имя перед расширением, без учёта регистра. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Папка «Личного»: `[personal] dir` пользовательского конфига, иначе `LUNA_PERSONAL_DIR`
 * или общий каталог по умолчанию. Старые пути не переносим: по ним хранится история.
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
  const dir = join(userStateDir(env), "personal");
  // До закрепления через PATCH /settings мог остаться только ключ в индексе.
  // Само наличие папки Documents/Luna не означает, что она принадлежит приложению.
  const index = new ProjectIndex(dbPath(env), { readonly: true });
  try {
    if (index.isOpen && !knownRoot(index, dir)) {
      for (const candidate of legacyDirs(env)) {
        if (knownRoot(index, candidate)) return { dir: candidate, source: "default" };
      }
    }
  } finally {
    index.close();
  }
  return { dir, source: "default" };
}

/** Не принимаем симлинк на другой доверенный проект за прежнее «Личное». */
function knownRoot(index: ProjectIndex, dir: string): boolean {
  try {
    const real = toAbsPath(dir);
    return real === join(toAbsPath(dirname(dir)), basename(dir)) && index.isTrusted(real);
  } catch {
    return false;
  }
}

function legacyDirs(env: Env): string[] {
  const docs = join(env.HOME || env.USERPROFILE || homedir(), "Documents", "Luna");
  const osDir = env.LUNA_LEGACY_PERSONAL_DIR;
  return osDir && osDir !== docs ? [osDir, docs] : [docs];
}

/** Ключ журнала. Подмена самого корня ссылкой не превращает её цель в «Личное». */
export function personalKey(env: Env): string {
  const dir = personalDir(env);
  try {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return join(toAbsPath(dirname(dir)), basename(dir));
    }
    return toAbsPath(dir);
  } catch {
    return dir;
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

/** Сравниваем реальные пути, включая домашнюю папку процесса и профиль Windows. */
export function homeOrRoot(real: AbsPath, env: Env): boolean {
  return (
    dirname(real) === real ||
    [env.HOME, env.USERPROFILE, homedir()].some((home) => home && real === toAbsPath(resolve(home)))
  );
}

export class PersonalDirError extends Error {
  constructor(readonly code: "personal_dir_unsafe" | "personal_dir_changed") {
    super(code);
  }
}

/**
 * Создать папку при явном выборе «Личного». Клиентам нужен свежий список проектов
 * только при появлении папки или первой выдаче доверия.
 */
export function ensurePersonal(
  env: Env,
  index: ProjectIndex,
  expectedPersonalDir?: string,
): { workdir: AbsPath; changed: boolean } {
  const dir = personalDir(env);
  const expected = toAbsPath(dir);
  if (homeOrRoot(expected, env)) throw new PersonalDirError("personal_dir_unsafe");
  // Клиент передаёт уже раскрытый путь. Повторное раскрытие после подмены
  // родителя симлинком подменило бы и подтверждённое пользователем значение.
  if (expectedPersonalDir !== undefined && expectedPersonalDir !== expected)
    throw new PersonalDirError("personal_dir_changed");
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = toAbsPath(dir);
  if (!lstatSync(dir).isDirectory() || real !== expected) {
    throw new Error("Invalid personal workspace");
  }
  const trusted = index.isTrusted(real);
  if (!trusted) index.trust(real);
  return { workdir: real, changed: !trusted || created !== undefined };
}

/**
 * Восстановить только корень уже доверенного «Личного». Берём сохранённый реальный
 * путь из индекса или журнала, не путь из запроса. Не выдаём доверие, не создаём
 * родителей и папки материалов. При ошибке история остаётся доступна для чтения.
 */
export function restorePersonal(env: Env, trustedPath: string): boolean {
  try {
    if (existsSync(trustedPath)) return false;
    const dir = personalDir(env);
    // Произвольный путь из настроек может быть на отключённом диске.
    // Автоматически воссоздаём только служебный корень и прежние стандартные пути.
    const managed = [
      join(userStateDir(env), "personal"),
      ...legacyDirs(env),
      env.LUNA_PERSONAL_DIR,
    ];
    if (!managed.includes(dir) || lstatSync(dir, { throwIfNoEntry: false })) return false;
    if (toAbsPath(dir) !== trustedPath || toAbsPath(trustedPath) !== trustedPath) return false;
    mkdirSync(trustedPath, { mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

/** Лежит ли `path` строго внутри `root` (реальные пути, симлинки раскрыты). */
export function insideReal(root: string, path: string): boolean {
  try {
    return isWithinReal(path, root) && !isWithinReal(root, path);
  } catch {
    return false;
  }
}
