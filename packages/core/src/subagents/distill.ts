/**
 * Сведение журнала сборок в переиспользуемые профили (порт `luna_core.distill`).
 *
 * Один запрос к дешёвой модели группирует похожие сборки и предлагает обобщённый профиль на
 * группу; что сохранить, решает код, а не модель: достаточно запусков и успехов, только
 * инструменты и скилы, которые запуски действительно использовали, не занятое ручным
 * профилем имя, права на запись в пределах `allow_write`.
 *
 * Нагрузка (R2): {@link propose} делает ровно один `provider.stream` и ничего — для пустого
 * журнала; как часто его звать, решает вызывающий (часовое окно через `claimMeta`).
 *
 * Отличия от Python:
 * - JSON строк журнала — через общий `pyJsonDumps` из `policy/pystr.ts` (тот же вывод, что
 *   `json.dumps(..., ensure_ascii=False)`), отдельный хелпер в этом модуле не нужен;
 * - целые в ответе модели — `Number.isInteger`: `1.0` в `runs`/`max_steps` принимается как `1`
 *   (`JSON.parse` не различает `1` и `1.0`);
 * - `tools`/`skills` в `spec` журнала, которые не массив, считаются пустыми (Python упал бы
 *   на `list(None)` или разобрал строку по символам).
 * - Python `Verdict` называется `DistillVerdict`: `Verdict` уже экспортирует `policy/policy.ts`.
 */
import { messageText, userMessage } from "@luna/protocol";
import { LunaError, ProviderError } from "../errors.ts";
import { comparePy, pyJsonDumps, pyLen, pyRepr, pySlice, pyStr, strip } from "../policy/pystr.ts";
import { StreamAccumulator } from "../providers/accumulator.ts";
import type { ModelRequest, Provider } from "../providers/types.ts";
import { type RunRecord, runSuccess } from "./assemblies.ts";
import { CHILD_FORBIDDEN, makeSpec, type SubagentSpec, WRITE_TOOLS } from "./spec.ts";

export const MIN_RUNS = 5;
export const MIN_SUCCESS = 0.7;
export const DISABLE_WINDOW = 10;
export const DISABLE_MIN_RUNS = 5;
export const DISABLE_BELOW = 0.5;
export const MAX_OUTPUT_TOKENS = 4000;
export const FIELD_CHARS = 1500;
export const INPUT_CHARS = 60_000;
export const MAX_STEPS_CAP = 200;

/** Python `re.fullmatch`: без флага `m` `$` — только конец строки, `"ab\n"` не проходит. */
const NAME = /^[a-z][a-z0-9-]{1,39}$/;

export const DISTILL_PROMPT = `You review a journal of subagent assemblies. Each line is one run: the prompt,
tools, skills, model and context the parent agent gave a subagent, the first
words of its task, and whether the run succeeded.

Find groups of runs that do the same kind of job, and propose one reusable
profile per group. Rules:
- Group only runs that really do the same kind of job.
- Generalise the prompt: no file names, ids or details of a single task.
- Use only tools and skills that the grouped runs used.
- List the ids of the runs in each group under "runs".
- Name profiles in kebab-case (a-z, 0-9, dashes), at most 40 characters.

Reply with JSON only, in this shape:
{"profiles": [{"name": "...", "description": "...", "prompt": "...",
  "tools": ["..."], "skills": ["..."], "model": null, "context": "",
  "max_steps": 30, "runs": [1, 2, 3]}]}
Reply {"profiles": []} when nothing repeats.
`;

/** Запрос анализа не удался. */
export class DistillError extends LunaError {
  override name = "DistillError";
}

/** Профиль, который модель предложила для группы запусков. */
export interface Candidate {
  name: string;
  description: string;
  prompt: string;
  tools: readonly string[];
  skills: readonly string[];
  model: string | null;
  context: string;
  maxSteps: number;
  runs: readonly number[];
}

/** Python `Candidate.to_spec`: профиль к сохранению (всегда `auto`). */
export function candidateToSpec(
  c: Candidate,
  opts: { unsafe: boolean; version: number },
): SubagentSpec {
  return makeSpec(c.name, c.description, c.prompt, {
    tools: c.tools,
    model: c.model,
    unsafe: opts.unsafe,
    isolation: "auto",
    maxSteps: c.maxSteps,
    maxCost: null,
    skills: c.skills,
    context: c.context,
    auto: true,
    version: opts.version,
  });
}

/** Что код решил о кандидате (Python `Verdict`; имя `Verdict` в ядре занято политикой). */
export interface DistillVerdict {
  candidate: Candidate;
  ok: boolean;
  reason: string;
  runs: readonly number[];
  successes: number;
  workdirs: readonly string[];
  writes: boolean;
}

const cut = (text: string): string =>
  pyLen(text) <= FIELD_CHARS ? text : `${pySlice(text, 0, FIELD_CHARS)}…`;

const specList = (spec: Record<string, unknown>, key: string): unknown[] => {
  const value = spec[key];
  return Array.isArray(value) ? [...value] : [];
};

const specStr = (spec: Record<string, unknown>, key: string): string =>
  Object.hasOwn(spec, key) ? pyStr(spec[key]) : "";

/** По JSON-строке на запуск; при переполнении `INPUT_CHARS` остаются новейшие. */
export function renderJournal(records: readonly RunRecord[]): string {
  const lines: string[] = [];
  let total = 0;
  for (let k = records.length - 1; k >= 0; k--) {
    const r = records[k] as RunRecord;
    const line = pyJsonDumps({
      id: r.id,
      workdir: r.workdir,
      base: r.baseProfile,
      dynamic: r.dynamic,
      success: runSuccess(r),
      task: r.taskHead,
      prompt: cut(specStr(r.spec, "prompt")),
      tools: specList(r.spec, "tools"),
      skills: specList(r.spec, "skills"),
      model: r.spec.model ?? null,
      context: cut(specStr(r.spec, "context")),
    });
    const size = pyLen(line) + 1;
    if (total + size > INPUT_CHARS) break;
    lines.push(line);
    total += size;
  }
  return lines.reverse().join("\n");
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Python `item.get(key, fallback)`: значение по умолчанию — только если ключа нет. */
const field = (item: Record<string, unknown>, key: string, fallback: unknown): unknown =>
  Object.hasOwn(item, key) ? item[key] : fallback;

function strList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? [...(value as string[])]
    : null;
}

function toCandidate(item: unknown): Candidate | null {
  if (!isObject(item)) return null;
  const { name, prompt } = item;
  if (typeof name !== "string" || !NAME.test(name)) return null;
  if (typeof prompt !== "string" || !strip(prompt)) return null;
  const tools = strList(field(item, "tools", []));
  const skills = strList(field(item, "skills", []));
  const runs = field(item, "runs", []);
  if (tools === null || tools.length === 0 || skills === null) return null;
  if (!Array.isArray(runs) || !runs.every(isInt)) return null;
  const steps = field(item, "max_steps", 30);
  if (!isInt(steps) || steps < 1 || steps > MAX_STEPS_CAP) return null;
  const model = item.model ?? null;
  const description = field(item, "description", name);
  const context = field(item, "context", "");
  if (model !== null && typeof model !== "string") return null;
  if (typeof description !== "string" || typeof context !== "string") return null;
  return {
    name,
    description,
    prompt,
    tools,
    skills,
    model: model || null,
    context,
    maxSteps: steps,
    runs: [...(runs as number[])],
  };
}

/** Кандидаты из ответа модели; всё кривое отбрасывается, исключений нет. */
export function parseCandidates(text: string): Candidate[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  const items = isObject(data) ? data.profiles : undefined;
  if (!Array.isArray(items)) return [];
  return items.map(toCandidate).filter((c): c is Candidate => c !== null);
}

const sortedPy = (values: Iterable<string>): string[] => [...new Set(values)].sort(comparePy);

/** Пороги и потолок прав; слова модели недостаточно. */
export function checkCandidate(
  candidate: Candidate,
  runsById: ReadonlyMap<number, RunRecord>,
  opts: { taken: ReadonlyMap<string, boolean>; allowWrite: boolean },
): DistillVerdict {
  const ids = [...new Set(candidate.runs.filter((i) => runsById.has(i)))].sort((a, b) => a - b);
  const runs = ids.map((i) => runsById.get(i) as RunRecord);
  const successes = runs.filter(runSuccess).length;
  const workdirs = sortedPy(runs.map((r) => r.workdir));
  const usedTools = new Set(runs.flatMap((r) => specList(r.spec, "tools")));
  const usedSkills = new Set(runs.flatMap((r) => specList(r.spec, "skills")));
  const mutating = new Set(runs.flatMap((r) => r.mutating));
  const writes = candidate.tools.some((t) => WRITE_TOOLS.includes(t) || mutating.has(t));

  const verdict = (reason = ""): DistillVerdict => ({
    candidate,
    ok: !reason,
    reason,
    runs: ids,
    successes,
    workdirs,
    writes,
  });

  if (runs.length < MIN_RUNS) return verdict(`only ${runs.length} runs (needs ${MIN_RUNS})`);
  if (successes / runs.length < MIN_SUCCESS) {
    return verdict(
      `${successes}/${runs.length} succeeded (needs ${Math.trunc(MIN_SUCCESS * 100)} %)`,
    );
  }
  const forbidden = sortedPy(candidate.tools.filter((t) => CHILD_FORBIDDEN.has(t)));
  if (forbidden.length) return verdict(`subagents cannot use ${forbidden.join(", ")}`);
  const unknown = sortedPy(candidate.tools.filter((t) => !usedTools.has(t)));
  if (unknown.length) return verdict(`tools never used by its runs: ${unknown.join(", ")}`);
  const unknownSkills = sortedPy(candidate.skills.filter((s) => !usedSkills.has(s)));
  if (unknownSkills.length) {
    return verdict(`skills never used by its runs: ${unknownSkills.join(", ")}`);
  }
  if (opts.taken.get(candidate.name) === false) {
    return verdict(`name ${pyRepr(candidate.name)} belongs to a hand-written profile`);
  }
  if (writes && !opts.allowWrite) return verdict("it writes, but [subagents] allow_write = false");
  return verdict();
}

/**
 * Один раз спросить `model` о профилях-кандидатах (пустой журнал — без запроса). Ровно один
 * `provider.stream`; `ProviderError` превращается в {@link DistillError}.
 */
export async function propose(
  provider: Provider,
  model: string,
  records: readonly RunRecord[],
  signal?: AbortSignal,
): Promise<Candidate[]> {
  if (records.length === 0) return [];
  const request: ModelRequest = {
    model,
    system: DISTILL_PROMPT,
    messages: [userMessage(renderJournal(records))],
    tools: [],
    maxTokens: MAX_OUTPUT_TOKENS,
    cache: true,
    signal: signal ?? new AbortController().signal,
  };
  const acc = new StreamAccumulator(provider.name);
  try {
    for await (const event of provider.stream(request)) acc.feed(event);
  } catch (err) {
    if (err instanceof ProviderError) throw new DistillError(err.message, { cause: err });
    throw err;
  }
  return parseCandidates(messageText(acc.message()));
}

/** Новейшие запуски автопрофиля в основном неудачны (`recentNewestFirst` — новые первыми). */
export function shouldDisable(recentNewestFirst: readonly RunRecord[]): boolean {
  const window = recentNewestFirst.slice(0, DISABLE_WINDOW);
  if (window.length < DISABLE_MIN_RUNS) return false;
  return window.filter(runSuccess).length / window.length < DISABLE_BELOW;
}
