/**
 * Самоулучшающиеся профили субагентов: сведение журнала сборок в `subagents.toml` (порт
 * `PY/luna/extensions/autoprofiles.py`).
 *
 * Политика — здесь, механика — в ядре (`AssemblyLog`, `propose`, `checkCandidate`): куда
 * сохраняется профиль, версии и откат, автоотключение и часовое окно, которое держит анализ
 * не чаще одного запроса в час (правило про API-ключи, R2).
 *
 * Отличия от Python (решения задачи 7 фазы 6b):
 * - TOML правится через `@decimalturn/toml-patch` (`patch`) поверх `parse` той же
 *   библиотеки: комментарии и порядок чужих таблиц сохраняются. Новый профиль дописывается
 *   в конец файла секцией `[subagent.<name>]` (сам `patch` положил бы его точечной inline-
 *   таблицей в начало файла); изменённый профиль правится на месте — ключи, которых раньше
 *   не было, встают в конец таблицы. Результат каждой правки перечитывается `smol-toml`
 *   (тем же парсером, что и каталог) и сверяется с тем, что хотели записать.
 * - Inline-таблица `subagent = { … }` (tomlkit отличает её от `[subagent]`, `smol-toml` —
 *   нет) распознаётся по правилу TOML: к ней нельзя дописать `[subagent.<имя>]`.
 * - Время записей журнала (версии) — подменяемые часы `clock`, те же, что у часового окна:
 *   в тестах порядок записей детерминирован (в Python — `time.time()`).
 * - Фоновые анализы и недельный анализ сервера — в одном реестре процесса
 *   ({@link startBackground}): пока идёт любой из них, триггер по счётчику новый не
 *   запускает; {@link stopBackground} отменяет оба (через `AbortSignal`).
 * - Межпроцессная блокировка файла подменяема (`lock`) — шов тестов вместо `monkeypatch`.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, join } from "node:path";
import { patch, parse as patchParse, stringify } from "@decimalturn/toml-patch";
import {
  AssemblyLog,
  BUILTIN_SUBAGENTS,
  type Candidate,
  checkCandidate,
  DistillError,
  type DistillVerdict,
  type FetchLike,
  gated,
  isWithin,
  LunaError,
  limited,
  MAX_SUBAGENTS_TOML_BYTES,
  type PluginPolicy,
  type ProfileVersion,
  type Provider,
  propose,
  pyRepr,
  type RateGate,
  type RunRecord,
  readTextBounded,
  type Session,
  type SlotGate,
  shouldDisable,
  tryFileLock,
  userConfigDir,
  withFileLock,
} from "@luna/core";
import type { NoticeLevel } from "@luna/protocol";
import { parse as smolParse } from "smol-toml";
import type { LunaConfig } from "../config/config.ts";
import { LunaConfigError } from "../config/credentials.ts";
import { writeAtomic } from "../config/files.ts";
import {
  buildProvider,
  checkedModelBase,
  mergeProviders,
  modelPolicy,
  ollamaEndpoint,
  PROVIDERS,
} from "../config/providers.ts";
import { roleAssignments, roleModel, rolesFromConfig } from "../config/roles.ts";
import { isLocalUrl } from "../config/url.ts";
import { dbPath } from "../store.ts";

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

export const HOUR = 3600;
export const WEEK = 7 * 86400;
export const EVERY = 20;
const LAST_TS = "distill_last_ts";
const LAST_ID = "distill_last_id";

// --- журнал и уведомления ----------------------------------------------------

const JOURNALS = new Map<string, AssemblyLog>();

/** Журнал сборок процесса в `luna.db` (`dbPath(env)`), один на путь. */
export function openJournal(env: Env): AssemblyLog {
  const key = dbPath(env);
  let journal = JOURNALS.get(key);
  if (journal === undefined) {
    journal = new AssemblyLog(key);
    JOURNALS.set(key, journal);
  }
  return journal;
}

/** Закрыть все открытые журналы (смена каталога настроек в тестах, конец сервера). */
export function closeJournals(): void {
  for (const journal of JOURNALS.values()) journal.close();
  JOURNALS.clear();
}

const isLevel = (level: string): level is NoticeLevel =>
  ["dim", "info", "ok", "warn", "error"].includes(level);

/**
 * Отдать каждое накопленное уведомление в `emit(level, text)`; вернуть их число. Если `emit`
 * бросил, невзятые уведомления возвращаются в очередь, а ошибка летит дальше.
 */
export function deliverNotices(
  journal: AssemblyLog,
  emit: (level: NoticeLevel, text: string) => void,
): number {
  const notices = journal.drainNotices();
  for (let i = 0; i < notices.length; i++) {
    const [level, text] = notices[i] as [string, string];
    try {
      emit(isLevel(level) ? level : "info", text);
    } catch (err) {
      for (const [l, t] of notices.slice(i)) journal.pushNotice(l, t);
      throw err;
    }
  }
  return notices.length;
}

/** Что сделал один анализ. */
export class DistillReport {
  saved: string[] = [];
  rejected: Array<[string, string]> = [];
  skipped = "";

  /** Сводка для человека. */
  lines(): string[] {
    if (this.skipped) return [this.skipped];
    const out = [...this.saved, ...this.rejected.map(([n, r]) => `not saved: ${n} — ${r}`)];
    return out.length ? out : ["no repeating assemblies found"];
  }
}

/** Отчёт и все остальные накопленные уведомления (показываются все, очередь пустеет). */
export function reportLines(journal: AssemblyLog, report: DistillReport): string[] {
  const out = report.lines();
  deliverNotices(journal, (_level, text) => {
    if (!report.saved.includes(text)) out.push(text);
  });
  return out;
}

// --- файлы subagents.toml ----------------------------------------------------

/** `subagents.toml` не удалось прочитать или записать. */
export class ProfileFileError extends LunaError {
  override name = "ProfileFileError";
}

/**
 * Межпроцессная блокировка одного чтения-правки-записи файла. `wait: false` — не ждать:
 * lock занят — `null`, `fn` не вызывается.
 */
export type ProfileLock = <T>(
  lockPath: string,
  fn: () => T,
  opts: { wait: boolean },
) => { value: T } | null;

const defaultLock: ProfileLock = (lockPath, fn, { wait }) => {
  if (wait) {
    return {
      value: withFileLock(lockPath, fn, {
        onTimeout: (path) => new ProfileFileError(`timed out waiting for ${path}`),
      }),
    };
  }
  const release = tryFileLock(lockPath);
  if (release === null) return null;
  try {
    return { value: fn() };
  } finally {
    release();
  }
};

const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Прочитанный файл: текст и разобранный документ. */
interface Doc {
  text: string;
  data: Table;
}

/**
 * Python `_read_doc`: текст и документ; нет файла — пустой документ. `real` — проверенный
 * путь, откуда читать (`path` — для текстов ошибок).
 */
function readDoc(path: string, real: string = path): Doc {
  let text = "";
  let data: Table;
  try {
    if (existsSync(real)) text = readTextBounded(real, MAX_SUBAGENTS_TOML_BYTES);
    data = smolParse(text) as Table;
  } catch (err) {
    throw new ProfileFileError(`cannot read ${path}: ${errText(err)}`);
  }
  // профили пишутся таблицами [subagent.<name>]; всё остальное править не нам
  if (Object.hasOwn(data, "subagent") && !(isTable(data.subagent) && appendable(text))) {
    throw new ProfileFileError(`cannot read ${path}: 'subagent' must be a table`);
  }
  return { text, data };
}

/** К документу можно дописать `[subagent.<имя>]` (`subagent` — не inline-таблица). */
function appendable(text: string): boolean {
  try {
    smolParse(`${text}\n[subagent.luna-probe-0]\n`);
    return true;
  } catch {
    return false;
  }
}

/** Python `_target`: настоящий файл за `path` (симлинк dotfiles правится по цели). */
function userTarget(path: string): string {
  try {
    if (lstatSync(path).isSymbolicLink()) return realpathSync(path);
  } catch {
    // файла ещё нет
  }
  return path;
}

/** Путь существует (сам симлинк, даже висячий, тоже считается). */
function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const profilesOf = (data: Table): Table => (isTable(data.subagent) ? data.subagent : {});

/** Python `_plain`: копия профиля, `null` — профиля нет; не таблица — как есть. */
function plain(value: unknown): unknown {
  if (value === undefined) return null;
  return isTable(value) ? { ...value } : value;
}

/** JSON с ключами по порядку: равенство словарей без учёта порядка ключей (как Python `==`). */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) =>
    isTable(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

const sameValue = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** Ключ TOML: голый, если можно, иначе строка в кавычках. */
const tomlKey = (name: string): string =>
  /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);

/**
 * Новый текст документа, где профиль `name` равен `data` (`null` — профиля нет). Новый
 * профиль дописывается секцией в конец, существующий правится `patch` на месте.
 */
function withProfile(path: string, doc: Doc, name: string, data: Table | null): string {
  const exists = Object.hasOwn(profilesOf(doc.data), name);
  let out: string;
  if (data !== null && !exists) {
    const head =
      doc.text === "" ? "" : doc.text.endsWith("\n") ? `${doc.text}\n` : `${doc.text}\n\n`;
    out = `${head}[subagent.${tomlKey(name)}]\n${stringify(data).trimEnd()}\n`;
  } else {
    const updated = patchParse(doc.text) as Table;
    const profiles = isTable(updated.subagent) ? updated.subagent : {};
    if (data === null) delete profiles[name];
    else profiles[name] = data;
    out = patch(doc.text, updated);
    if (!out.endsWith("\n") && (doc.text === "" || doc.text.endsWith("\n"))) out += "\n";
  }
  // правка проверяется тем же парсером, что и у каталога субагентов
  let check: Table;
  try {
    check = smolParse(out) as Table;
  } catch (err) {
    throw new ProfileFileError(`cannot update ${path}: ${errText(err)}`);
  }
  const got = plain(profilesOf(check)[name]);
  if (!sameValue(got, data)) {
    throw new ProfileFileError(`cannot update ${path}: the edit did not round-trip`);
  }
  return out;
}

/** Python `_profile_data`: порядок ключей дословно. */
function profileData(
  verdict: DistillVerdict,
  version: number,
  runs: ReadonlyMap<number, RunRecord>,
): Table {
  const c: Candidate = verdict.candidate;
  const seenModels = new Set(
    verdict.runs.filter((i) => runs.has(i)).map((i) => (runs.get(i) as RunRecord).spec.model),
  );
  const data: Table = { description: c.description, prompt: c.prompt, tools: [...c.tools] };
  if (c.skills.length) data.skills = [...c.skills];
  // модель сохраняется, только если её действительно использовали прогоны
  if (c.model && seenModels.has(c.model)) data.model = c.model;
  if (c.context) data.context = c.context;
  data.max_steps = c.maxSteps;
  if (verdict.writes) data.unsafe = true;
  data.auto = true;
  data.version = version;
  return data;
}

const versionOf = (spec: unknown): number => {
  const v = isTable(spec) ? (spec.version ?? 1) : 1;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : 1;
};

// --- AutoProfiles ------------------------------------------------------------

export interface AutoProfilesOptions {
  env: Env;
  /** Часы, секунды Unix (тесты подменяют). */
  clock?: () => number;
  /** Межпроцессная блокировка файла (тесты); по умолчанию `withFileLock`. */
  lock?: ProfileLock;
}

/** Сведение, сохранение, версии, откат и отключение автопрофилей. */
export class AutoProfiles {
  readonly journal: AssemblyLog;
  private readonly env: Env;
  private readonly clock: () => number;
  private readonly lock: ProfileLock;

  constructor(journal: AssemblyLog, opts: AutoProfilesOptions) {
    this.journal = journal;
    this.env = opts.env;
    this.clock = opts.clock ?? (() => Date.now() / 1000);
    this.lock = opts.lock ?? defaultLock;
  }

  /** Пользовательский `subagents.toml`. */
  userFile(): string {
    return join(userConfigDir(this.env), "subagents.toml");
  }

  /** Проектный `.luna/subagents.toml` папки `workdir`. */
  static projectFile(workdir: string): string {
    return join(workdir, ".luna", "subagents.toml");
  }

  // --- когда ----------------------------------------------------------------

  /** Сколько секунд осталось от часового окна (0 — анализ можно запускать). */
  waitLeft(): number {
    const last = this.journal.getMeta(LAST_TS);
    if (last === null) return 0;
    return Math.max(0, Number(last) + HOUR - this.clock());
  }

  /** После прошлого анализа накопилось достаточно запусков. */
  dueByCount(): boolean {
    const last = Number(this.journal.getMeta(LAST_ID) ?? 0) || 0;
    return this.journal.countAfter(last) >= EVERY;
  }

  /** Есть новые запуски, и с прошлого анализа прошла неделя. */
  dueWeekly(): boolean {
    if (this.journal.pending(1).length === 0) return false;
    const last = this.journal.getMeta(LAST_TS);
    return last === null || this.clock() - Number(last) >= WEEK;
  }

  /** Занять часовое окно атомарно (между процессами — `claimMeta`). */
  private claim(): boolean {
    const now = this.clock();
    const prev = this.journal.getMeta(LAST_TS);
    if (prev !== null && now - Number(prev) < HOUR) return false;
    return this.journal.claimMeta(LAST_TS, { expect: prev, value: String(now) });
  }

  // --- анализ ---------------------------------------------------------------

  /**
   * Один анализ: не больше одного запроса и не чаще раза в час. Окно занимается до запроса,
   * поэтому неудавшийся запрос тоже его занимает; повторов нет.
   */
  async distill(
    provider: Provider,
    model: string,
    opts: { allowWrite: boolean; signal?: AbortSignal },
  ): Promise<DistillReport> {
    const { allowWrite, signal } = opts;
    signal?.throwIfAborted();
    const report = new DistillReport();
    // синхронно, до первого await: два анализа одного процесса не проскочат вместе
    if (!this.claim()) {
      const minutes = Math.max(1, Math.ceil(this.waitLeft() / 60));
      report.skipped = `analysis ran recently; next in ${minutes} min`;
      return report;
    }
    const records = this.journal.pending(200);
    this.journal.setMeta(LAST_ID, String(this.journal.lastId()));
    if (records.length === 0) {
      report.skipped = "nothing new in the journal";
      return report;
    }
    let candidates: Candidate[];
    try {
      candidates = await propose(provider, model, records, signal);
    } catch (err) {
      if (!(err instanceof DistillError)) throw err;
      report.skipped = `analysis failed: ${err.message}`;
      return report;
    }
    const runsById = new Map(records.map((r) => [r.id, r]));
    const savedNames = new Set<string>();
    const usedRuns = new Set<number>();
    for (const proposed of candidates) {
      if (savedNames.has(proposed.name)) {
        report.rejected.push([proposed.name, "duplicate name in this analysis"]);
        continue;
      }
      const candidate: Candidate = {
        ...proposed,
        runs: proposed.runs.filter((i) => !usedRuns.has(i)),
      };
      const first = checkCandidate(candidate, runsById, { taken: new Map(), allowWrite });
      const [only] = first.workdirs;
      if (only === undefined) {
        report.rejected.push([candidate.name, first.reason || "no runs"]);
        continue;
      }
      const path = first.workdirs.length >= 2 ? this.userFile() : AutoProfiles.projectFile(only);
      let taken: Map<string, boolean>;
      try {
        taken = this.taken(path);
      } catch (err) {
        if (!(err instanceof ProfileFileError)) throw err;
        report.rejected.push([candidate.name, err.message]);
        continue;
      }
      const verdict = checkCandidate(candidate, runsById, { taken, allowWrite });
      if (!verdict.ok) {
        report.rejected.push([candidate.name, verdict.reason]);
        continue;
      }
      try {
        this.save(verdict, path, runsById);
      } catch (err) {
        if (!(err instanceof ProfileFileError || isSystemError(err))) throw err;
        report.rejected.push([candidate.name, errText(err)]);
        continue;
      }
      const text =
        `Luna сохранила профиль \`${candidate.name}\` ` +
        `(${verdict.successes}/${verdict.runs.length} успешно)`;
      this.journal.pushNotice("info", text);
      report.saved.push(text);
      savedNames.add(candidate.name);
      for (const id of verdict.runs) usedRuns.add(id);
    }
    return report;
  }

  /**
   * Занятые имена → `true`, если Luna может их перезаписать (автопрофили). Проектный файл
   * грузится после пользовательского и побеждает, поэтому автопрофиль в нём заслонил бы
   * ручной пользовательский: для проектной цели считаются оба файла.
   */
  private taken(path: string): Map<string, boolean> {
    const taken = new Map<string, boolean>(Object.keys(BUILTIN_SUBAGENTS).map((n) => [n, false]));
    const layers = [this.userFile()];
    if (path !== this.userFile()) layers.push(path);
    for (const layer of layers) {
      const doc = readDoc(layer, this.resolve(layer));
      for (const [name, cfg] of Object.entries(profilesOf(doc.data))) {
        const auto = isTable(cfg) && cfg.auto === true;
        taken.set(name, (taken.get(name) ?? true) && auto);
      }
    }
    return taken;
  }

  /**
   * Настоящий файл, который можно читать и править. Пользовательский файл идёт по симлинку
   * (dotfiles, как Python). Проектный — только если его настоящий путь внутри проекта:
   * симлинк из клонированного репозитория или от `execute` модели иначе дал бы дописать
   * `[subagent.*]` в любой TOML вне проекта (отличие от Python).
   */
  private resolve(path: string): string {
    if (path === this.userFile()) return userTarget(path);
    const workdir = dirname(dirname(path));
    const outside = () => new ProfileFileError(`${path} links outside the project`);
    let root: string;
    let real: string;
    try {
      root = realpathSync(workdir);
      const dir = dirname(path);
      if (lexists(path)) real = realpathSync(path);
      else if (lexists(dir)) real = join(realpathSync(dir), basename(path));
      else real = join(root, basename(dir), basename(path));
    } catch (err) {
      // висячий симлинк: цель не проверить — не трогаем
      if (lexists(path)) throw outside();
      throw new ProfileFileError(`cannot read ${path}: ${errText(err)}`);
    }
    if (!isWithin(real, root)) throw outside();
    return real;
  }

  /**
   * Python `_editing`: межпроцессный lock `.<имя>.lock` рядом с настоящим файлом; `fn`
   * получает проверенный путь. `wait: false` — lock занят — `null`.
   */
  private editing<T>(path: string, fn: (real: string) => T, wait = true): { value: T } | null {
    const real = this.resolve(path);
    mkdirSync(dirname(real), { recursive: true });
    return this.lock(join(dirname(real), `.${basename(real)}.lock`), () => fn(real), { wait });
  }

  /** То же с ожиданием lock. */
  private edit<T>(path: string, fn: (real: string) => T): T {
    return (this.editing(path, fn) as { value: T }).value;
  }

  /** Python `_write_doc`: атомарно, права файла сохраняются. */
  private writeDoc(real: string, text: string): void {
    writeAtomic(real, text);
  }

  private save(verdict: DistillVerdict, path: string, runs: ReadonlyMap<number, RunRecord>): void {
    const name = verdict.candidate.name;
    const { prev, data } = this.edit(path, (real) => {
      const doc = readDoc(path, real);
      const prev = plain(profilesOf(doc.data)[name]);
      if (prev !== null && !(isTable(prev) && prev.auto === true)) {
        throw new ProfileFileError(`${pyRepr(name)} became a hand-written profile in ${path}`);
      }
      const version = isTable(prev) ? versionOf(prev) + 1 : 1;
      const data = profileData(verdict, version, runs);
      this.writeDoc(real, withProfile(path, doc, name, data));
      return { prev: prev as Table | null, data };
    });
    this.journal.addVersion({
      name,
      path,
      action: prev ? "update" : "save",
      version: data.version as number,
      spec: data,
      prev,
      note: `${verdict.successes}/${verdict.runs.length} runs succeeded`,
      now: this.clock(),
    });
    this.journal.mark(verdict.runs, name);
  }

  // --- отключение, откат, история ---------------------------------------------

  /** Выключить автопрофиль, чьи последние запуски в основном неудачны. */
  checkDisable(name: string): string | null {
    const [latest] = this.journal.versions(name, 1);
    if (latest === undefined) return null;
    const path = latest.path;
    const recent = this.recentRuns(name, path);
    if (!shouldDisable(recent)) return null;
    // зовётся из `onRecorded` на пути хода: lock не ждём — занят, проверит следующий запуск
    let locked: { value: { current: Table; data: Table } | null } | null;
    try {
      locked = this.editing(
        path,
        (real) => {
          const doc = readDoc(path, real);
          const current = plain(profilesOf(doc.data)[name]);
          if (!isTable(current) || current.auto !== true || current.disabled === true) {
            return null;
          }
          const data = { ...current, disabled: true };
          this.writeDoc(real, withProfile(path, doc, name, data));
          return { current, data };
        },
        false,
      );
    } catch (err) {
      if (err instanceof ProfileFileError) return null;
      throw err;
    }
    const changed = locked?.value ?? null;
    if (changed === null) return null;
    const window = recent.slice(0, 10);
    this.journal.addVersion({
      name,
      path,
      action: "disable",
      version: versionOf(changed.current),
      spec: changed.data,
      prev: changed.current,
      note: "auto: low success",
      now: this.clock(),
    });
    const good = window.filter((r) => r.ok && !r.cancelled && !r.hitMaxSteps).length;
    const text = `Luna отключила профиль \`${name}\`: из последних ${window.length} запусков успешны ${good}`;
    this.journal.pushNotice("warn", text);
    return text;
  }

  /**
   * Запуски профиля в нынешнем виде — окно автоотключения: только записанные после его
   * последнего save / update / enable / undo в `path` (провалы старой версии не в счёт),
   * только самого профиля (не динамические сборки на его основе), а для проектного профиля —
   * только в этом проекте.
   */
  private recentRuns(name: string, path: string): RunRecord[] {
    const since =
      this.journal.versions(name, 200).find((v) => v.path === path && v.action !== "disable")?.ts ??
      null;
    const opts: { afterTs: number | null; dynamic: boolean; workdir?: string } = {
      afterTs: since,
      dynamic: false,
    };
    if (path !== this.userFile()) opts.workdir = dirname(dirname(path));
    return this.journal.recentFor(name, 10, opts);
  }

  /** Выключить профиль из `subagents.toml` или включить обратно. */
  setDisabled(name: string, disabled: boolean, opts: { workdir: string }): string {
    for (const path of [AutoProfiles.projectFile(opts.workdir), this.userFile()]) {
      if (!existsSync(path)) continue;
      let outcome: { current: Table; data: Table } | string | null;
      try {
        outcome = this.edit(path, (real) => {
          let doc: Doc;
          try {
            doc = readDoc(path, real);
          } catch (err) {
            if (err instanceof ProfileFileError) return err.message;
            throw err;
          }
          const current = plain(profilesOf(doc.data)[name]);
          if (!isTable(current)) return null;
          const data: Table = { ...current };
          if (disabled) data.disabled = true;
          else delete data.disabled;
          this.writeDoc(real, withProfile(path, doc, name, data));
          return { current, data };
        });
      } catch (err) {
        if (err instanceof ProfileFileError) return err.message;
        throw err;
      }
      if (outcome === null) continue;
      if (typeof outcome === "string") return outcome;
      this.journal.addVersion({
        name,
        path,
        action: disabled ? "disable" : "enable",
        version: versionOf(outcome.current),
        spec: outcome.data,
        prev: outcome.current,
        now: this.clock(),
      });
      return `${name}: ${disabled ? "disabled" : "enabled"} (${path})`;
    }
    return (
      `profile ${pyRepr(name)} is not defined in a subagents.toml ` +
      "(built-in profiles cannot be disabled here)"
    );
  }

  /** Откатить новейшее ещё не откаченное изменение `name`. */
  undo(name: string): string {
    const found: ProfileVersion | undefined = this.journal
      .versions(name, 200)
      .find((v) => v.action !== "undo" && !v.undone);
    if (found === undefined) return `nothing to undo for ${name}`;
    const path = found.path;
    let outcome: string | null;
    try {
      outcome = this.edit(path, (real) => {
        let doc: Doc;
        try {
          doc = readDoc(path, real);
        } catch (err) {
          if (err instanceof ProfileFileError) return err.message;
          throw err;
        }
        const current = plain(profilesOf(doc.data)[name]);
        if (!sameValue(current, found.spec)) {
          return `${name} was edited by hand after that change; nothing was undone`;
        }
        this.writeDoc(real, withProfile(path, doc, name, found.prev));
        return null;
      });
    } catch (err) {
      if (err instanceof ProfileFileError) return err.message;
      throw err;
    }
    if (outcome !== null) return outcome;
    this.journal.setUndone(found.id);
    const restored = found.prev ? versionOf(found.prev) : 0;
    this.journal.addVersion({
      name,
      path,
      action: "undo",
      version: restored,
      spec: found.prev,
      prev: found.spec,
      now: this.clock(),
    });
    return found.prev === null ? `${name}: removed` : `${name}: restored version ${restored}`;
  }

  /** Изменения профилей, новые первыми (местное время). */
  history(name: string | null = null): string[] {
    return this.journal.versions(name).map((v) => {
      const mark = v.undone ? " (undone)" : "";
      return `${localMinute(v.ts)}  ${v.action.padEnd(7)} ${v.name} v${v.version}  ${v.path}${mark}`;
    });
  }
}

/** `datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")`: местное время. */
function localMinute(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}`
  );
}

/** Ошибка ОС (Python `OSError`): у неё есть строковый `code`. */
const isSystemError = (err: unknown): boolean =>
  err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string";

// --- фоновые анализы ---------------------------------------------------------

interface BackgroundTask {
  readonly controller: AbortController;
  done: Promise<void>;
}

const TASKS = new Set<BackgroundTask>();

/**
 * Запустить работу в фоне процесса (фоновый анализ, недельный анализ сервера); её отменяет
 * {@link stopBackground}. Ошибка (не отмена) — `console.warn` с трассировкой.
 */
export function startBackground(
  label: string,
  fn: (signal: AbortSignal) => Promise<unknown>,
): void {
  const task: BackgroundTask = { controller: new AbortController(), done: Promise.resolve() };
  TASKS.add(task);
  const { signal } = task.controller;
  task.done = (async () => {
    try {
      await fn(signal);
    } catch (err) {
      if (!signal.aborted) {
        const trace = err instanceof Error ? (err.stack ?? err.message) : String(err);
        console.warn(`${label} failed: ${errText(err)}\n${trace}`);
      }
    } finally {
      TASKS.delete(task);
    }
  })();
}

/** Сколько фоновых работ идёт сейчас. */
export function backgroundCount(): number {
  return TASKS.size;
}

/** Отменить фоновые анализы и дождаться их (конец сервера и `luna run --no-server`). */
export async function stopBackground(): Promise<void> {
  const tasks = [...TASKS];
  for (const task of tasks) task.controller.abort();
  await Promise.allSettled(tasks.map((t) => t.done));
}

/**
 * `onRecorded` раннера: сначала проверка автоотключения, затем триггер каждые `EVERY`
 * запусков. Больше одного фонового анализа на процесс не бывает.
 */
export function makeOnRecorded(
  auto: AutoProfiles,
  opts: {
    /** Роль `fast` для анализа; функция вызывается только когда анализ действительно нужен. */
    fast: FastTarget | (() => FastTarget | Promise<FastTarget | null>);
    allowWrite: boolean;
  },
): (record: RunRecord, session: Session) => void {
  return (record) => {
    if (auto.journal.versions(record.baseProfile, 1).length) auto.checkDisable(record.baseProfile);
    if (TASKS.size > 0 || !auto.dueByCount() || auto.waitLeft() > 0) return;
    startBackground("background distill", async (signal) => {
      let target: FastTarget | null;
      try {
        target = typeof opts.fast === "function" ? await opts.fast() : opts.fast;
      } catch (err) {
        if (!(err instanceof LunaConfigError)) throw err;
        console.warn(`background distill skipped: ${err.message}`);
        return;
      }
      if (target)
        await auto.distill(target.provider, target.model, { allowWrite: opts.allowWrite, signal });
    });
  };
}

/** Провайдер и модель анализа. */
export type FastTarget = { provider: Provider; model: string };

/**
 * Провайдер и модель роли `fast` через `gate` (нет ключа — `LunaConfigError`). `base` —
 * подменённый основной адаптер (тесты CLI, `CliDeps.makeProvider`); модель тогда —
 * `config.model` или `"fake-model"`, как у `buildAgent`.
 */
export function fastTarget(
  config: LunaConfig,
  env: Env,
  gate: RateGate,
  opts: { base?: Provider | undefined; slots?: SlotGate | undefined } = {},
): { provider: Provider; model: string } {
  const registry = mergeProviders(config.customProviders);
  const wrap = (p: Provider): Provider => gated(p, gate);
  const roles = rolesFromConfig(config, registry, env, wrap);
  const { provider, model } =
    opts.base !== undefined
      ? { provider: opts.base, model: config.model || "fake-model" }
      : buildProvider(config.provider, config.model, { env, registry });
  const fast = roles.get("fast", wrap(provider), model);
  // Один слот на выбранный поток, без проектного предела и уведомлений чата.
  return opts.slots ? { ...fast, provider: limited(fast.provider, opts.slots) } : fast;
}

/** Только для фонового анализа общего журнала. Проверяем получателя до чтения ключа. */
export function backgroundFastTarget(
  config: LunaConfig,
  env: Env,
  gate: RateGate,
  opts: { base?: Provider | undefined; slots?: SlotGate | undefined },
): FastTarget | Promise<FastTarget | null> {
  if (!config.offline) return fastTarget(config, env, gate, opts);
  return offlineFastTarget(config, env, gate, opts.slots);
}

async function offlineFastTarget(
  config: LunaConfig,
  env: Env,
  gate: RateGate,
  slots?: SlotGate,
): Promise<FastTarget | null> {
  const registry = mergeProviders(config.customProviders);
  const fast = roleAssignments(config, registry).find(({ role }) => role === "fast");
  const name = fast?.provider ?? config.provider;
  const spec = registry[name];
  if (!spec?.baseUrl || spec.project || (name !== "ollama" && Object.hasOwn(PROVIDERS, name)))
    return null;
  const model = fast ? roleModel(fast, registry) : config.model;
  const base = name === "ollama" ? ollamaEndpoint(env)?.baseUrl : spec.baseUrl;
  if (!base || (name === "ollama" && !isLocalUrl(base))) return null;
  // Здесь config.offline всегда true. В управляемой поставке это только loopback,
  // в обычной сохраняем проверку внутреннего DNS для своего сервера.
  const policy = modelPolicy(env, { mode: "local" });
  const transport = await localTransport(base, policy);
  if (!transport) return null;
  // Адаптер чата может принадлежать проекту. Журнал отправляем только проверенным транспортом.
  const built = buildProvider(name, model, { env, registry, fetch: transport });
  const paced = gated(built.provider, gate);
  return { model: built.model, provider: slots ? limited(paced, slots) : paced };
}

/** У сохранённого сервера может быть корпоративное DNS-имя. Не допускаем повторного
 * разрешения имени после проверки, сохраняем Host и имя для TLS. */
export async function localTransport(
  base: string,
  policy?: PluginPolicy,
): Promise<FetchLike | null> {
  let url: URL;
  try {
    url = new URL(policy ? checkedModelBase(policy, base) : base);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  const { host, hostname, origin } = url;
  if (isIP(hostname.replace(/^\[|\]$/g, ""))) {
    if (!isLocalUrl(url.href)) return null;
  } else if (hostname !== "localhost") {
    const ips = await Bun.dns.lookup(hostname, { backend: "system" }).catch(() => []);
    if (
      !ips[0] ||
      !ips.every(({ address }) =>
        isLocalUrl(`http://${isIP(address) === 6 ? `[${address}]` : address}`),
      )
    )
      return null;
    url.hostname = ips[0].family === 6 ? `[${ips[0].address}]` : ips[0].address;
  }
  return async (raw, init) => {
    const request = new URL(raw);
    if (request.origin !== origin) throw new LunaConfigError("Unexpected provider origin");
    const target = new URL(url.origin);
    target.pathname = request.pathname;
    target.search = request.search;
    const headers = new Headers(init.headers);
    headers.set("host", host);
    return fetch(target.href, { ...init, headers, proxy: false, tls: { serverName: hostname } });
  };
}

/**
 * Старт сервера: анализ, если прошла неделя и есть новое. Ошибки сервер не роняют.
 */
export async function weeklyDistill(
  config: LunaConfig,
  env: Env,
  gate: RateGate,
  opts: { signal?: AbortSignal; slots?: SlotGate } = {},
): Promise<void> {
  try {
    const auto = new AutoProfiles(openJournal(env), { env });
    if (!auto.dueWeekly()) return;
    const target = backgroundFastTarget(config, env, gate, { slots: opts.slots });
    const fast = target instanceof Promise ? await target : target;
    if (!fast) return;
    await auto.distill(fast.provider, fast.model, {
      allowWrite: config.subagentsAllowWrite,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (opts.signal?.aborted) return;
    if (err instanceof LunaConfigError) {
      console.warn(`weekly distill skipped: ${err.message}`);
      return;
    }
    const trace = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.warn(`weekly distill failed: ${errText(err)}\n${trace}`);
  }
}
