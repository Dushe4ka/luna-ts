import { expect, test } from "bun:test";
import type { AgentActivity } from "@luna/protocol";
import { createActivityStore } from "../src/activity-store.ts";

test("старый GET не перезаписывает ответ stop, двойной клик не повторяет POST", async () => {
  const get = Promise.withResolvers<AgentActivity>();
  const post = Promise.withResolvers<AgentActivity>();
  let count = 0;
  const store = createActivityStore(
    {
      agentActivity: () => get.promise,
      stopAgent: () => {
        count++;
        return post.promise;
      },
    },
    "a",
  );
  try {
    const first = store.refresh();
    const stop = store.stop("r");
    expect(await store.stop("r")).toBe(false);
    expect(store.getSnapshot().stopping.has("r")).toBe(true);
    post.resolve({ maxParallel: 2, runs: [] });
    expect(await stop).toBe(true);
    get.resolve({ maxParallel: 1, runs: [] });
    await first;
    expect(store.getSnapshot().data?.maxParallel).toBe(2);
    expect(count).toBe(1);
  } finally {
    store.dispose();
  }
});

test("закрытая сессия игнорирует запоздалый ответ", async () => {
  const read = async () => ({ runs: [], maxParallel: 1 });
  const store = createActivityStore({ agentActivity: read, stopAgent: read }, "a");
  const p = store.refresh();
  store.dispose();
  await p;
  expect(store.getSnapshot().data).toBeNull();
});
