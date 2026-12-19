import { expect, test } from "bun:test";
import { LunaClient, type Material, ServerError } from "@luna/client";

const item: Material = {
  sessionId: "s/1",
  id: crypto.randomUUID(),
  kind: "input",
  displayName: "trace.log",
  mediaType: "text/plain",
  byteSize: 4,
  createdAt: 1,
  status: "ready",
};
const headers = { "Content-Length": "4", "Content-Type": "application/octet-stream" };

test("preview validates metadata, size and ranges before fetch", async () => {
  let calls = 0;
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "test",
    async fetch() {
      calls++;
      return new Response("data", { headers });
    },
  });
  try {
    for (const change of [
      { id: "../" },
      { sessionId: ".." },
      { status: "processing" },
      { status: "failed", errorCode: "corrupt" },
      { mediaType: "text/html" },
      { mediaType: "image/svg+xml", kind: "result" },
      { mediaType: "image/png", byteSize: 5 * 1024 * 1024 + 1 },
      { mediaType: "application/octet-stream" },
      { byteSize: 0 },
      { byteSize: 1.5 },
      { byteSize: 25 * 1024 * 1024 + 1 },
      { kind: "result", byteSize: 100 * 1024 * 1024 + 1 },
    ] as const) {
      await expect(client.materialPreview({ ...item, ...change })).rejects.toThrow(ServerError);
    }
    for (const [start, length] of [
      [-1, 2],
      [0, 0],
      [0.25, 2],
      [NaN, 1],
      [2, 3],
      [0, Infinity],
    ] as const) {
      await expect(client.materialPreviewRange(item, start, length)).rejects.toThrow(ServerError);
    }
    const result = { ...item, kind: "result" as const, byteSize: 100 * 1024 * 1024 };
    await expect(client.materialPreviewRange(result, 0, 1024 * 1024 + 1)).rejects.toThrow(
      ServerError,
    );
    await expect(client.materialPreview(item, AbortSignal.abort())).rejects.toThrow(ServerError);
    expect(calls).toBe(0);
    const scan = {
      ...item,
      mediaType: "application/pdf",
      status: "failed",
      errorCode: "no_text",
    } as const;
    expect((await client.materialPreview(scan)).type).toBe("application/pdf");
    const log = { ...item, status: "failed", errorCode: "limit" } as const;
    expect(await (await client.materialPreview(log)).text()).toBe("data");
  } finally {
    await client.close();
  }
});

test("preview rejects wrong type, partial, truncated and oversized responses", async () => {
  for (const response of [
    new Response("data", { headers: { ...headers, "Content-Type": "text/html" } }),
    new Response("data", { headers: { ...headers, "Content-Length": "3" } }),
    new Response("data", { headers, status: 206 }),
    new Response("data", { headers: { ...headers, "Content-Range": "bytes 0-3/4" } }),
    new Response("bad", { headers }),
    new Response("extra", { headers }),
  ]) {
    const client = new LunaClient({
      baseUrl: "http://example.test",
      token: "t",
      fetch: async () => response,
    });
    try {
      await expect(client.materialPreview(item)).rejects.toThrow(ServerError);
    } finally {
      await client.close();
    }
  }
});

test("range checks status, interval and total and never follows redirects", async () => {
  const size = 100 * 1024 * 1024;
  const result = { ...item, kind: "result" as const, byteSize: size };
  const interval = `bytes 2-5/${size}`;
  let status = 206;
  let contentRange = interval;
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "t",
    async fetch(url, init) {
      expect(new URL(url).pathname).toBe(`/sessions/s%2F1/materials/${result.id}/content`);
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer t");
      expect(new Headers(init.headers).get("Range")).toBe("bytes=2-5");
      expect(init.redirect).toBe("error");
      return new Response("data", {
        headers: { ...headers, "Content-Range": contentRange },
        status,
      });
    },
  });
  try {
    expect(await (await client.materialPreviewRange(result, 2, 4)).text()).toBe("data");
    for (const invalid of ["bytes 2-5/8", `bytes 1-4/${size}`, ""]) {
      contentRange = invalid;
      await expect(client.materialPreviewRange(result, 2, 4)).rejects.toThrow(ServerError);
    }
    status = 200;
    contentRange = interval;
    await expect(client.materialPreviewRange(result, 2, 4)).rejects.toThrow(ServerError);
  } finally {
    await client.close();
  }
});

test("aborting while reading cancels the body stream", async () => {
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "t",
    async fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers },
      );
    },
  });
  try {
    const controller = new AbortController();
    const pending = client.materialPreview(item, controller.signal);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toThrow("AbortError");
    expect(cancelled).toBe(true);
  } finally {
    await client.close();
  }
});
