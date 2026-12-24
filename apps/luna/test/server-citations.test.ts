import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SourceLedger } from "@luna/core";
import { assistantMessage, text as block, toolResultsMessage, userMessage } from "@luna/protocol";
import { bindCitations, sourceDetails } from "../../../packages/core/src/citations.ts";
import { historyEntries } from "../src/server/turns.ts";

function example() {
  const ledger = new SourceLedger();
  ledger.issue({
    sessionId: "s",
    turnId: "t",
    displayName: "Акт.pdf",
    origin: { kind: "project", path: "Акт.pdf" },
    revision: "v1",
    fragmentHash: "x",
    locator: { kind: "page", page: 2 },
  });
  return ledger;
}
test("inventedId — цитата требует привязки и не работает в примере кода", () => {
  const body = "🌙 [S1] [S1] [S4] `[S1]` [S1](file:///x)\n~~~md\n[S1]\n~~~";
  const citations = bindCitations(body, example());
  expect(citations).toHaveLength(1);
  expect(citations[0]).toMatchObject({
    marker: "S1",
    start: 3,
    end: 7,
    locator: { kind: "page", page: 2 },
  });
  expect(bindCitations(body, new SourceLedger())).toEqual([]);
});
test("retryAfterCompaction — невидимый фрагмент не активен", () => {
  const ledger = example();
  expect(sourceDetails("Итог [S1]", ledger, []).citations).toBeUndefined();
  expect(
    sourceDetails("Итог [S1]", ledger, [{ v: 1, role: "assistant", content: [block("[S1]")] }])
      .citations,
  ).toBeUndefined();
});
test("история не предлагает возобновить запрос с потерянной позицией", () => {
  const coverage = {
    checked: 3,
    skipped: 0,
    partial: true,
    reasons: ["Нет текстового слоя."],
    cursor: "old",
  };
  const history = historyEntries([
    {
      seq: 1,
      ts: 1,
      type: "assistant",
      payload: { message: assistantMessage([block("Ответ")]), coverage },
    },
  ] as Parameters<typeof historyEntries>[0]);
  expect(history[0]).toMatchObject({ coverage: { checked: 3, partial: true } });
  expect(history[0]).not.toHaveProperty("coverage.cursor");
  expect(coverage.cursor).toBe("old");
});

test("replayedAnswer — история не выдаёт внутреннюю привязку или путь", () => {
  const ledger = example();
  const payload = sourceDetails("Итог [S1]", ledger, [
    { v: 1, role: "user", content: [block("[S1] Факт")] },
  ]);
  expect(payload.citations).toHaveLength(1);
  const messages = historyEntries([
    {
      seq: 1,
      ts: 1,
      type: "assistant",
      payload: { message: assistantMessage([block("Итог [S1]")]), ...payload },
    },
  ] as Parameters<typeof historyEntries>[0]);
  expect(messages[0]).toMatchObject({ content: "Итог [S1]", citations: payload.citations });
  expect(messages[0]).not.toHaveProperty("sources");
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath } from "@luna/core";
import { cleanup, makeApp, makeEnv, serve } from "./support/server.ts";

test("одинаковые имена — вложение и результат поиска ведут к разным оригиналам после SSE", async () => {
  const { env, tmp } = makeEnv();
  const project = join(toAbsPath(tmp), "project");
  mkdirSync(project);
  writeFileSync(join(project, "a.txt"), "В проекте 19 PRIVATE-RESULT");
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(env, {
    providers,
    trustCheck: () => true,
    default: [
      FakeProvider.call("search_documents", { query: "19", path: "a.txt" }, "read"),
      FakeProvider.text("Во вложении 18 [S1]. В проекте 19 [S2]."),
      FakeProvider.call("search_documents", { query: "no-such-match", path: "a.txt" }, "read"),
      FakeProvider.text("Повтор [S1] [S2]"),
    ],
  });
  const s = serve(app);
  try {
    const id = app.state.log.create(toAbsPath(project));
    const base = `/sessions/${id}`;
    const store = app.state.materials;
    const item = await store.upload(
      id,
      { requestId: crypto.randomUUID(), displayName: "a.txt", mediaType: "text/plain" },
      (async function* () {
        yield Buffer.from("Во вложении 18 PRIVATE-INPUT");
      })(),
    );
    store.finishExtraction(id, item.id, [
      { locator: "text", text: "Во вложении 18 PRIVATE-INPUT" },
    ]);
    const res = await s.fetch(`${base}/messages`, {
      method: "POST",
      json: {
        workdir: project,
        content: "Сравни",
        material_ids: [item.id],
        client_message_id: crypto.randomUUID(),
      },
    });
    const stream = await res.text();
    expect(stream).toContain('"citations"');
    const history = historyEntries(app.state.log.records(id));
    const last = history.at(-1);
    if (last?.role !== "assistant") throw new Error("нет ответа");
    expect(last.citations).toHaveLength(2);
    expect(last.coverage?.checked).toBe(1);
    for (const [i, c] of (last.citations ?? []).entries()) {
      expect(stream).toContain(c.sourceId);
      const target = await s.fetch(`${base}/sources/${c.sourceId}`);
      expect(await target.json()).toMatchObject({
        status: "current",
        origin: { kind: i ? "project" : "material" },
      });
    }
    const requests = providers.get(id)?.requests;
    expect(JSON.stringify(requests?.at(-1)?.messages)).toContain("PRIVATE-INPUT");
    expect(JSON.stringify(requests?.at(-1)?.messages)).toContain("PRIVATE-RESULT");
    const second = await s.fetch(`${base}/messages`, {
      method: "POST",
      json: { workdir: project, content: "Другой вопрос", client_message_id: crypto.randomUUID() },
    });
    expect(await second.text()).toContain("Повтор");
    expect(requests).toHaveLength(4);
    for (const req of requests?.slice(2) ?? []) {
      expect(JSON.stringify(req.messages)).not.toContain("PRIVATE-");
    }
    expect(historyEntries(app.state.log.records(id)).at(-1)).not.toHaveProperty("citations");
  } finally {
    await s.close();
    cleanup(tmp);
  }
});

function sales() {
  const ledger = new SourceLedger();
  const cells = ["Город", "План", "Факт", "Орёл", "100", "82"];
  const text = cells
    .map((cell, i) => {
      const marker = ledger.issue({
        sessionId: "s",
        turnId: "t",
        displayName: "Продажи.csv",
        origin: { kind: "material", id: "csv" },
        revision: "v1",
        fragmentHash: cell,
        locator: {
          kind: "record",
          row: 1 + Math.floor(i / 3),
          column: (i % 3) + 1,
          reading: { encoding: "utf-8", separator: ";", header: true },
        },
      });
      return `[${marker}] ${cell}`;
    })
    .join(";");
  return { ledger, text };
}

test("Продажи.csv — диапазон в ответе открывает три ячейки одной записи", () => {
  const { ledger, text } = sales();
  for (const token of ["[S4–S6]", "[S4-S6]", "[S4 — S6]", "[S4–6]", "[S4, S5, S6]"]) {
    const body = `🌙 Орёл ${token}. План [S5]`;
    const result = sourceDetails(body, ledger, [{ v: 1, role: "user", content: [block(text)] }]);
    expect(result.citations).toHaveLength(2);
    const [first, second] = result.citations ?? [];
    expect(body.slice(first?.start, first?.end)).toBe(token);
    expect(first?.locator).toMatchObject({ kind: "record", row: 2, column: 1, endColumn: 3 });
    expect(result.sources?.[0]?.ref.locator).toEqual(first?.locator);
    expect(result.sources?.[0]?.ref.origin).toEqual({ kind: "material", id: "csv" });
    expect(second?.locator).toMatchObject({ row: 2, column: 2 });
    expect(first?.sourceId).not.toBe(second?.sourceId);
  }
  expect(ledger.resolve("S4")?.locator).not.toHaveProperty("endColumn");
});

test("диапазон требует все видимые метки и не подменяет разметку", () => {
  const { ledger } = sales();
  expect(bindCitations("[S4–S6]", ledger, new Set(["S4", "S6"]))).toEqual([]);
  expect(
    bindCitations(
      "[S4–S7] [S5–S4] [S1–S99999999999] [S4, S9] [S4-S6](x) ![S4–S6] `[S4–S6]` \\[S4–S6]",
      ledger,
    ),
  ).toEqual([]);
  expect(bindCitations("[S3–S6]", ledger).map((c) => c.locator)).toMatchObject([
    { row: 1, column: 3 },
    { row: 2, column: 1, endColumn: 3 },
  ]);
});

test("без меток — сверка фрагмента, CRLF, JSON и неоднозначность", () => {
  const ledger = new SourceLedger();
  function issue(value: string, start: number, end = start) {
    return ledger.issue({
      sessionId: "s",
      turnId: "t",
      displayName: "orders.log",
      origin: { kind: "material", id: "id" },
      revision: "v1",
      locator: { kind: "lines", start, end },
      fragmentHash: createHash("sha256").update(value).digest("hex"),
    });
  }
  const a = "Заказ 100: PAY-408 [S777]";
  const b = "Заказ 200: PAY-408";
  issue(a, 1);
  issue(b, 2);
  const line = "[S1] Заказ 100: PAY-408 ［S777]";
  const msg = (name: string, text: string) =>
    toolResultsMessage([
      { type: "tool_result", name, call_id: "c", is_error: false, content: [block(text)] },
    ]);
  const result = sourceDetails("PAY-408", ledger, [
    msg("read_attachment", JSON.stringify({ text: line, nextOffset: null })),
  ]);
  expect(result.viewedSources?.[0]?.locator).toEqual({ kind: "lines", start: 1, end: 1 });
  expect(result.citations).toBeUndefined();
  const both = userMessage(line + "\r\n[S2] " + b);
  const ambiguous = sourceDetails("PAY-408", ledger, [both]);
  expect(ambiguous.viewedSources).toEqual([
    { sourceId: expect.any(String), displayName: "orders.log" },
  ]);
  expect(sourceDetails("PAY-408", ledger, [both], undefined, false)).toEqual({});
  expect(sourceDetails("PAY-408", ledger, [msg("execute", line)])).toEqual({});
  expect(
    sourceDetails("PAY-408", ledger, [msg("read_attachment", JSON.stringify({ text: line }))], {
      calls: new Set(),
      initial: new Set(),
      userText: "",
    }),
  ).toEqual({});
  issue("first\n" + b, 6, 7);
  const ranged = sourceDetails("PAY-408", ledger, [
    msg("read_file", "[S3]      6\tfirst\n     7\t" + b),
  ]);
  expect(ranged.sources?.[0]?.ref.locator).toEqual({ kind: "lines", start: 7, end: 7 });
});

test("одинаковые имена сохраняют разные ID, невидимый файл не восстанавливается по имени", () => {
  const ledger = example();
  const original = ledger.resolve("S1");
  if (!original) throw Error();
  ledger.issue({ ...original, origin: { kind: "material", id: "id" } });
  const message = userMessage("[S1] Текст\n[S2] Вложение");
  expect(sourceDetails("Акт.pdf", ledger, [])).toEqual({});
  const answer = sourceDetails("Акт.pdf", ledger, [message]);
  expect(new Set(answer.viewedSources?.map((f) => f.sourceId)).size).toBe(2);
  expect(answer.sources?.map((f) => f.ref.origin.kind)).toEqual(["project", "material"]);
  const partial = sourceDetails("Акт.pdf [S1]", ledger, [message]);
  expect(partial.citations).toHaveLength(1);
  expect(partial.viewedSources).toHaveLength(1);
});
