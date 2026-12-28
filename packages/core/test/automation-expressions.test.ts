import { expect, test } from "bun:test";
import type { AutomationInputs, AutomationItem, AutomationValue } from "@luna/protocol";
import {
  bind,
  type Expr,
  evaluate,
  remapExpression,
  resolveInputs,
  type Scope,
} from "../src/automation/expressions.ts";

test("a reusable block maps aliases and direct ids by port, leaving quoted strings unchanged", () => {
  const binding = remapExpression(
    {
      kind: "expression",
      text: 'Текст {{upper(report.city)}} {{["call"]["price"] + 1}} {{"report.city"}} {{other.name}}',
      refs: [
        { name: "report", nodeId: "call" },
        { name: "other", nodeId: "notReplaced" },
      ],
    },
    (id, port) =>
      id !== "call"
        ? undefined
        : {
            nodeId: port === "price" ? "cost" : "address",
            port: port === "price" ? "value" : "name",
          },
  );
  expect(binding.text).toBe(
    'Текст {{upper(["address"]["name"])}} {{["cost"]["value"] + 1}} {{"report.city"}} {{other.name}}',
  );
  expect(binding.refs).toEqual([{ name: "other", nodeId: "notReplaced" }]);
});

const source = { nodeId: "step-7", label: "analysis" };
const scope: Scope = { nodes: [source] };

function item(fields: Record<string, AutomationValue>): AutomationItem {
  return { id: "contract", fields: { "step-7": fields } };
}

function expression(text: string, context = scope): Expr {
  const result = bind(text, context);
  if ("code" in result) throw new Error(result.code);
  return result;
}

test("renaming preserves step identity, a missing field differs from zero and duplicate labels are ambiguous", () => {
  const node = { ...source };
  const calculation = expression('{{analysis.amount > 1000000 && analysis.status == "new"}}', {
    nodes: [node],
  });
  node.label = "Проверка";
  const overMillion = evaluate(calculation, item({ amount: 1000001, status: "new" }));
  const missing = bind("{{analysis.amount}}", {
    nodes: [{ ...source, outputs: { status: { type: "string" } } }],
  });
  const ambiguous = bind("{{analysis.amount}}", {
    nodes: [source, { ...source, nodeId: "other" }],
  });
  if (!("code" in missing && "code" in ambiguous)) throw new Error("Expected diagnostics");
  expect([overMillion, missing.code, ambiguous.code]).toEqual([true, "missing", "ambiguous"]);
  expect(evaluate(calculation, item({ amount: 1000000, status: "new" }))).toBe(false);
  expect(evaluate(calculation, item({ amount: 0 }))).toBe(false);
  expect(() => evaluate(calculation, item({ status: "new" }))).toThrow(
    expect.objectContaining({ code: "missing" }),
  );
});

test("a whole expression keeps its type and interpolation never reparses external values", () => {
  const data = item({
    rows: [{ "Сумма договора": 0 }],
    text: "{{analysis.secret}}",
    secret: "private",
  });
  expect(evaluate(expression('{{analysis.rows[0]["Сумма договора"]}}'), data)).toBe(0);
  expect(evaluate(expression("{{analysis.rows}}"), data)).toEqual([{ "Сумма договора": 0 }]);
  expect(evaluate(expression(" {{false}} "), data)).toBe(" false ");
  expect(evaluate(expression('Договор {{analysis.text}} / {{"{{quoted}}"}} / {{0}}'), data)).toBe(
    "Договор {{analysis.secret}} / {{quoted}} / 0",
  );
  expect(evaluate(expression("\\{{literal}} {{true}}"), data)).toBe("{{literal}} true");
  expect(evaluate(expression("{{null}}"), data)).toBeNull();
});

test("ID selection survives duplicate names, declared outputs reject typos at bind time", () => {
  const nodes = [source, { ...source, nodeId: "step-8" }];
  expect(evaluate(expression('{{["step-7"].amount}}', { nodes }), item({ amount: 2 }))).toBe(2);
  expect(
    bind("{{analysis.typo}}", { nodes: [{ ...source, outputs: { amount: { type: "number" } } }] }),
  ).toMatchObject({ code: "missing" });
});

test.each([
  { code: "2 + 3 * 4 - 10 / 2", expected: 9 },
  { code: "8 / 4 / 2", expected: 1 },
  { code: "-(2 + 5) % 4", expected: -3 },
  { code: "!(4 <= 3) && 4 >= 3 && 1 != 0", expected: true },
  { code: "true || analysis.absent > 0", expected: true },
  { code: "false && 1 / 0 > 4", expected: false },
  { code: "analysis.zero ?? 8", expected: 0 },
  { code: "analysis.absent ?? 8", expected: 8 },
  { code: 'lower(trim(" ПриВет "))', expected: "привет" },
  { code: 'contains(analysis.tags, "новый") && length(analysis.tags) == 2', expected: true },
  {
    code: 'timestamp("2026-01-01T02:00:00+02:00") == timestamp("2026-01-01T00:00:00Z")',
    expected: true,
  },
])("bounded operators and functions: $code", ({ code, expected }) => {
  expect(evaluate(expression(`{{${code}}}`), item({ zero: 0, tags: ["старый", "новый"] }))).toBe(
    expected,
  );
});

test("forbids arbitrary code, dynamic property selection, prototype access and broken delimiters", () => {
  for (const text of [
    "{{process.env.HOME}}",
    '{{fetch("url")}}',
    "{{analysis.amount()}}",
    "{{1; 2}}",
    "{{analysis.constructor}}",
    '{{analysis["__proto__"]}}',
    "{{analysis.prototype}}",
    "{{analysis[analysis.key]}}",
    "{{}}",
    "{{1 2}}",
    "{{1 +}}",
    '{{"unclosed}}',
    "{{true",
    "{{length()}}",
    "{{1e999}}",
    "{{({})}}",
  ])
    expect(bind(text, scope)).toHaveProperty("code");
});

test("limits apply to nesting, flat operator chains, path depth and total work across placeholders", () => {
  for (const text of [
    `{{${"(".repeat(1000)}1${")".repeat(1000)}}}`,
    `{{${"!".repeat(1000)}false}}`,
    `{{1${"+1".repeat(1000)}}}`,
    `{{analysis${".x".repeat(1000)}}}`,
    "{{1}}".repeat(3000),
  ])
    expect(bind(text, scope)).toMatchObject({ code: "limit" });
});

test("invalid types and non-finite arithmetic fail without leaking input or using an implicit conversion", () => {
  const data = item({ text: "private", flag: false });
  for (const code of [
    "analysis.text + 1",
    "analysis.text > 0",
    "analysis.text && true",
    "1 / 0",
    "1 % 0",
    "1e308 * 2",
    'timestamp("2026-01-01T00:00:00")',
    'timestamp("2026-02-30T00:00:00Z")',
  ])
    expect(() => evaluate(expression(`{{${code}}}`), data)).toThrow("type");
});

test("only intact references can cross an input, their internals cannot enter text", () => {
  const doc = { kind: "file", ref: "f_1", version: "v1" };
  const data = item({ doc, target: { kind: "recipient", ref: "r_1" } });
  expect(evaluate(expression("{{analysis.doc}}"), data)).toEqual(doc);
  for (const text of ["{{analysis.doc.ref}}", "Файл {{analysis.doc}}", "{{analysis.target.ref}}"])
    expect(() => evaluate(expression(text), data)).toThrow("type");
  expect(() =>
    evaluate(expression("{{analysis.doc}}"), item({ doc: { ...doc, path: "private" } })),
  ).toThrow("type");
});

test("resolveInputs preserves explicit choices, typed expressions, literal text and null defaults", () => {
  const data = item({ amount: 0, explicit: null, words: ["да", "нет"] });
  const inputs = resolveInputs(
    {
      amount: { kind: "literal", value: 9 },
      heading: { kind: "literal", value: "{{analysis.amount}}" },
      zero: { kind: "field", nodeId: source.nodeId, field: "amount", default: 42 },
      empty: { kind: "field", nodeId: source.nodeId, field: "explicit", default: 42 },
      absent: { kind: "field", nodeId: "sibling", field: "id", default: null },
      accepted: { kind: "expression", text: "{{analysis.amount == 0}}" },
      first: { kind: "expression", text: "Первое {{analysis.words[0]}}" },
    },
    data,
    scope,
  );
  expect(inputs).toEqual({
    amount: 9,
    heading: "{{analysis.amount}}",
    zero: 0,
    empty: null,
    absent: null,
    accepted: true,
    first: "Первое да",
  });
  expect(data.fields["step-7"]).toEqual({ amount: 0, explicit: null, words: ["да", "нет"] });
});

test("auto selects exactly one field by name and port type, including multiplicity", () => {
  const data = { id: "i", fields: { a: { sum: 0, docs: [1] }, b: { sum: "0", docs: 2 } } };
  const nodes = [{ nodeId: "a" }, { nodeId: "b" }];
  const inputs = { sum: { kind: "auto" }, docs: { kind: "auto" } } as const;
  expect(
    resolveInputs(inputs, data, {
      nodes,
      inputs: { sum: { type: "number" }, docs: { type: "number", multiple: true } },
    }),
  ).toEqual({ sum: 0, docs: [1] });
  expect(() => resolveInputs(inputs, data, { nodes })).toThrow("ambiguous");
  expect(() =>
    resolveInputs(inputs, data, { nodes, inputs: { sum: { type: "boolean" } } }),
  ).toThrow("missing");
  expect(
    resolveInputs({ sum: { kind: "field", nodeId: "b", field: "sum" } }, data, { nodes }),
  ).toEqual({ sum: "0" });
});

test("declared auto candidates cannot change silently when a field is absent at run time", () => {
  const outputs = { amount: { type: "number" } } as const;
  const nodes = [
    { ...source, outputs },
    { nodeId: "other", outputs },
  ];
  expect(() =>
    resolveInputs({ amount: { kind: "auto" } }, item({ amount: 1 }), { nodes, inputs: outputs }),
  ).toThrow("ambiguous");
  expect(() =>
    resolveInputs({ amount: { kind: "auto" } }, item({ amount: "1" }), {
      nodes: [{ ...source, outputs }],
      inputs: outputs,
    }),
  ).toThrow("type");
});

test("a sibling never becomes accessible through stale item data, even with a default", () => {
  const data = { id: "i", fields: { sibling: { secret: "private" } } };
  const field = { kind: "field", nodeId: "sibling", field: "secret" } as const;
  expect(resolveInputs({ x: { ...field, default: "safe" } }, data, scope)).toEqual({ x: "safe" });
  expect(() => resolveInputs({ x: field }, data, scope)).toThrow("missing");
  expect(() =>
    resolveInputs({ x: { kind: "expression", text: "{{sibling.secret}}" } }, data, scope),
  ).toThrow("missing");
});

test("validates runtime inputs against wire port types and only allows explicit nullable values", () => {
  const file = { kind: "file", ref: "f_1", version: 2 };
  const data = item({ doc: file, table: [{ v: 5 }], date: "2026-12-01T08:00:00Z" });
  expect(
    resolveInputs(
      {
        doc: { kind: "auto" },
        table: { kind: "auto" },
        date: { kind: "auto" },
        nothing: { kind: "literal", value: null },
      },
      data,
      {
        ...scope,
        inputs: {
          doc: { type: "file" },
          table: { type: "table" },
          date: { type: "date" },
          nothing: { type: "string", nullable: true },
        },
      },
    ),
  ).toEqual({ doc: file, table: [{ v: 5 }], date: "2026-12-01T08:00:00Z", nothing: null });
  expect(() =>
    resolveInputs({}, data, { ...scope, inputs: { needed: { type: "string", required: true } } }),
  ).toThrow("missing");
  for (const value of [false, null, "1", [1], { kind: "file", ref: "broken" }]) {
    expect(() =>
      resolveInputs({ x: { kind: "literal", value } }, data, {
        ...scope,
        inputs: { x: { type: "number" } },
      }),
    ).toThrow("type");
  }
  expect(() =>
    resolveInputs({ x: { kind: "literal", value: { ...file, path: "private" } } }, data),
  ).toThrow("type");
  expect(() =>
    resolveInputs({ x: { kind: "field", nodeId: source.nodeId, field: "__proto__" } }, data),
  ).toThrow("syntax");
});

test("a plain run can use flat item fields for auto and node IDs for explicit bindings", () => {
  const data = { id: "i", fields: { enabled: false, scan: { pages: 3 } } };
  expect(
    resolveInputs(
      { enabled: { kind: "auto" }, count: { kind: "expression", text: "{{scan.pages}}" } },
      data,
    ),
  ).toEqual({ enabled: false, count: 3 });
});

test("run can reuse compiled expressions after a rename without rebinding against a different node", () => {
  const inputs = { score: { kind: "expression", text: "{{analysis.amount}}" } } as const;
  const bindings = new Map([["score", expression(inputs.score.text)]]);
  const data = { id: "i", fields: { "step-7": { amount: 1 }, other: { amount: 2 } } };
  const renamed = {
    nodes: [
      { ...source, label: "new" },
      { nodeId: "other", label: "analysis" },
    ],
  };
  expect(resolveInputs(inputs, data, renamed, bindings)).toEqual({ score: 1 });
  expect(() => resolveInputs(inputs, data, { nodes: [] }, bindings)).toThrow("missing");
});

test("chained defaults skip missing fields and preserve present false or empty values", () => {
  const expr = expression('{{analysis.a ?? analysis.b ?? "fallback"}}');
  expect(evaluate(expr, item({}))).toBe("fallback");
  expect(evaluate(expr, item({ a: false }))).toBe(false);
  expect(evaluate(expr, item({ b: "" }))).toBe("");
  expect(() => evaluate(expression("{{(1 / 0) ?? 2}}"), item({}))).toThrow("type");
});

test("declared data ports cannot be bypassed with flow ports, unknown inputs or mismatched output data", () => {
  const context: Scope = {
    nodes: [{ ...source, outputs: { out: { type: "flow" }, total: { type: "number" } } }],
  };
  const data = item({ total: "text", out: true });
  expect(bind("{{analysis.out}}", context)).toMatchObject({ code: "type" });
  expect(() =>
    resolveInputs({ x: { kind: "field", nodeId: source.nodeId, field: "out" } }, data, context),
  ).toThrow("type");
  expect(() => resolveInputs({ total: { kind: "auto" } }, data, context)).toThrow("type");
  expect(() =>
    resolveInputs({ x: { kind: "field", nodeId: source.nodeId, field: "total" } }, data, context),
  ).toThrow("type");
  expect(() =>
    resolveInputs({ x: { kind: "expression", text: "{{analysis.total}}" } }, data, context),
  ).toThrow("type");
  expect(() =>
    resolveInputs({ x: { kind: "literal", value: true } }, data, { ...context, inputs: {} }),
  ).toThrow("type");
});

test("whole nested values also reject malformed file references and non-finite values", () => {
  const expr = expression("{{analysis.rows}}");
  expect(() =>
    evaluate(expr, item({ rows: [{ kind: "file", ref: "f1", version: 1, path: "private" }] })),
  ).toThrow("type");
  expect(() => evaluate(expr, item({ rows: [Infinity] }))).toThrow("type");
});

test("binding and evaluation enforce independent size and work limits", () => {
  expect(bind("x".repeat(70000), scope)).toMatchObject({ code: "limit" });
  expect(() =>
    evaluate(expression("{{analysis.text}}{{analysis.text}}"), item({ text: "x".repeat(40000) })),
  ).toThrow("limit");
  const part: Expr = { kind: "literal", value: 1 };
  expect(() => evaluate({ kind: "template", parts: Array(3000).fill(part) }, item({}))).toThrow(
    "limit",
  );
  expect(() =>
    evaluate(expression("{{contains(analysis.tags, 1)}}"), item({ tags: Array(3000).fill(1) })),
  ).toThrow("limit");
});

test("list searches share the expression budget and skipped searches do no work", () => {
  const tags = item({ tags: Array(600).fill("a") });
  const lookup = 'contains(analysis.tags, "missing")';
  expect(evaluate(expression(`{{false && ${lookup} || ${lookup}}}`), tags)).toBe(false);
  expect(() => evaluate(expression(`{{${lookup} || ${lookup}}}`), tags)).toThrow("limit");
});

test("field and list lookups ignore inherited values and never invoke accessors", () => {
  const row = Object.create({ amount: 7 });
  const rows = [row];
  expect(evaluate(expression("{{analysis.rows[0].amount ?? 0}}"), item({ rows }))).toBe(0);
  let reads = 0;
  Object.defineProperty(rows, "0", { get: () => ++reads });
  expect(() => evaluate(expression("{{analysis.rows[0]}}"), item({ rows }))).toThrow("type");
  expect(reads).toBe(0);
});

test("serialized references take priority over recycled names even without a compiled plan", () => {
  const renamed = {
    nodes: [
      { ...source, label: "renamed" },
      { nodeId: "other", label: "analysis" },
    ],
  };
  const data = { id: "i", fields: { "step-7": { amount: 1 }, other: { amount: 2 } } };
  const inputs = JSON.parse(
    JSON.stringify({
      score: {
        kind: "expression",
        text: "{{analysis.amount}}",
        refs: [{ name: "analysis", nodeId: "step-7" }],
      },
      title: {
        kind: "expression",
        text: '{{analysis.amount}} / {{["other"].amount}}',
        refs: [{ name: "analysis", nodeId: "step-7" }],
      },
    }),
  );
  expect(resolveInputs(inputs, data, renamed)).toEqual({ score: 1, title: "1 / 2" });
  expect(resolveInputs(inputs, data)).toEqual({ score: 1, title: "1 / 2" });
  expect(() =>
    resolveInputs(inputs, data, { nodes: [{ nodeId: "other", label: "analysis" }] }),
  ).toThrow("missing");
});

test("zoned dates compare by instant including equality, plain strings keep text ordering", () => {
  const typed: Scope = {
    nodes: [
      {
        ...source,
        outputs: { start: { type: "date" }, end: { type: "date" }, same: { type: "date" } },
      },
    ],
  };
  const data = item({
    start: "2026-12-01T02:00:00+03:00",
    end: "2026-12-01T00:00:00Z",
    same: "2026-11-30T23:00:00Z",
  });
  for (const code of [
    "start < analysis.end",
    "end > analysis.start",
    "same == analysis.start",
    "start <= analysis.same",
    "same >= analysis.start",
    "end != analysis.start",
  ]) {
    expect(evaluate(expression(`{{analysis.${code}}}`, typed), data)).toBe(true);
  }
  expect(evaluate(expression('{{analysis.start < "2026-12-01T00:00:00Z"}}', typed), data)).toBe(
    true,
  );
  expect(evaluate(expression("{{analysis.start < analysis.end}}"), data)).toBe(true);
  expect(evaluate(expression('{{"10" < "2"}}'), data)).toBe(true);
  expect(() => evaluate(expression('{{analysis.start < "yesterday"}}', typed), data)).toThrow(
    "type",
  );
});

test("a persisted alias cannot override a reserved name or explicit ID", () => {
  expect(
    bind("{{constructor.amount}}", scope, [{ name: "constructor", nodeId: source.nodeId }]),
  ).toMatchObject({ code: "syntax" });
  const nodes = [{ nodeId: "a" }, { nodeId: "b" }];
  const inputs: AutomationInputs = {
    x: { kind: "expression", text: '{{["a"].n + a.n}}', refs: [{ name: "a", nodeId: "b" }] },
  };
  expect(
    resolveInputs(inputs, { id: "i", fields: { a: { n: 1 }, b: { n: 2 } } }, { nodes }),
  ).toEqual({ x: 3 });
});
