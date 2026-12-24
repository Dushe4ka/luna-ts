import { expect, test } from "bun:test";
import type { SessionStatusRow as Row } from "@luna/client";
import { branchLinks, chatRows, versionChoices } from "../../src/renderer/src/state/threads.ts";

const root: Row = { id: "a", workdir: "/project", title: "План", updated: 1, status: "idle" };
function edit(parent: Row, id: string, editIndex: number, updated: number): Row {
  return {
    ...parent,
    id,
    updated,
    thread: { rootId: "a", chatId: "a", ...parent.thread, editParentId: parent.id, editIndex },
  };
}
const b = edit(root, "b", 1, 2);
const c = edit(b, "c", 3, 3);
const d = edit(c, "d", 1, 4);
const e = edit(d, "e", 0, 5);
const f = edit(e, "f", 1, 6);
const rows = [f, e, d, c, b, root];
test("Навигация зависит от общего начала, правка более раннего вопроса разделяет истории", () => {
  expect(versionChoices(rows, root, 1)).toEqual({ index: 0, ids: ["a", "c", "d"] });
  expect(versionChoices(rows, c, 1)).toEqual({ index: 1, ids: ["a", "c", "d"] });
  expect(versionChoices(rows, d, 3)).toBeNull();
  expect(versionChoices(rows, c, 3)).toEqual({ index: 1, ids: ["b", "c"] });
  expect(versionChoices(rows, f, 1)).toEqual({ index: 1, ids: ["e", "f"] });
  expect(versionChoices(rows, f, 0)).toEqual({ index: 1, ids: ["d", "f"] });
  expect(chatRows(rows, "c")).toEqual([c]);
  expect(chatRows(rows, null)).toEqual([f]);
});
test("Ссылка на ветку сохраняется при правке следующего вопроса, корзина и другие чаты исключены", () => {
  const branch: Row = {
    ...root,
    id: "x",
    thread: { chatId: "x", rootId: "a", parentId: "b", forkTurnId: "t" },
  };
  const hidden: Row = {
    ...root,
    id: "y",
    thread: { chatId: "y", rootId: "a", parentId: "c", forkTurnId: "t", deletedAt: 1 },
  };
  const all = [...rows, branch, hidden];
  expect(branchLinks(chatRows(all, "c"), all, c).get("t")).toEqual([branch]);
  expect(branchLinks(chatRows(all, "x"), all, branch).size).toBe(0);
});
