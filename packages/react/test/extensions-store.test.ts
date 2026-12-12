import { expect, test } from "bun:test";
import type { ExtensionList } from "@luna/protocol";
import { createExtensionsStore } from "../src/extensions-store.ts";

const empty = { items: [], offline: false };
const change = {
  action: "toggle",
  scope: "user",
  kind: "skill",
  name: "docs",
  enabled: false,
} as const;

test("поздний GET не затирает запись, повторный клик не дублирует её", async () => {
  const pending = Promise.withResolvers<ExtensionList>();
  let writes = 0;
  const store = createExtensionsStore(
    {
      extensions: () => pending.promise,
      changeExtension: async () => {
        writes++;
        return { ...empty, offline: true };
      },
    },
    "one",
  );
  store.refresh();
  const first = store.change(change);
  expect(await store.change(change)).toBe(false);
  expect(await first).toBe(true);
  pending.resolve(empty);
  await pending.promise;
  expect(store.getSnapshot().data?.offline).toBe(true);
  expect(writes).toBe(1);
});

test("при смене проекта старое сохранение не закрывает новую форму", async () => {
  const store = createExtensionsStore(
    { extensions: async () => empty, changeExtension: async () => empty },
    "old",
  );
  const result = store.change(change);
  store.invalidate();
  expect(await result).toBe(false);
  expect(store.getSnapshot().data).toBeNull();
});

test("сбой записи сохраняет последний подтверждённый снимок", async () => {
  const store = createExtensionsStore(
    {
      extensions: async () => empty,
      changeExtension: async () => {
        throw new Error("session_busy");
      },
    },
    "id",
  );
  store.refresh();
  await Promise.resolve();
  expect(await store.change(change)).toBe(false);
  expect(store.getSnapshot().data).toEqual(empty);
  expect(store.getSnapshot().error).toBeTruthy();
  expect(store.getSnapshot().saving).toBe(false);
});
