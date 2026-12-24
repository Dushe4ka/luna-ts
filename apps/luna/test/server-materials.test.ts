import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { LunaClient } from "@luna/client";
import { DOCUMENT_LIMIT, IMAGE_LIMIT, toAbsPath } from "@luna/core";
import { Material, MaterialList } from "@luna/protocol";
import { type CreateAppOptions, createApp, shutdown } from "../src/server/app.ts";
import { makeEnv, serve } from "./support/server.ts";

function setup(materialExtractor?: CreateAppOptions["materialExtractor"]) {
  const { tmp, env } = makeEnv();
  const app = createApp({
    token: "t",
    ...(materialExtractor ? { materialExtractor } : {}),
    env,
    trustCheck: (path) => path === toAbsPath(tmp),
    build: async () => {
      throw new Error("materials must not build a provider");
    },
  });
  const id = app.state.log.create(toAbsPath(tmp));
  return { tmp, app, id, path: `/sessions/${id}/materials` };
}

const auth = { authorization: "Bearer t" };
const query = (key: string = crypto.randomUUID(), name = "пример.txt") =>
  new URLSearchParams({ requestId: key, name }).toString();

test("uploads once, extracts, downloads original bytes, and isolates sessions", async () => {
  const { app, tmp, path } = setup();
  const http = serve(app);
  try {
    const params = query();
    const upload = () => http.fetch(`${path}?${params}`, { method: "POST", body: "привет\n" });
    expect(
      (await app.request(`${path}?${params}`, { method: "POST", body: "привет" })).status,
    ).toBe(401);
    const response = await upload();
    expect(response.status).toBe(202);
    const item = Material.parse(await response.json());
    expect(item.status).toBe("processing");
    expect(Material.parse(await (await upload()).json()).id).toBe(item.id);
    expect(
      (await http.fetch(`${path}?${params}`, { method: "POST", body: "другие байты" })).status,
    ).toBe(409);
    const url = `${path}/${item.id}`;
    let status = item.status;
    for (let i = 0; i < 200 && status === "processing"; i++) {
      await Bun.sleep(15);
      status = Material.parse(await (await http.fetch(url)).json()).status;
    }
    expect(status).toBe("ready");
    const download = await http.fetch(`${url}/content`);
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(await download.text()).toBe("привет\n");
    const other = app.state.log.create(toAbsPath(tmp), { meta: { kind: "personal" } });
    expect((await http.fetch(`/sessions/${other}/materials/${item.id}/content`)).status).toBe(404);
    const untrusted = app.state.log.create(toAbsPath(`${tmp}/elsewhere`));
    expect((await http.fetch(`/sessions/${untrusted}/materials`)).status).toBe(403);
    expect((await http.fetch(url, { method: "DELETE" })).status).toBe(204);
    expect(MaterialList.parse(await (await http.fetch(path)).json()).draft).toEqual([]);
  } finally {
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function awaitExtraction(client: LunaClient, material: Material) {
  let current = material;
  for (let i = 0; i < 200 && current.status === "processing"; i++) {
    await Bun.sleep(15);
    current = await client.getMaterial(material.sessionId, material.id);
  }
  return current;
}

test("large logs remain readable by range after the index limit without entering a message", async () => {
  const { app, tmp, id } = setup();
  const http = serve(app);
  const client = new LunaClient({ baseUrl: http.base, token: "t" });
  try {
    const file = new File(["x".repeat(2_000_000), "END"], "large.log");
    const input = await awaitExtraction(
      client,
      await client.uploadMaterial(id, file, crypto.randomUUID()),
    );
    expect(input).toMatchObject({ status: "failed", errorCode: "limit" });
    expect(() => app.state.materials.resolveAttachments(id, [input.id])).toThrow(
      "material_not_ready",
    );
    const tail = await client.materialPreviewRange(input, file.size - 3, 3);
    expect(await tail.text()).toBe("END");
  } finally {
    await client.close();
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("LOG, TSV and HTML inputs keep original bytes and are indexed as inert text", async () => {
  const { app, tmp, id } = setup();
  const http = serve(app);
  const client = new LunaClient({ baseUrl: http.base, token: "t" });
  try {
    for (const [name, mediaType] of [
      ["trace.LOG", "text/plain"],
      ["заметки.MARKDOWN", "text/markdown"],
      ["list.tsv", "text/tab-separated-values"],
      ["page.html", "text/plain"],
      ["page.HTM", "text/plain"],
    ] as const) {
      const text = "Луна\t<script>throw 1</script>\r\n";
      const bytes = Buffer.from(`\ufeff${text}`, "utf16le");
      const file = new File([bytes], name, { type: "text/html" });
      const input = await awaitExtraction(
        client,
        await client.uploadMaterial(id, file, crypto.randomUUID()),
      );
      expect(input.mediaType).toBe(mediaType);
      expect(input.status).toBe("ready");
      expect(await app.state.materials.readIndex(id, input.id)).toEqual([
        { locator: name === "list.tsv" ? "tsv:utf-16le" : "text", text },
      ]);
      const blob = await client.materialPreview(input);
      expect(blob.type.split(";", 1)[0]).toBe(mediaType);
      expect(Buffer.from(await blob.arrayBuffer())).toEqual(bytes);
    }
  } finally {
    await client.close();
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("published results support authenticated, exact single byte ranges only in their session", async () => {
  const { app, tmp, id, path } = setup();
  const http = serve(app);
  const client = new LunaClient({ baseUrl: http.base, token: "t" });
  try {
    const text = `${"A".repeat(1024 * 1024)}<script>Луна</script>`;
    const bytes = Buffer.from(text);
    await app.state.materials.publishResult(
      id,
      { displayName: "page.html", mediaType: "text/html", turnId: "turn" },
      new Blob([bytes]).stream(),
    );
    const [result] = (await client.listMaterials(id)).results;
    if (!result) throw new Error("missing result");
    const blob = await client.materialPreview(result);
    expect(blob.type.split(";", 1)[0]).toBe("text/plain");
    expect(await blob.text()).toBe(text);
    const tail = await client.materialPreviewRange(result, bytes.length - 11, 11);
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(bytes.subarray(-11));
    const url = `${path}/${result.id}/content`;
    expect((await app.request(url, { headers: { Range: "bytes=0-1" } })).status).toBe(401);
    const first = await http.fetch(url, { headers: { Range: "bytes=0-0" } });
    expect(first.status).toBe(206);
    expect(first.headers.get("content-disposition")).toStartWith("attachment;");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await first.text()).toBe("A");
    for (const range of [
      "bytes=-4",
      "bytes=4-",
      "bytes=1-0",
      "bytes=1-2,4-5",
      "bytes=0-1048576",
      `bytes=1-${bytes.length}`,
    ]) {
      const invalid = await http.fetch(url, { headers: { Range: range } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
    }
    const other = app.state.log.create(toAbsPath(tmp));
    await expect(
      client.materialPreviewRange({ ...result, sessionId: other }, 0, 1),
    ).rejects.toMatchObject({ status: 404 });
    const untrusted = app.state.log.create(toAbsPath(`${tmp}/elsewhere`));
    await expect(client.materialPreview({ ...result, sessionId: untrusted })).rejects.toMatchObject(
      { status: 403 },
    );
  } finally {
    await client.close();
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("rejects a short, empty or unsupported upload without keeping a draft", async () => {
  const { app, tmp, path } = setup();
  try {
    const request = (body: string, headers: Record<string, string> = auth, params = query()) =>
      app.request(`${path}?${params}`, { method: "POST", body, headers });
    expect((await request("partial", { ...auth, "content-length": "50" })).status).toBe(400);
    expect((await request("")).status).toBe(400);
    expect((await request("hello", auth, query(crypto.randomUUID(), "a.exe"))).status).toBe(415);
    expect(
      MaterialList.parse(await (await app.request(path, { headers: auth })).json()).draft,
    ).toEqual([]);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("deleting a processing draft aborts its extraction", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const { app, tmp, path } = setup(async (_path, _mediaType, signal) => {
    started.resolve(signal);
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return [];
  });
  try {
    const response = await app.request(`${path}?${query()}`, {
      headers: auth,
      method: "POST",
      body: "text",
    });
    const item = Material.parse(await response.json());
    expect(item.status).toBe("processing");
    const signal = await started.promise;
    const url = `${path}/${item.id}`;
    expect((await app.request(url, { method: "DELETE", headers: auth })).status).toBe(204);
    expect(signal.aborted).toBe(true);
    expect((await app.request(url, { headers: auth })).status).toBe(404);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cancels a saved upload without its response and rejects a replay", async () => {
  const { app, tmp, path } = setup(async () => []);
  const http = serve(app);
  try {
    const requestId = crypto.randomUUID();
    const upload = (url = path) =>
      http.fetch(`${url}?${query(requestId)}`, { method: "POST", body: "text" });
    expect((await upload()).status).toBe(202); // The client never learns the material ID.
    const cancel = () => http.fetch(`${path}?requestId=${requestId}`, { method: "DELETE" });
    expect((await cancel()).status).toBe(204);
    expect((await cancel()).status).toBe(204);
    const replay = await upload();
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "upload_cancelled" });
    expect(MaterialList.parse(await (await http.fetch(path)).json()).draft).toEqual([]);
    const other = app.state.log.create(toAbsPath(tmp));
    expect((await upload(`/sessions/${other}/materials`)).status).toBe(202);
  } finally {
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cancels before upload and protects reserved or accepted inputs", async () => {
  const { app, tmp, id, path } = setup(async () => []);
  try {
    const cancel = (requestId: string) =>
      app.request(`${path}?requestId=${requestId}`, { method: "DELETE", headers: auth });
    const upload = (requestId: string) =>
      app.request(`${path}?${query(requestId)}`, { method: "POST", body: "text", headers: auth });
    expect((await cancel("invalid")).status).toBe(400);
    const early = crypto.randomUUID();
    expect((await cancel(early.toUpperCase())).status).toBe(204);
    const rejected = await upload(early);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ error: "upload_cancelled" });

    const requestId = crypto.randomUUID();
    const { id: materialId } = Material.parse(await (await upload(requestId)).json());
    app.state.materials.finishExtraction(id, materialId, []);
    const key = crypto.randomUUID();
    app.state.materials.reserveSubmission(id, key, "fingerprint", [materialId], "turn");
    expect(await (await cancel(requestId)).json()).toEqual({ error: "material_bound" });
    app.state.materials.acceptSubmission(id, key, "turn");
    expect(await (await cancel(requestId)).json()).toEqual({ error: "material_bound" });
    expect((await upload(requestId)).status).toBe(202);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("request cancellation stops an active upload and its concurrent replay", async () => {
  const { app, tmp, path } = setup(async () => []);
  const reading = Promise.withResolvers<void>();
  try {
    const requestId = crypto.randomUUID();
    const url = `${path}?${query(requestId)}`;
    const upload = (body: string | ReadableStream<Uint8Array>) =>
      app.request(url, { headers: auth, method: "POST", body });
    const first = upload(
      new ReadableStream({ pull: () => reading.resolve() }, { highWaterMark: 0 }),
    );
    await reading.promise;
    const second = upload("replay");
    const cancel = await app.request(`${path}?requestId=${requestId}`, {
      headers: auth,
      method: "DELETE",
    });
    expect(cancel.status).toBe(204);
    for (const response of await Promise.all([first, second, upload("late")])) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "upload_cancelled" });
    }
    expect(
      MaterialList.parse(await (await app.request(path, { headers: auth })).json()).draft,
    ).toEqual([]);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

function streamBytes(sizes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const size = sizes.shift();
      if (size === undefined) controller.close();
      else controller.enqueue(new Uint8Array(size));
    },
  });
}

test("applies streaming upload limits at the actual HTTP boundary", async () => {
  const { app, tmp, path } = setup(async () => []);
  const http = serve(app);
  try {
    const doc = await http.fetch(`${path}?${query()}`, {
      method: "POST",
      body: streamBytes(Array.from({ length: 25 }, () => DOCUMENT_LIMIT / 25)),
    });
    expect(doc.status).toBe(202);
    expect(Material.parse(await doc.json()).byteSize).toBe(DOCUMENT_LIMIT);
    const image = await http.fetch(`${path}?${query(crypto.randomUUID(), "a.png")}`, {
      method: "POST",
      body: streamBytes([IMAGE_LIMIT, 1]),
    });
    expect(image.status).toBe(413);
    await image.text();
    const credentials = await http.fetch("/credentials", {
      method: "POST",
      body: streamBytes([8 * 1024, 1]),
      headers: { "content-type": "application/json" },
    });
    expect(credentials.status).toBe(413);
    await credentials.text();
  } finally {
    await http.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleans up after a body stream disconnect", async () => {
  const { app, tmp, path } = setup(async () => []);
  try {
    const params = query();
    const response = await app.request(`${path}?${params}`, {
      method: "POST",
      headers: auth,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        pull(controller) {
          controller.error(new Error("connection closed"));
        },
      }),
    });
    expect(response.status).toBe(400);
    const retry = await app.request(`${path}?${params}`, {
      method: "POST",
      headers: auth,
      body: "retry",
    });
    expect(retry.status).toBe(202);
    const list = MaterialList.parse(await (await app.request(path, { headers: auth })).json());
    expect(list.draft).toHaveLength(1);
    expect(list.draft[0]?.byteSize).toBe(5);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("reads submission status only within its own trusted session", async () => {
  const { app, tmp, id } = setup();
  try {
    const key = crypto.randomUUID();
    const url = `/sessions/${id}/submissions/${key}`;
    const get = (path = url) => app.request(path, { headers: auth });
    expect((await get()).status).toBe(404);
    app.state.materials.reserveSubmission(id, key, "fingerprint", [], "turn");
    expect(await (await get()).json()).toEqual({ status: "reserved", turnId: "turn" });
    app.state.materials.acceptSubmission(id, key, "turn");
    expect(await (await get()).json()).toEqual({ status: "accepted", turnId: "turn" });
    const neighbor = app.state.log.create(toAbsPath(tmp));
    expect((await get(`/sessions/${neighbor}/submissions/${key}`)).status).toBe(404);
  } finally {
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true });
  }
});
