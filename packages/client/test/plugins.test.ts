import { expect, test } from "bun:test";
import { LunaClient } from "../src/client.ts";

test("plugin requests bind session, query, revision and validate replies", async () => {
  const paths: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "test",
    async fetch(url) {
      paths.push(url);
      return Response.json({ items: [], next: 8, total: 11, mode: "local", sources: [] });
    },
  });
  expect((await client.listPlugins("x y", { query: "A&B", limit: 8 })).next).toBe(8);
  expect(paths[0]).toContain("x%20y/plugins?");
  expect(new URL(paths[0] ?? "").searchParams.get("query")).toBe("A&B");
  await expect(
    client.applyPlugin("abc", { action: "remove", id: "pkg:1", expectedRevision: "r" }),
  ).rejects.toThrow();
  expect(paths[1]).toEndWith("/plugins/apply");
});
