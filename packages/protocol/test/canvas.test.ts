import { expect, test } from "bun:test";
import { CanvasAction, CanvasDoc, CanvasFormat, CanvasVersion } from "@luna/protocol";

const create: CanvasAction = {
  kind: "create",
  title: "Заметка",
  format: "markdown",
  content: "🌙",
};

test("CanvasAction принимает только поля выбранной операции", () => {
  expect(CanvasFormat.options).toEqual(["markdown", "html", "code", "text"]);
  for (const format of CanvasFormat.options) {
    expect(CanvasAction.parse({ ...create, format })).toEqual({ ...create, format });
  }
  for (const invalid of [
    { ...create, format: "script" },
    { ...create, title: " \n" },
    { ...create, title: "а\nб" },
    { ...create, content: "\ud800" },
    { ...create, content: "a\0b" },
    { ...create, changes: [] },
    { kind: "save", id: "x", content: "" },
    { kind: "save", id: "x", version: 0, content: "" },
    { kind: "save", id: "x", version: 1.5, content: "" },
    { kind: "suggest", changes: [] },
  ])
    expect(CanvasAction.safeParse(invalid).success).toBe(false);
});

test("review допускает замену текста только при принятии одного предложения", () => {
  const review: CanvasAction = {
    kind: "review",
    id: "doc",
    version: 1,
    ids: ["a"],
    accept: true,
    text: "",
  };
  expect(CanvasAction.parse(review)).toEqual(review);
  for (const invalid of [
    { ...review, accept: false },
    { ...review, ids: [] },
    { ...review, ids: ["a", "b"] },
    { ...review, ids: ["a", "a"], text: undefined },
  ])
    expect(CanvasAction.safeParse(invalid).success).toBe(false);
});

test("CanvasDoc проверяет идентификаторы и границы, CanvasVersion требует целые миллисекунды", () => {
  const change = { id: "1", start: 0, end: 2, text: "x" };
  const doc: CanvasDoc = {
    id: "d",
    title: "Луна",
    content: "🌙!",
    format: "html",
    version: 1,
    changes: [change],
  };
  expect(CanvasDoc.parse(doc)).toEqual(doc);
  for (const changes of [
    [{ ...change, end: 1 }],
    [{ ...change, end: 4 }],
    [change, { ...change, start: 2, end: 3 }],
    [change, { ...change, id: "2" }],
  ])
    expect(CanvasDoc.safeParse({ ...doc, changes }).success).toBe(false);
  expect(CanvasVersion.safeParse({ version: 1, content: "", createdAt: 1.25 }).success).toBe(false);
});
