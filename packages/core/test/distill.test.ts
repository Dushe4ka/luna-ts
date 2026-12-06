/** Distill: журнал → модель → кандидаты, проверенные кодом (порт `test_distill.py`). */
import { expect, test } from "bun:test";
import {
  type Candidate,
  candidateToSpec,
  checkCandidate,
  DISTILL_PROMPT,
  DistillError,
  FakeProvider,
  INPUT_CHARS,
  LunaError,
  MAX_OUTPUT_TOKENS,
  type ModelEvent,
  type ModelRequest,
  type Provider,
  ProviderError,
  parseCandidates,
  propose,
  type RunRecord,
  renderJournal,
  shouldDisable,
} from "@luna/core";

interface RecOpts {
  ok?: boolean;
  workdir?: string;
  tools?: readonly string[];
  mutating?: readonly string[];
  skills?: readonly string[];
  prompt?: string;
  task?: string;
}

function rec(i: number, o: RecOpts = {}): RunRecord {
  return {
    id: i,
    ts: i,
    workdir: o.workdir ?? "/w",
    parentSession: "p",
    childSession: `c${i}`,
    baseProfile: "general-purpose",
    dynamic: true,
    spec: {
      name: "general-purpose",
      prompt: o.prompt ?? "Write a SQL migration",
      tools: [...(o.tools ?? ["read_file", "write_file"])],
      skills: [...(o.skills ?? [])],
      model: "fast",
      context: "",
    },
    taskHead: o.task ?? "add column",
    ok: o.ok ?? true,
    cancelled: false,
    hitMaxSteps: false,
    steps: 3,
    cost: 0,
    mutating: [...(o.mutating ?? [])],
    profileName: null,
  };
}

const range = (a: number, b: number) => Array.from({ length: b - a }, (_, k) => a + k);

function cand(
  runs: readonly number[],
  o: { name?: string; tools?: readonly string[]; skills?: readonly string[] } = {},
): Candidate {
  return {
    name: o.name ?? "migration-writer",
    description: "Writes migrations",
    prompt: "You write SQL migrations.",
    tools: o.tools ?? ["read_file"],
    skills: o.skills ?? [],
    model: "fast",
    context: "",
    maxSteps: 30,
    runs,
  };
}

const byId = (records: readonly RunRecord[]) => new Map(records.map((r) => [r.id, r]));
const none = new Map<string, boolean>();

const ITEM = {
  name: "migration-writer",
  description: "Writes migrations",
  prompt: "You write SQL migrations.",
  tools: ["read_file"],
  skills: [],
  model: "fast",
  context: "",
  max_steps: 20,
  runs: [1, 2, 3],
};
const PAYLOAD = { profiles: [ITEM] };

test("parse plain, fenced and prose", () => {
  const plain = JSON.stringify(PAYLOAD);
  const fenced = `Here you go:\n\`\`\`json\n${plain}\n\`\`\`\nDone.`;
  for (const text of [plain, fenced]) {
    const out = parseCandidates(text);
    expect(out).toHaveLength(1);
    const c = out[0] as Candidate;
    expect(c.name).toBe("migration-writer");
    expect(c.tools).toEqual(["read_file"]);
    expect(c.runs).toEqual([1, 2, 3]);
    expect(c.maxSteps).toBe(20);
  }
});

test.each([
  "",
  "no json here",
  "[1, 2]",
  '{"profiles": "nope"}',
  "{broken",
  '{"profiles": [{"name": 5}]}',
])("parse garbage gives nothing: %p", (text) => {
  expect(parseCandidates(text)).toEqual([]);
});

test("parse skips bad items, keeps good", () => {
  const items = [
    { ...ITEM, name: "Bad Name!" },
    { ...ITEM, name: "x-ok", prompt: "" },
    { ...ITEM, name: "y-ok", tools: "read_file" },
    { ...ITEM, name: "z-ok", runs: ["1"] },
    { ...ITEM, name: "w-ok", max_steps: 10_000 },
    { ...ITEM, name: "ab\n" }, // fullmatch: перевод строки в конце не проходит
    { ...ITEM, name: "v-ok", tools: [] },
    { ...ITEM, name: "u-ok", description: null },
    { ...ITEM, name: "t-ok", model: 5 },
    { ...ITEM, name: "s-ok", runs: [true] },
    { ...ITEM, name: "r-ok", prompt: "   " },
    ITEM,
  ];
  expect(parseCandidates(JSON.stringify({ profiles: items })).map((c) => c.name)).toEqual([
    "migration-writer",
  ]);
});

test("parse fills defaults and turns an empty model into null", () => {
  const { description: _d, context: _c, max_steps: _m, skills: _s, ...bare } = ITEM;
  const out = parseCandidates(JSON.stringify({ profiles: [{ ...bare, model: "" }] }));
  expect(out).toEqual([
    {
      name: "migration-writer",
      description: "migration-writer",
      prompt: "You write SQL migrations.",
      tools: ["read_file"],
      skills: [],
      model: null,
      context: "",
      maxSteps: 30,
      runs: [1, 2, 3],
    },
  ]);
});

test("thresholds: five runs, seventy percent", () => {
  const runs = range(1, 6).map((i) => rec(i));
  const opts = { taken: none, allowWrite: false };
  expect(checkCandidate(cand(range(1, 6)), byId(runs), opts).ok).toBe(true);
  const four = checkCandidate(cand(range(1, 5)), byId(runs), opts);
  expect(four.ok).toBe(false);
  expect(four.reason).toBe("only 4 runs (needs 5)");
  const mixed = range(1, 11).map((i) => rec(i, { ok: i <= 7 }));
  expect(checkCandidate(cand(range(1, 11)), byId(mixed), opts).ok).toBe(true);
  const worse = range(1, 11).map((i) => rec(i, { ok: i <= 6 }));
  const v = checkCandidate(cand(range(1, 11)), byId(worse), opts);
  expect(v.ok).toBe(false);
  expect(v.reason).toBe("6/10 succeeded (needs 70 %)");
});

test("invented run ids do not count", () => {
  const runs = range(1, 5).map((i) => rec(i));
  const v = checkCandidate(cand([4, 1, 2, 3, 99, 100, 2]), byId(runs), {
    taken: none,
    allowWrite: false,
  });
  expect(v.ok).toBe(false);
  expect(v.runs).toEqual([1, 2, 3, 4]);
});

test("tools must come from the runs", () => {
  const runs = range(1, 6).map((i) => rec(i, { tools: ["read_file"] }));
  const v = checkCandidate(
    cand(range(1, 6), { tools: ["read_file", "mcp__x__y", "mcp__a__b"] }),
    byId(runs),
    { taken: none, allowWrite: true },
  );
  expect(v.ok).toBe(false);
  expect(v.reason).toBe("tools never used by its runs: mcp__a__b, mcp__x__y");
});

test("forbidden tool rejected", () => {
  const runs = range(1, 6).map((i) => rec(i, { tools: ["read_file", "task"] }));
  const v = checkCandidate(cand(range(1, 6), { tools: ["task"] }), byId(runs), {
    taken: none,
    allowWrite: true,
  });
  expect(v.ok).toBe(false);
  expect(v.reason).toBe("subagents cannot use task");
});

test("skills must come from the runs", () => {
  const runs = range(1, 6).map((i) => rec(i, { skills: ["sql"] }));
  const opts = { taken: none, allowWrite: false };
  const good = checkCandidate(cand(range(1, 6), { skills: ["sql"] }), byId(runs), opts);
  const bad = checkCandidate(cand(range(1, 6), { skills: ["pdf"] }), byId(runs), opts);
  expect(good.ok).toBe(true);
  expect(bad.ok).toBe(false);
  expect(bad.reason).toBe("skills never used by its runs: pdf");
});

test("manual name is protected, auto name may update", () => {
  const runs = range(1, 6).map((i) => rec(i));
  const manual = checkCandidate(cand(range(1, 6)), byId(runs), {
    taken: new Map([["migration-writer", false]]),
    allowWrite: false,
  });
  const auto = checkCandidate(cand(range(1, 6)), byId(runs), {
    taken: new Map([["migration-writer", true]]),
    allowWrite: false,
  });
  expect(manual.ok).toBe(false);
  expect(manual.reason).toBe("name 'migration-writer' belongs to a hand-written profile");
  expect(auto.ok).toBe(true);
});

test("write ceiling", () => {
  const runs = range(1, 6).map((i) =>
    rec(i, { tools: ["read_file", "write_file", "mcp__db__q"], mutating: ["mcp__db__q"] }),
  );
  for (const tools of [["write_file"], ["mcp__db__q"]]) {
    const denied = checkCandidate(cand(range(1, 6), { tools }), byId(runs), {
      taken: none,
      allowWrite: false,
    });
    const allowed = checkCandidate(cand(range(1, 6), { tools }), byId(runs), {
      taken: none,
      allowWrite: true,
    });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe("it writes, but [subagents] allow_write = false");
    expect(allowed.ok).toBe(true);
    expect(allowed.writes).toBe(true);
  }
});

test("workdirs reported", () => {
  const runs = range(1, 6).map((i) => rec(i, { workdir: i % 2 ? "/a" : "/b" }));
  const v = checkCandidate(cand(range(1, 6)), byId(runs), { taken: none, allowWrite: false });
  expect(v.workdirs).toEqual(["/a", "/b"]);
  expect(v.successes).toBe(5);
  expect(v.reason).toBe("");
});

test("candidateToSpec is auto", () => {
  const spec = candidateToSpec(cand([1]), { unsafe: false, version: 3 });
  expect(spec.auto).toBe(true);
  expect(spec.version).toBe(3);
  expect(spec.isolation).toBe("auto");
  expect(spec.tools).toEqual(["read_file"]);
  expect(spec.model).toBe("fast");
  expect(spec.maxCost).toBeNull();
  expect(spec.disabled).toBe(false);
});

test("render journal has no answers and is capped", () => {
  const text = renderJournal(range(1, 300).map((i) => rec(i, { prompt: "P".repeat(5000) })));
  expect(text.length).toBeLessThanOrEqual(INPUT_CHARS);
  const lines = text.split("\n");
  const first = JSON.parse(lines[0] as string) as Record<string, unknown>;
  expect(Object.keys(first)).toEqual([
    "id",
    "workdir",
    "base",
    "dynamic",
    "success",
    "task",
    "prompt",
    "tools",
    "skills",
    "model",
    "context",
  ]);
  // новейшие записи переживают обрезку
  expect((JSON.parse(lines.at(-1) as string) as { id: number }).id).toBe(299);
  expect(text).not.toContain('"id": 1,');
  expect(text).not.toContain("answer");
  // поле обрезано до FIELD_CHARS с многоточием
  expect(first.prompt).toBe(`${"P".repeat(1500)}…`);
});

test("render journal writes json like Python json.dumps(ensure_ascii=False)", () => {
  const text = renderJournal([rec(7, { prompt: 'Пиши "миграции"\n', task: "задача" })]);
  expect(text).toBe(
    '{"id": 7, "workdir": "/w", "base": "general-purpose", "dynamic": true, "success": true, ' +
      '"task": "задача", "prompt": "Пиши \\"миграции\\"\\n", "tools": ["read_file", "write_file"], ' +
      '"skills": [], "model": "fast", "context": ""}',
  );
});

test("render journal counts code points like Python", () => {
  // одна строка ровно на пределе: 😀 — одна кодовая точка, но две единицы UTF-16
  const text = renderJournal([rec(1, { prompt: "😀".repeat(1500) })]);
  expect(Array.from(text)).toHaveLength(text.length - 1500);
  expect(renderJournal([])).toBe("");
});

test("propose sends exactly one request", async () => {
  const provider = new FakeProvider([FakeProvider.text(JSON.stringify(PAYLOAD))]);
  const out = await propose(provider, "fast-model", [rec(1), rec(2)]);
  expect(out.map((c) => c.name)).toEqual(["migration-writer"]);
  expect(provider.requests).toHaveLength(1);
  const request = provider.requests[0] as ModelRequest;
  expect(request.model).toBe("fast-model");
  expect(request.maxTokens).toBe(MAX_OUTPUT_TOKENS);
  expect(request.maxTokens).toBe(4000);
  expect(request.system).toBe(DISTILL_PROMPT);
  expect(request.tools).toEqual([]);
});

test("propose: empty journal sends nothing", async () => {
  const provider = new FakeProvider([]);
  expect(await propose(provider, "m", [])).toEqual([]);
  expect(provider.requests).toHaveLength(0);
});

test("propose: provider error becomes DistillError", async () => {
  const broken: Provider = {
    name: "broken",
    // biome-ignore lint/correctness/useYield: поток падает до первого события
    async *stream(_request: ModelRequest): AsyncGenerator<ModelEvent> {
      throw new ProviderError("429 slow down", "rate_limit", 429);
    },
  };
  const err = await propose(broken, "m", [rec(1)]).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DistillError);
  expect(err).toBeInstanceOf(LunaError);
  expect((err as Error).message).toContain("429");
});

test("propose passes the abort signal", async () => {
  const provider = new FakeProvider([FakeProvider.text('{"profiles": []}')]);
  const controller = new AbortController();
  expect(await propose(provider, "m", [rec(1)], controller.signal)).toEqual([]);
  expect(provider.requests[0]?.signal).toBe(controller.signal);
});

test("DISTILL_PROMPT is the Python text", () => {
  expect(DISTILL_PROMPT.startsWith("You review a journal of subagent assemblies.")).toBe(true);
  expect(DISTILL_PROMPT.endsWith('Reply {"profiles": []} when nothing repeats.\n')).toBe(true);
});

test("shouldDisable", () => {
  expect(shouldDisable(range(0, 4).map((i) => rec(i, { ok: false })))).toBe(false); // < 5
  expect(shouldDisable(range(0, 5).map((i) => rec(i, { ok: i < 2 })))).toBe(true); // 2/5
  expect(shouldDisable(range(0, 10).map((i) => rec(i, { ok: i < 5 })))).toBe(false); // 50 %
  expect(shouldDisable(range(0, 10).map((i) => rec(i, { ok: i < 4 })))).toBe(true); // 4/10
  // считаются только 10 новейших
  const newestGood = [
    ...range(0, 10).map((i) => rec(i)),
    ...range(10, 30).map((i) => rec(i, { ok: false })),
  ];
  expect(shouldDisable(newestGood)).toBe(false);
});
