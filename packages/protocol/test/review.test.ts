import { expect, test } from "bun:test";
import { Review, ReviewQuery } from "@luna/protocol";

const oid = "a0".repeat(20);
const sha256 = "bf".repeat(32);
const snapshot = {
  branch: "main",
  isolated: false,
  files: [],
  revision: "rev",
  canPr: false,
  commits: 0,
  truncated: false,
};

test("ReviewQuery допускает только параметры выбранного режима", () => {
  for (const query of [
    { view: "task" },
    { view: "history" },
    { view: "history", offset: 0 },
    { view: "history", offset: 1_000_000 },
    { view: "commit", oid },
    { view: "commit", oid: sha256 },
  ] satisfies ReviewQuery[])
    expect(ReviewQuery.parse(query)).toEqual(query);
  for (const query of [
    {},
    { view: "current" },
    { view: "task", offset: 0 },
    { view: "history", oid },
    { view: "commit" },
    { view: "commit", oid, extra: true },
    ...[-1, 0.5, 1_000_001, "0", null].map((offset) => ({ view: "history", offset })),
  ])
    expect(ReviewQuery.safeParse(query).success).toBe(false);
});

test("Review сохраняет старый снимок, историю и пустую базу до первого коммита", () => {
  expect(Review.parse(snapshot)).toEqual(snapshot);
  const entry = { oid, subject: "first", author: "Alice", time: 1700000000 };
  const page = {
    ...snapshot,
    history: [entry],
    nextOffset: 30,
    base: "",
    initialDirty: false,
    historyHead: sha256,
  };
  const history = Array.from({ length: 30 }, () => entry);
  expect(Review.safeParse({ ...page, history }).success).toBe(true);
  expect(Review.safeParse({ ...page, history: [...history, entry] }).success).toBe(false);
  expect(Review.parse(page)).toEqual(page);
  expect(Review.parse({ ...page, base: oid }).base).toBe(oid);
  expect(Review.safeParse({ ...page, history: [{ ...entry, time: 1.5 }] }).success).toBe(false);
  for (const nextOffset of [-1, 1.2, 1_000_001])
    expect(Review.safeParse({ ...page, nextOffset }).success).toBe(false);
  for (const bad of [
    oid.slice(1),
    `${oid}a`,
    sha256.slice(1),
    `${sha256}a`,
    oid.toUpperCase(),
    "g".repeat(40),
    `${oid}\n`,
    "HEAD",
    "",
  ]) {
    expect(ReviewQuery.safeParse({ view: "commit", oid: bad }).success).toBe(false);
    expect(Review.safeParse({ ...page, history: [{ ...entry, oid: bad }] }).success).toBe(false);
    expect(Review.safeParse({ ...page, historyHead: bad }).success).toBe(false);
    if (bad) expect(Review.safeParse({ ...page, base: bad }).success).toBe(false);
  }
});
