/**
 * Субагенты приложения: пользовательский и проектный `subagents.toml` поверх встроенных
 * профилей ядра (порт `PY/luna/extensions/subagents.py`).
 *
 * Отличие от Python (решение R1 задачи 6 фазы 6b): профили живые — {@link SubagentCatalog}
 * на каждое обращение перечитывает оба файла и сравнивает SHA-256 их содержимого с прошлым,
 * поэтому новый, изменённый или выключенный профиль виден модели со следующего шага того же
 * хода без пересборки агента. Содержимое, а не `mtime`+размер (как Python), потому что правка
 * той же длины в пределах гранулярности `mtime` иначе пропускается.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  BUILTIN_SUBAGENTS,
  MAX_SUBAGENTS_TOML_BYTES,
  parseSubagentsToml,
  readTextBounded,
  SubagentConfigError,
  type SubagentSpec,
  userConfigDir,
} from "@luna/core";
import { LunaConfigError } from "../config/credentials.ts";

type Env = Record<string, string | undefined>;

/** Пользовательский файл, затем проектный `.luna/subagents.toml` (проектный перекрывает). */
export function subagentFiles(workdir: string, env: Env): [string, string] {
  return [join(userConfigDir(env), "subagents.toml"), join(workdir, ".luna", "subagents.toml")];
}

/** Прочитанный файл: текст, `null` — файла нет, `Error` — прочитать нельзя. */
type Read = { path: string; text: string | null; error: Error | null };

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readFile(path: string): Read {
  try {
    return { path, text: readTextBounded(path, MAX_SUBAGENTS_TOML_BYTES), error: null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path, text: null, error: null };
    return { path, text: null, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Отпечаток прочитанных файлов: SHA-256 содержимого (нет файла — `null`, ошибка — её текст). */
function stampOf(files: readonly Read[]): string {
  return JSON.stringify(
    files.map((f) =>
      f.error !== null ? `!${f.error.message}` : f.text === null ? null : sha256(f.text),
    ),
  );
}

/** Профили из прочитанных файлов; битый файл — {@link LunaConfigError}. */
function specsOf(
  files: readonly Read[],
  onWarn?: (text: string) => void,
): Record<string, SubagentSpec> {
  let specs: Record<string, SubagentSpec> = { ...BUILTIN_SUBAGENTS };
  try {
    for (const { path, text, error } of files) {
      if (error !== null) throw new SubagentConfigError(`cannot read ${path}: ${error.message}`);
      if (text === null) continue;
      specs = parseSubagentsToml(path, text, specs, onWarn ? { onWarn } : {});
    }
  } catch (err) {
    if (err instanceof SubagentConfigError) throw new LunaConfigError(err.message);
    throw err;
  }
  return specs;
}

const readAll = (workdir: string, env: Env): Read[] => subagentFiles(workdir, env).map(readFile);

/** Отпечаток файлов субагентов: SHA-256 содержимого обоих (меняется при правке или удалении). */
export function subagentStamp(workdir: string, env: Env): string {
  return stampOf(readAll(workdir, env));
}

/** Все субагенты (неверное описание — {@link LunaConfigError}). */
export function loadSubagentsFor(
  workdir: string,
  env: Env,
  onWarn?: (text: string) => void,
): Record<string, SubagentSpec> {
  return specsOf(readAll(workdir, env), onWarn);
}

/**
 * `(name, description)` каждого доступного субагента. `project: false` — без проектного
 * файла (`luna agents` в недоверенной папке).
 */
export function subagentSummaries(
  workdir: string,
  env: Env,
  opts: { project?: boolean } = {},
): Array<[string, string]> {
  const paths = subagentFiles(workdir, env);
  // недоверенная папка: проектный файл не открывается вовсе
  const specs = specsOf((opts.project === false ? paths.slice(0, 1) : paths).map(readFile));
  return Object.values(specs).map((s): [string, string] => [s.name, s.description]);
}

export interface SubagentCatalogOptions {
  delegates?: readonly string[];
  project?: boolean;
  approved?: Readonly<Record<string, SubagentSpec>>;
  onEmpty?: () => void;
  workdir: string;
  env: Env;
  onWarn: (text: string) => void;
}

/**
 * Живые профили субагентов (R1). {@link current} на каждое обращение читает оба файла
 * (`readTextBounded`, 1 MiB) и, если отпечаток содержимого изменился, перечитывает профили.
 * Без привязки сохраняем последние рабочие профили при ошибке чтения во время сессии.
 * С привязкой до пересборки можно только потерять доступ к исполнителям.
 */
export class SubagentCatalog {
  private readonly paths: string[];
  private readonly onWarn: (text: string) => void;
  private readonly delegates: ReadonlySet<string> | undefined;
  private readonly onEmpty: SubagentCatalogOptions["onEmpty"];
  private stamp: string;
  private specs: Readonly<Record<string, SubagentSpec>>;
  private error: string | null = null;

  constructor(opts: SubagentCatalogOptions) {
    this.delegates = opts.delegates && new Set(opts.delegates);
    this.onEmpty = opts.onEmpty;
    this.paths = subagentFiles(opts.workdir, opts.env).slice(0, opts.project === false ? 1 : 2);
    this.onWarn = opts.onWarn;
    const files = this.delegates?.size === 0 ? [] : this.paths.map(readFile);
    this.specs = this.select(files, opts.approved);
    if (opts.approved && Object.keys(this.specs).length !== Object.keys(opts.approved).length)
      throw new LunaConfigError("Состав или настройки исполнителей изменились. Проверьте профиль.");
    this.stamp = stampOf(files);
  }

  private select(files: readonly Read[], previous?: Readonly<Record<string, SubagentSpec>>) {
    const specs = specsOf(files, this.onWarn);
    if (this.delegates) {
      for (const [name, spec] of Object.entries(specs)) {
        // Новый получатель или новая сборка требуют повторной проверки профиля ведущего.
        if (
          !this.delegates.has(name) ||
          (previous && JSON.stringify(previous[name]) !== JSON.stringify(spec))
        ) {
          delete specs[name];
        }
      }
    }
    return Object.freeze(specs);
  }

  /** Текущие профили (файлы проверяются на каждое обращение). */
  current(): Readonly<Record<string, SubagentSpec>> {
    if (this.delegates?.size === 0) return this.specs;
    const files = this.paths.map(readFile);
    const stamp = stampOf(files);
    if (stamp === this.stamp) return this.specs;
    this.stamp = stamp;
    try {
      this.specs = this.select(files, this.specs);
      this.error = null;
    } catch (err) {
      if (!(err instanceof LunaConfigError)) throw err;
      this.error = errorText(err);
      if (this.delegates) {
        this.specs = Object.freeze({});
        this.onWarn(`subagents.toml: ${this.error}`);
      } else {
        this.onWarn(`subagents.toml: ${this.error}; the previous subagents stay in use`);
      }
    }
    if (this.delegates && !Object.keys(this.specs).length) this.onEmpty?.();
    return this.specs;
  }

  /** Имена текущих профилей (для `@name`). */
  names(): Set<string> {
    return new Set(Object.keys(this.current()));
  }

  /** Почему последняя версия файлов не прочиталась (`null` — прочиталась). */
  problem(): string | null {
    this.current();
    return this.error;
  }
}
