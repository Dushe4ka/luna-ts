import { expect, test } from "bun:test";
import type { PluginPage } from "@luna/protocol";
import { createPluginsStore } from "../src/plugins-store.ts";

test("old search is cancelled and cannot overwrite current page", async () => {
  const pending = Promise.withResolvers<PluginPage>();
  let first: AbortSignal | undefined;
  const p: PluginPage = { items: [], total: 0, mode: "local", sources: [] };
  const store = createPluginsStore(
    {
      listPlugins: async (_, q, s) => {
        if (!q?.query) {
          first = s;
          return pending.promise;
        }
        return p;
      },
    },
    "sess",
  );
  const initial = store.refresh();
  await store.search("два");
  expect(first?.aborted).toBe(true);
  pending.resolve({ ...p, total: 20 });
  await initial;
  expect(store.getSnapshot().page?.total).toBe(0);
  store.invalidate();
});
