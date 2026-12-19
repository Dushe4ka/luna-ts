import { expect, test } from "bun:test";
import { LunaClient, ServerError } from "@luna/client";

test("Canvas отклоняет повреждённые ответы и не отправляет неверные операции", async () => {
  let calls = 0;
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async () => {
      calls++;
      return Response.json({ canvases: [{}], versions: [{ version: 1, content: "x" }] });
    },
  });
  try {
    await expect(client.canvasHistory("s", "..")).rejects.toThrow(ServerError);
    await expect(
      client.canvasAction("s", {
        kind: "review",
        id: "doc",
        version: 1,
        ids: ["a", "b"],
        text: "x",
        accept: true,
      }),
    ).rejects.toThrow(ServerError);
    expect(calls).toBe(0);
    await expect(client.canvases("s")).rejects.toThrow(ServerError);
    await expect(client.canvasHistory("s", "doc")).rejects.toThrow(ServerError);
    await expect(
      client.canvasAction("s", {
        kind: "create",
        title: "Заметка",
        format: "code",
        content: "",
      }),
    ).rejects.toThrow(ServerError);
    expect(calls).toBe(3);
  } finally {
    await client.close();
  }
});

test("версия и метаданные проверяются до отправки и после получения", async () => {
  let calls = 0;
  let payload: unknown;
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async () => {
      calls++;
      return Response.json(payload);
    },
  });
  try {
    await expect(client.canvasVersions("s", "..")).rejects.toThrow(ServerError);
    for (const n of [0, 1.5, -1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(client.canvasVersion("s", "d", n)).rejects.toThrow(ServerError);
    }
    const cancelled = AbortSignal.abort();
    await expect(client.canvasVersions("s", "d", cancelled)).rejects.toThrow();
    await expect(client.canvasVersion("s", "d", 1, cancelled)).rejects.toThrow();
    expect(calls).toBe(0);
    const version = { version: 1, createdAt: 0, content: "текст" };
    const first = { version: 1, createdAt: 0 };
    for (const versions of [
      [],
      [version],
      [{ version: 1 }],
      [{ version: 0, createdAt: 0 }],
      [first, first],
      [first, { version: 2, createdAt: 0 }],
      [{ ...first, createdAt: Number.MAX_SAFE_INTEGER }],
    ]) {
      payload = { versions };
      await expect(client.canvasVersions("s", "d")).rejects.toThrow(ServerError);
    }
    payload = version;
    await expect(client.canvasVersion("s", "d", 2)).rejects.toThrow(ServerError);
    payload = { version: 1, createdAt: 0 };
    await expect(client.canvasVersion("s", "d", 1)).rejects.toThrow(ServerError);
  } finally {
    await client.close();
  }
});

test("список холстов переиспользует объекты, поддерживает полный ответ и не отправляет текст", async () => {
  const first = {
    id: "a",
    version: 1,
    content: "Секрет",
    title: "План",
    format: "text" as const,
    changes: [],
  };
  const second = { ...first, id: "b" };
  const known = Object.freeze([first, second]);
  const ref = { id: first.id, version: 1 };
  let response: unknown[] = [first, second];
  const urls: URL[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (url) => {
      urls.push(new URL(url));
      return Response.json({ canvases: response });
    },
  });
  try {
    expect(await client.canvases("s")).toEqual([...known]);
    expect(await client.canvases("s", [])).toEqual([...known]);
    expect(urls.map((u) => u.search)).toEqual(["", ""]);
    const full = await client.canvases("s", known);
    expect(full[0]).toBe(first);
    expect(full[1]).toBe(second);
    expect(JSON.parse(urls[2]?.searchParams.get("known") ?? "null")).toEqual([
      ref,
      { id: "b", version: 1 },
    ]);
    response = [ref];
    const reduced = await client.canvases("s", known);
    expect(reduced).toHaveLength(1);
    expect(reduced[0]).toBe(first);
    for (const invalid of [
      [ref, ref],
      [{ ...ref, id: "unknown" }],
      [{ ...ref, version: 2 }],
      [{ ...ref, content: "подмена" }],
    ]) {
      response = invalid;
      await expect(client.canvases("s", known)).rejects.toThrow(ServerError);
    }
    response = [ref];
    await expect(client.canvases("s")).rejects.toThrow(ServerError);
    const calls = urls.length;
    await expect(client.canvases("s", [first, first])).rejects.toThrow(ServerError);
    await expect(client.canvases("s", [{ ...first, id: "bad:id" }])).rejects.toThrow(ServerError);
    await expect(client.canvases("s", known, AbortSignal.abort())).rejects.toThrow();
    await expect(client.canvases("s", undefined, AbortSignal.abort())).rejects.toThrow();
    expect(urls.length).toBe(calls);
  } finally {
    await client.close();
  }
});

test("отмена инкрементального GET доходит до fetch", async () => {
  const gate = Promise.withResolvers<Response>();
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "t",
    fetch: async (_url, init) => {
      init?.signal?.addEventListener("abort", () => gate.reject(init.signal?.reason), {
        once: true,
      });
      return gate.promise;
    },
  });
  try {
    const controller = new AbortController();
    const pending = client.canvases(
      "s",
      [{ id: "a", version: 1, content: "x", title: "План", format: "text", changes: [] }],
      controller.signal,
    );
    controller.abort();
    gate.resolve(Response.json({ canvases: [] }));
    await expect(pending).rejects.toThrow(ServerError);
  } finally {
    await client.close();
  }
});
