import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationEffects,
  AutomationRunner,
  AutomationRuns,
  PathLocks,
  resolveInputs,
  Workspace,
} from "@luna/core";
import { AutomationItem, type AutomationValue } from "@luna/protocol";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { AutomationDelivery } from "../src/server/automation/effects.ts";
import {
  type AssistanceRequest,
  classifyFailure,
  decideFailure,
  type Failure,
  planRetry,
  requestAssistance,
} from "../src/server/automation/failures.ts";
import { observedVersion } from "../src/server/automation/file-version.ts";
import {
  isOwnChange,
  type RunContext,
  runLocal,
  type Step,
} from "../src/server/automation/local.ts";
import { version } from "../src/server/events/files-workspace.ts";

let dir: string;
let ctx: RunContext;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-docs-"));
  ctx = {
    workspace: new Workspace(dir),
    locks: new PathLocks(),
    signal: new AbortController().signal,
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const item: AutomationItem = { id: "one", fields: {} };
function step(
  type: string,
  inputs: AutomationItem["fields"] = {},
  config: AutomationItem["fields"] = {},
  input = item,
): Step {
  return { node: { nodeId: "local", type, config }, inputs, input };
}
function file(path: string, data: string | Uint8Array): AutomationItem & { version: string } {
  const abs = join(dir, path);
  writeFileSync(abs, data);
  return { id: path, version: version(path, statSync(abs)), type: "file", fields: { path } };
}

test("метки наблюдателя и прежние версии указывают на один снимок, устаревшие отклоняются", async () => {
  const old = file("отчёт.txt", "1");
  const observed = { ...old, version: observedVersion(old.version) };
  for (const input of [old, observed])
    expect((await runLocal(step("read", {}, {}, input), ctx)).status).toBe("succeeded");
  const edit = step("write", { path: old.id, expectedVersion: observed.version, text: "12" });
  const result = await runLocal(edit, ctx);
  if (result.status !== "succeeded") throw Error("Нет записи");
  const stamp = observedVersion(version(old.id, statSync(join(dir, old.id))));
  expect(isOwnChange(result.changes, { ...observed, version: stamp })).toBeTrue();
  for (const input of [old, observed])
    expect(await runLocal(step("read", {}, {}, input), ctx)).toMatchObject({
      failure: { code: "version_conflict" },
    });
  expect(await runLocal(edit, ctx)).toMatchObject({ failure: { code: "version_conflict" } });
});

test("97 из 100, проба трёх исправленных входов не повторяет отправку", async () => {
  const db = new Database(":memory:");
  try {
    const runs = new AutomationRuns(db);
    const runner = new AutomationRunner(runs, { now: () => 1, authorize: () => true });
    const run = {
      runId: "docs",
      sessionId: "s",
      automationId: "flow",
      version: 1,
      grantId: "g",
      grantRevision: 1,
      trigger: { nodeId: "start", type: "manual" as const },
    };
    const cards = Array.from({ length: 100 }, (_, i) =>
      file(`doc${i}.txt`, i % 34 === 0 ? "\0" : "Сумма: 1 000 001,00 ₽"),
    );
    runner.start(
      run,
      cards.map((input) => ({ nodeId: "local", stepId: input.id, input })),
    );
    const failed: Failure[] = [];
    for (let lease = runner.claim(1, "worker"); lease; lease = runner.claim(1, "worker")) {
      const outcome = await runLocal(
        step("read", {}, { extract: "amount" }, lease.step.input),
        ctx,
      );
      if (outcome.status === "succeeded") expect(outcome.result.kopecks).toBe(100000100);
      else {
        expect(outcome).toMatchObject({ status: "failed", failure: { code: "corrupt" } });
        failed.push(outcome.failure);
      }
      runner.commitStep(lease, { status: outcome.status === "succeeded" ? "succeeded" : "failed" });
    }
    const state = runs.run(run.runId)?.status;
    expect(runs.run(run.runId)?.succeeded).toBe(97);
    let priorSends = 0;
    const delivery = new AutomationDelivery(new AutomationEffects(db), {
      current: () => true,
      send: async () => {
        priorSends++;
        return "confirmed";
      },
    });
    const action = {
      ...run,
      stepId: "summary",
      itemId: "group",
      continuation: "1",
      recipient: "chat",
      payload: "97/100",
    };
    const receipt = await delivery.submit(action);
    const replacements = new Map(failed.map((f) => [f.itemId, file(f.itemId, "Сумма: 0 руб.")]));
    const retry = planRetry({
      runId: run.runId,
      failed,
      selected: cards.map((x) => x.id),
      replacements,
      summary: receipt.state,
    });
    expect(retry.parentRunId).toBe("docs");
    const retried = [];
    for (const { failure, replacement } of retry.items) {
      const old = cards.find((x) => x.id === failure.itemId);
      expect(await runLocal(step("read", {}, {}, old), ctx)).toMatchObject({
        failure: { code: "version_conflict" },
      });
      const result = await runLocal(step("read", {}, { extract: "amount" }, replacement), ctx);
      expect(result).toMatchObject({ status: "succeeded", result: { kopecks: 0 } });
      retried.push(result);
    }
    if (retry.sendSummary) await delivery.submit({ ...action, runId: "retry" });
    expect([state, failed.length, retried.length, priorSends]).toEqual(["partial", 3, 3, 1]);
  } finally {
    db.close();
  }
});

test("семь стратегий, глубина обработки, запрет политики, отзыв, неопределённый исход и явная квота ИИ", async () => {
  const failure = classifyFailure(new Error("private input"), {
    nodeId: "n",
    input: item,
    safe: true,
    attempt: 1,
  });
  expect(JSON.stringify(failure)).not.toContain("private input");
  expect(failure).toMatchObject({ nodeId: "n", itemId: "one", attempt: 1 });
  const bad = { ...failure, code: "corrupt" as const };
  expect(decideFailure(bad, {}).kind).toBe("failed");
  expect(decideFailure(bad, { strict: true }).kind).toBe("stop");
  expect(decideFailure(bad, { hasBranch: true }).kind).toBe("branch");
  for (const strategy of ["stop", "skip", "branch", "ask"] as const) {
    expect(decideFailure(bad, { strategy, hasBranch: true }).kind).toBe(strategy);
  }
  expect(decideFailure(bad, { strategy: "branch", hasBranch: true, depth: 10 }).kind).toBe(
    "failed",
  );
  expect(decideFailure({ ...bad, code: "denied" }, { strategy: "retry" }).kind).toBe("failed");
  for (const code of [
    "revoked",
    "login",
    "profile",
    "version_conflict",
    "amount_ambiguous",
  ] as const)
    expect(decideFailure({ ...bad, code }, {}).kind).toBe("ask");
  expect(decideFailure({ ...bad, code: "unknown_effect" }, { strategy: "retry" }).kind).toBe(
    "reconcile",
  );
  expect(decideFailure({ ...bad, code: "cancelled" }, { strategy: "skip" }).kind).toBe("cancelled");
  const noQuota = decideFailure(bad, { strategy: "ai", aiRemaining: 0 });
  expect(noQuota.kind).toBe("ask");
  const ai = decideFailure(bad, { strategy: "ai", aiRemaining: 128 });
  expect(ai.kind).toBe("ai");
  const infer = async (job: AssistanceRequest) => {
    expect(job).toMatchObject({
      kind: "diagnose",
      diagnosis: { enabled: true, maxTokens: 128 },
      items: [{ id: "one", value: { code: "corrupt", attempt: 1 } }],
    });
    expect(JSON.stringify(job)).not.toContain("private input");
    return {
      status: "proposal" as const,
      rows: [{ id: "one", reason: "corrupt", value: { proposal: "заменить вход" } }],
      publish: true,
    };
  };
  expect(await requestAssistance(noQuota, infer)).toBeUndefined();
  expect(await requestAssistance(ai, infer)).toEqual({
    explanation: "corrupt",
    draft: "заменить вход",
  });
  await expect(
    requestAssistance(ai, async () => ({
      status: "proposal",
      rows: [{ id: "other", reason: "wrong", value: { proposal: "wrong" } }],
    })),
  ).rejects.toMatchObject({ code: "invalid_input" });
});

test("единый предел физических попыток, задержка с разбросом и сроком, offline и небезопасный повтор", () => {
  const failure = classifyFailure(
    { code: "ETIMEDOUT" },
    { nodeId: "n", input: item, safe: true, attempt: 1 },
  );
  expect(failure.code).toBe("transient");
  const policy = { jitter: () => 0.5 };
  const first = decideFailure(failure, policy);
  const second = decideFailure({ ...failure, attempt: 2 }, { ...policy, strategy: "retry" });
  expect(
    first.kind === "retry" && second.kind === "retry" && first.delayMs < second.delayMs,
  ).toBeTrue();
  expect(decideFailure({ ...failure, retryAfterMs: 7000 }, policy)).toMatchObject({
    kind: "retry",
    delayMs: 7000,
  });
  expect(
    decideFailure({ ...failure, retryAfterMs: 7000 }, { ...policy, remainingMs: 6999 }).kind,
  ).toBe("failed");
  expect(decideFailure({ ...failure, attempt: 3 }, policy).kind).toBe("failed");
  expect(decideFailure({ ...failure, safe: false }, { strategy: "retry" }).kind).toBe("failed");
  expect(decideFailure({ ...failure, code: "offline" }, policy).kind).toBe("wait");
});

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/materials", name));
function office(format: "docx" | "xlsx", body: string) {
  const files = unzipSync(fixture(`known.${format}`));
  const key = format === "docx" ? "word/document.xml" : "xl/worksheets/sheet1.xml";
  files[key] = strToU8(
    strFromU8(files[key] ?? new Uint8Array())
      .replace(/LUNA_D2_OFFLINE/g, format === "docx" ? body : "Сумма")
      .replace("</sheetData>", `${body}</sheetData>`),
  );
  return zipSync(files);
}

// abcde кодируют «Сумма» через таблицу имён глифов, без системных шрифтов.
function contractPdf() {
  const stream = "BT /F1 12 Tf 10 72 Td (abcde: 1000000.01 RUB) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [97 /uni0421 /uni0443 /uni043C /uni043C /uni0430] >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  return `${pdf + xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test("приложение 8 — пять форматов, целые копейки, строгая граница миллиона", async () => {
  const examples = [
    ["one.txt", "Сумма: 1\u00a0000\u202f000,00 руб.", 100000000, false],
    ["two.csv", 'Имя;Сумма\r\n"ООО; А";"1 000 000,01"\r\n', 100000001, true],
    ["three.docx", office("docx", "Сумма: 999 999 рублей 99 копеек"), 99999999, false],
    [
      "four.xlsx",
      office("xlsx", '<row r="2"><c r="A2"><v>1000000.01</v></c></row>'),
      100000001,
      true,
    ],
    ["five.pdf", contractPdf(), 100000001, true],
  ] as const;
  for (const [path, bytes, kopecks, overMillion] of examples) {
    const source = file(path, bytes);
    const outcome = await runLocal(step("read", {}, { extract: "amount" }, source), ctx);
    expect(outcome).toMatchObject({
      status: "succeeded",
      result: { kopecks, overMillion, file: { kind: "file", version: source.version } },
    });
    if (outcome.status === "succeeded") {
      expect(AutomationItem.parse(outcome.item).fields.local).toEqual(outcome.result);
      expect(source.fields.local).toBeUndefined();
      expect(outcome.result.file).not.toHaveProperty("path");
    }
  }
});

test("неясный вход требует решения, не превращается в ноль или ложь", async () => {
  for (const [path, bytes, code] of [
    ["1.txt", "Сумма: 10 ₽\nСумма: 11 руб.", "amount_ambiguous"],
    ["2.txt", "Сумма: 5 USD", "currency"],
    ["3.txt", "Сумма: \nЦена: 20 руб.", "amount_missing"],
    ["4.csv", "Номер,Сумма\n1,", "amount_missing"],
    ["5.csv", "Сумма,Сумма\n1,2", "amount_ambiguous"],
    [
      "6.xlsx",
      office(
        "xlsx",
        '<row r="2"><c r="A2"><v>10</v></c></row><row r="3"><c r="A3"><v>20</v></c></row>',
      ),
      "amount_ambiguous",
    ],
    ["7.txt", "Сумма: 1000000.009 руб.", "invalid_input"],
    ["8.txt", "Сумма: 1000000", "currency"],
    ["9.txt", "Сумма: 100000000000000000000 ₽", "invalid_input"],
    ["10.txt", "Промежуточная сумма товара 10 руб.", "amount_missing"],
  ] as const) {
    const result = await runLocal(step("read", {}, { extract: "amount" }, file(path, bytes)), ctx);
    expect(result).toMatchObject({ status: "failed", failure: { code, itemId: path } });
  }
  expect(
    await runLocal(
      step("transform", { text: "Сумма: 1,1 ₽\nСумма: 1.10 руб." }, { extract: "amount" }),
      ctx,
    ),
  ).toMatchObject({ result: { kopecks: 110 } });
});

test("OCR требует согласия и работает со снимком, повторно сверяет источник", async () => {
  const scan = file("scan.pdf", fixture("no-text.pdf"));
  const recognize = async (bytes: Buffer) => {
    expect(bytes.equals(fixture("no-text.pdf"))).toBeTrue();
    return { text: "Сумма: 42 руб.", lowConfidence: false };
  };
  const ocr = step("ocr", {}, { extract: "amount" }, scan);
  expect(await runLocal(step("read", {}, {}, scan), ctx)).toMatchObject({
    failure: { code: "ocr_disabled" },
  });
  expect(await runLocal(ocr, { ...ctx, ocr: recognize })).toMatchObject({
    failure: { code: "ocr_disabled" },
  });
  const enabled = { ...ctx, ocrEnabled: true, ocr: recognize };
  expect(await runLocal(ocr, enabled)).toMatchObject({ result: { kopecks: 4200 } });
  expect(
    await runLocal(ocr, {
      ...enabled,
      ocr: async () => ({ text: "Сумма: 5 руб.", lowConfidence: true }),
    }),
  ).toMatchObject({ failure: { code: "low_confidence" } });
  expect(
    await runLocal(ocr, {
      ...enabled,
      ocr: async (bytes) => {
        file("scan.pdf", "новый вход");
        return recognize(bytes);
      },
    }),
  ).toMatchObject({ failure: { code: "version_conflict" } });
});

test("никакого чтения в обход Workspace, даже при full и через подменённые ссылки", async () => {
  const external = mkdtempSync(join(tmpdir(), "other-"));
  try {
    const secret = join(external, "outside.txt");
    writeFileSync(secret, "hidden words");
    symlinkSync(secret, join(dir, "link.txt"));
    symlinkSync(external, join(dir, "folder"), "dir");
    const full = { ...ctx, workspace: new Workspace(dir, { allowOutside: () => true }) };
    for (const path of [
      secret,
      "..\\outside.txt",
      "link.txt",
      "folder/outside.txt",
      "C:\\outside.txt",
      ".env",
    ]) {
      const denied = await runLocal(step("read", { path }), full);
      expect(denied).toMatchObject({ status: "failed", failure: { code: "denied" } });
      expect(JSON.stringify(denied)).not.toContain(external);
      expect(await runLocal(step("write", { path, text: "modified" }), full)).toMatchObject({
        status: "failed",
      });
    }
    const ref = { kind: "file", ref: "opaque", version: "old" };
    expect(
      await runLocal(step("read", { file: ref }), { ...full, resolveFile: () => secret }),
    ).toMatchObject({ failure: { code: "denied" } });
    expect(readFileSync(secret, "utf8")).toBe("hidden words");
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

test("создание и перемещение не затирают файлы, происхождение совпадает только для своей версии", async () => {
  const write = step("write", { path: "out.txt", text: "запись" });
  const created = await runLocal(write, ctx);
  if (created.status !== "succeeded") throw Error(created.failure.code);
  const path = "out.txt";
  const before = version(path, statSync(join(dir, path)));
  expect(isOwnChange(created.changes, { path, version: before })).toBeTrue();
  expect(isOwnChange(created.changes, { path: "other.txt", version: before })).toBeFalse();
  expect(await runLocal(write, ctx)).toMatchObject({ failure: { code: "version_conflict" } });
  const ref = created.result.file;
  if (!ref) throw new Error("Нет ссылки на результат");
  expect(
    await runLocal(step("read", { file: ref }), { ...ctx, resolveFile: () => path }),
  ).toMatchObject({ result: { text: "запись" } });
  const revised = file(path, "извне");
  expect(isOwnChange(created.changes, revised)).toBeFalse();
  expect(
    await runLocal(step("read", { file: ref }), { ...ctx, resolveFile: () => path }),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  expect(
    await runLocal(step("write", { path, text: "wrong", expectedVersion: before }), ctx),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  file("occupied.txt", "важно");
  expect(await runLocal(step("move", { to: "occupied.txt" }, {}, revised), ctx)).toMatchObject({
    failure: { code: "version_conflict" },
  });
  const moved = await runLocal(step("move", { to: "moved.txt" }, {}, revised), ctx);
  expect(moved.status).toBe("succeeded");
  if (moved.status === "succeeded") {
    expect(
      isOwnChange(moved.changes, { ...revised, fields: { ...revised.fields, removed: true } }),
    ).toBeTrue();
    expect(isOwnChange(moved.changes, revised)).toBeFalse();
  }
  expect(readFileSync(join(dir, "moved.txt"), "utf8")).toBe("извне");
  expect(existsSync(join(dir, path))).toBeFalse();
  expect(readFileSync(join(dir, "occupied.txt"), "utf8")).toBe("важно");
});

test("CSV сериализует конкурирующие добавления, экранирует данные, сверяет версию внутри блокировки", async () => {
  const path = "rows.csv";
  const original = file(path, "Имя;Сумма\r\nА;1");
  const append = (i: number) => step("csv", { path, row: [`Б;"${i}"`, i] });
  const all = await Promise.all(Array.from({ length: 8 }, (_, i) => runLocal(append(i), ctx)));
  expect(all.every((x) => x.status === "succeeded")).toBeTrue();
  const csv = readFileSync(join(dir, path), "utf8");
  for (let i = 0; i < 8; i++) expect(csv).toContain(`"Б;""${i}""";${i}\r\n`);
  expect(csv.split("\r\n")).toHaveLength(11);
  expect(
    await runLocal(step("csv", { path, row: ["x", 1], expectedVersion: original.version }), ctx),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  expect(await runLocal({ ...append(0), attempt: 2 }, ctx)).toMatchObject({
    failure: { code: "version_conflict" },
  });
  expect(readFileSync(join(dir, path), "utf8")).toBe(csv);
  const controller = new AbortController();
  let pending: ReturnType<typeof runLocal> | undefined;
  await ctx.locks.hold([`${ctx.workspace.root}:${path}`], async () => {
    pending = runLocal(append(9), { ...ctx, signal: controller.signal });
    controller.abort();
  });
  expect(await pending).toMatchObject({ status: "cancelled" });
  expect(readFileSync(join(dir, path), "utf8")).toBe(csv);
});

test("вычисления и форматирование используют уже разрешённые поля, журнал скрывает секреты", async () => {
  const data = { ...item, fields: { previous: { name: "{{other.value}}", n: 42 } } };
  const bound = resolveInputs(
    {
      text: { kind: "expression", text: "Итог {{previous.name}}" },
      value: { kind: "expression", text: "{{previous.n * 2}}" },
    },
    data,
  );
  if (bound.text === undefined || bound.value === undefined) throw new Error("Не разрешены поля");
  expect(await runLocal(step("template", { text: bound.text }), ctx)).toMatchObject({
    result: { text: "Итог {{other.value}}" },
  });
  expect(await runLocal(step("calculate", { value: bound.value }), ctx)).toMatchObject({
    result: { value: 84 },
  });
  expect(await runLocal(step("calculate", { value: "1 + 1" }), ctx)).toMatchObject({
    failure: { code: "invalid_input" },
  });
  expect(await runLocal(step("transform", { total: bound.value, ok: false }), ctx)).toMatchObject({
    result: { total: 84, ok: false },
  });
  const records: string[] = [];
  const log = {
    ...ctx,
    log: (text: string) => {
      records.push(text);
    },
  };
  expect(await runLocal(step("log", { text: "готово" }), log)).toMatchObject({
    status: "succeeded",
  });
  const hidden = await runLocal(step("log", { text: "Authorization: Bearer fixture-only" }), log);
  expect(JSON.stringify(hidden)).not.toContain("fixture-only");
  expect(records).toEqual(["готово", "[скрыто]"]);
});

test("одна ожидаемая версия разрешает только одну запись, проба не меняет проект", async () => {
  const original = file("v.txt", "до");
  const write = step("write", { path: "v.txt", expectedVersion: original.version, text: "после" });
  const outcomes = await Promise.all([runLocal(write, ctx), runLocal(write, ctx)]);
  expect(outcomes.filter((r) => r.status === "succeeded")).toHaveLength(1);
  expect(outcomes.find((r) => r.status === "failed")).toMatchObject({
    failure: { code: "version_conflict" },
  });
  expect(
    await runLocal(step("write", { path: "preview.txt", text: "!" }), { ...ctx, preview: true }),
  ).toMatchObject({ status: "succeeded", result: { simulated: true } });
  expect(existsSync(join(dir, "preview.txt"))).toBeFalse();
});

test("CSV сохраняет порядок заголовков и блокирует подстановку формул и потерю столбцов", async () => {
  const path = "report.csv";
  const append = (row: AutomationValue) => runLocal(step("csv", { path, row }), ctx);
  expect((await append({ tag: "x", value: 2 })).status).toBe("succeeded");
  expect((await append({ value: 3, tag: "=1+1" })).status).toBe("succeeded");
  expect(await append({ tag: "one" })).toMatchObject({ failure: { code: "invalid_input" } });
  expect(readFileSync(join(dir, path), "utf8")).toBe("tag,value\n" + "x,2\n" + "'=1+1,3\n");
});

test("сервис OCR проверяет согласие и локальный комплект, распознаёт только переданный снимок", async () => {
  const { OcrService } = await import("../src/server/ocr.ts");
  const { EventLog } = await import("@luna/core");
  const { createHash } = await import("node:crypto");
  const log = new EventLog(":memory:");
  const script = Buffer.from(
    "#!/bin/sh\nprintf 'level\\tpage_num\\tx\\n5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t1\\t1\\t98\\tСумма: 10 руб.\\n'\n",
  );
  const header = JSON.stringify({
    format: 1,
    version: "5.5.1",
    target: `${process.platform}-${process.arch}`,
    files: [
      ["tesseract", script.length],
      ["rus.traineddata", 1],
      ["eng.traineddata", 1],
    ],
  });
  const pack = Buffer.concat([Buffer.from(`${header}\n`), script, Buffer.from("re")]);
  const service = new OcrService(
    log,
    { HOME: dir, XDG_STATE_HOME: dir, LOCALAPPDATA: dir },
    { trustedSha256: [createHash("sha256").update(pack).digest("hex")] },
  );
  try {
    const ocr = service.automation("chat", async () => fixture("pixel.png"));
    const enabled = { ...ctx, ocrEnabled: true, ocr };
    const scan = step("ocr", {}, { extract: "amount" }, file("scan.png", fixture("pixel.png")));
    expect(await runLocal(scan, enabled)).toMatchObject({ failure: { code: "ocr_disabled" } });
    if (process.platform === "win32") return;
    const request = new Request("http://local.test", { method: "POST", body: pack });
    await service.change(request, "install");
    await service.change(new Request("http://local.test"), {
      enabled: true,
      save: false,
      languages: ["rus"],
    });
    for (const path of ["pixel.png", "pixel.jpeg", "no-text.pdf"]) {
      const result = await runLocal(
        step("ocr", {}, { extract: "amount" }, file(path, fixture(path))),
        enabled,
      );
      expect(result).toMatchObject({ status: "succeeded", result: { kopecks: 1000 } });
    }
    await service.change(new Request("http://local.test"), {
      enabled: false,
      save: false,
      languages: ["rus"],
    });
    expect(await runLocal(scan, enabled)).toMatchObject({ failure: { code: "ocr_disabled" } });
  } finally {
    await service.stop();
    log.close();
  }
});

test("серверная ссылка не подменяется путём, повтор без версии требует явного входа", async () => {
  const input = file("a.txt", "снимок");
  const ref = { kind: "file" as const, ref: "opaque", version: input.version ?? "none" };
  const source = { ...input, files: [ref], fields: { ...input.fields, file: ref } };
  expect(await runLocal(step("read", {}, {}, source), ctx)).toMatchObject({
    result: { text: "снимок", file: ref },
  });
  expect(
    await runLocal(step("read", { file: ref, expectedVersion: "wrong" }, {}, source), ctx),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  expect(
    await runLocal(step("read", { file: ref }, {}, source), {
      ...ctx,
      resolveFile: () => undefined,
    }),
  ).toMatchObject({ failure: { code: "missing" } });
  const bare = { ...item, files: [ref] };
  expect(
    await runLocal(step("read", {}, {}, bare), { ...ctx, resolveFile: () => "a.txt" }),
  ).toMatchObject({ result: { text: "снимок" } });
  expect(await runLocal({ ...step("read", { path: "a.txt" }), attempt: 2 }, ctx)).toMatchObject({
    failure: { code: "version_conflict" },
  });
  const opaque = file("archive.bin", "\0");
  expect(await runLocal(step("read", {}, { as: "file" }, opaque), ctx)).toMatchObject({
    result: { file: { kind: "file", version: opaque.version } },
  });
  expect(await runLocal(step("read", {}, {}, opaque), ctx)).toMatchObject({
    failure: { code: "unsupported" },
  });
});

test("неявный доступ к новой версии через CSV или move при повторе исключён", async () => {
  const original = file("data.csv", "a,b\n1,2\n");
  file("data.csv", "a,b\n1,2\n3,4\n");
  expect(
    await runLocal(step("csv", { path: "data.csv", row: [5, 6] }, {}, original), ctx),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  expect(
    await runLocal({ ...step("move", { path: "data.csv", to: "out.csv" }), attempt: 2 }, ctx),
  ).toMatchObject({ failure: { code: "version_conflict" } });
  expect(readFileSync(join(dir, "data.csv"), "utf8")).toBe("a,b\n1,2\n3,4\n");
});

test("отдельный лимит ожиданий и исчерпание физического бюджета провайдера", () => {
  const failure = classifyFailure(
    { kind: "rate_limit", retryAfter: 7 },
    { input: item, nodeId: "n", safe: true, attempt: 1, providerAttempts: 3 },
  );
  expect(failure.attempt).toBe(3);
  expect(decideFailure(failure, { strategy: "retry" }).kind).toBe("failed");
  expect(
    decideFailure({ ...failure, code: "failed", attempt: 1 }, { strategy: "retry" }).kind,
  ).toBe("retry");
  const offline = { ...failure, attempt: 1, code: "offline" as const, retryAfterMs: 0 };
  expect(decideFailure(offline, { waits: 2, jitter: () => 0 })).toMatchObject({
    kind: "wait",
    delayMs: 4000,
  });
  expect(decideFailure(offline, { waits: 2, remainingMs: 100 })).toMatchObject({ kind: "failed" });
});

test("источник таблицы поддерживает извлечение Суммы из уже выбранной строки", async () => {
  const transform = (row: AutomationValue) =>
    runLocal(step("transform", { row }, { extract: "amount" }), ctx);
  expect(await transform({ Сумма: "1000000,01" })).toMatchObject({
    result: { kopecks: 100000001, overMillion: true },
  });
  expect(await transform({ Сумма: 0 })).toMatchObject({ result: { kopecks: 0 } });
  expect(await transform({ Сумма: 1, Валюта: "USD" })).toMatchObject({
    failure: { code: "currency" },
  });
  expect(await transform({ Сумма: null })).toMatchObject({ failure: { code: "amount_missing" } });
});

test("наблюдатель принимает внешнюю правку после своей записи, даже по тому же пути", async () => {
  const { scanFiles } = await import("../src/server/events/files.ts");
  const scan = (cursor?: string) =>
    scanFiles(
      ctx.workspace.root,
      { type: "file", folder: ".", event: "written", pattern: "*.txt", recursive: false },
      cursor,
      { capture: "file", signal: ctx.signal, now: 1, preview: false, needText: false },
    );
  const base = await scan();
  const write = await runLocal(step("write", { path: "event.txt", text: "initial" }), ctx);
  if (write.status !== "succeeded") throw new Error(write.failure.code);
  const own = await scan((await scan(base.cursor)).cursor);
  expect(own.items).toHaveLength(1);
  expect(own.items.filter((event) => !isOwnChange(write.changes, event))).toHaveLength(0);
  file("event.txt", "внешнее изменение");
  const edited = await scan((await scan(own.cursor)).cursor);
  expect(edited.items.filter((event) => !isOwnChange(write.changes, event))).toHaveLength(1);
});

test("execution получает нормализованные пути именно той операции, что выполнит адаптер", async () => {
  const { localPaths } = await import("../src/server/automation/local.ts");
  const input = file("data.csv", "a,b\n");
  const ref = { kind: "file", ref: "prior", version: input.version };
  const resolved = { ...ctx, resolveFile: () => "data.csv" };
  const append = step("csv", { file: ref, row: [1, 2] });
  expect(localPaths(append, resolved)).toEqual({ read: ["data.csv"], write: ["data.csv"] });
  expect((await runLocal(append, resolved)).status).toBe("succeeded");
  expect(localPaths(step("move", { path: "in\\a.txt", to: "out\\b.txt" }), ctx)).toEqual({
    read: ["in/a.txt"],
    write: ["in/a.txt", "out/b.txt"],
  });
  expect(localPaths(step("calculate", { value: 0 }), ctx)).toEqual({ read: [], write: [] });
});

test("отказ исполнения и смена доступа не разрешают автоматическое повторение", () => {
  for (const [code, kind] of [
    ["access_denied", "failed"],
    ["grant_revoked", "ask"],
    ["route_changed", "ask"],
    ["context_limit", "failed"],
  ] as const) {
    const failure = classifyFailure(Error(code), {
      nodeId: "n",
      input: item,
      safe: true,
      attempt: 1,
    });
    expect(decideFailure(failure, { strategy: "retry" }).kind).toBe(kind);
  }
});

test("ошибка исходного файла сохраняет проверяемую ссылку без пути и содержимого", async () => {
  const original = file("broken.txt", "\0bad material");
  const out = await runLocal(step("read", { path: "broken.txt" }), ctx);
  expect(out).toMatchObject({
    failure: { code: "corrupt", files: [{ kind: "file", version: original.version }] },
  });
  expect(JSON.stringify(out)).not.toContain("broken.txt");
  expect(JSON.stringify(out)).not.toContain("bad material");
});

test("повреждённая таблица и вложенное значение не считаются суммой", async () => {
  const source = file("amounts.csv", "Сумма;Валюта;Валюта\n10;RUB;USD");
  expect(await runLocal(step("read", {}, { extract: "amount" }, source), ctx)).toMatchObject({
    failure: { code: "currency" },
  });
  expect(
    await runLocal(step("transform", { row: { Сумма: [45] } }, { extract: "amount" }), ctx),
  ).toMatchObject({ failure: { code: "invalid_input" } });
});
