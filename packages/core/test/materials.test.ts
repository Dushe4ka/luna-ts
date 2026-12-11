import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toAbsPath } from "../src/platform/paths.ts";
import { EventLog } from "../src/store/eventlog.ts";

const input = { displayName: "a.txt", mediaType: "text/plain" };

async function* bytes(text: string) {
  yield new TextEncoder().encode(text);
}

test("reserves actual bytes against concurrent uploads and releases a failed write", async () => {
  const log = new EventLog(":memory:");
  try {
    const materials = log.materialStore({ quota: 5 });
    const session = log.create(toAbsPath(process.cwd()));
    const outcomes = await Promise.allSettled([
      materials.upload(session, { ...input, requestId: crypto.randomUUID() }, bytes("1234")),
      materials.upload(session, { ...input, requestId: crypto.randomUUID() }, bytes("5678")),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes).toContainEqual(
      expect.objectContaining({
        status: "rejected",
        reason: expect.objectContaining({ status: 413 }),
      }),
    );
    expect(materials.list(session).draft).toHaveLength(1);
  } finally {
    log.close();
  }
});

test("acceptance and user record roll back together", async () => {
  const log = new EventLog(":memory:");
  try {
    const materials = log.materialStore();
    const session = log.create(toAbsPath(process.cwd()));
    const material = await materials.upload(
      session,
      { ...input, requestId: crypto.randomUUID() },
      bytes("hi"),
    );
    materials.finishExtraction(session, material.id, [{ locator: "text", text: "hi" }]);
    const key = crypto.randomUUID();
    materials.reserveSubmission(session, key, "fingerprint", [material.id], "turn");
    expect(() =>
      log.transaction(() => {
        log.append(session, "user", {});
        materials.acceptSubmission(session, key, "turn");
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(log.records(session)).toEqual([]);
    expect(materials.getSubmission(session, key)?.status).toBe("reserved");
    expect(materials.list(session).inputs).toEqual([]);
  } finally {
    log.close();
  }
});

test("a failed write releases quota and the upload key", async () => {
  const log = new EventLog(":memory:");
  try {
    const materials = log.materialStore({ quota: 4 });
    const session = log.create(toAbsPath(process.cwd()));
    const metadata = { ...input, requestId: crypto.randomUUID() };
    async function* failAfterPartialWrite() {
      yield new Uint8Array(4);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    await expect(
      materials.upload(session, metadata, failAfterPartialWrite()),
    ).rejects.toMatchObject({
      code: "storage_error",
    });
    expect(materials.list(session).draft).toEqual([]);
    const uploaded = await materials.upload(session, metadata, bytes("1234"));
    expect(uploaded.byteSize).toBe(4);
  } finally {
    log.close();
  }
});

test("session deletion during a write leaves no row or private file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "luna-materials-test-"));
  const path = join(directory, "state.db");
  const log = new EventLog(path);
  try {
    const materials = log.materialStore();
    const session = log.create(toAbsPath(directory));
    async function* deletedDuringWrite() {
      yield new Uint8Array(1);
      expect(log.delete(session)).toBe(true);
      yield new Uint8Array(1);
    }
    await expect(
      materials.upload(session, { ...input, requestId: crypto.randomUUID() }, deletedDuringWrite()),
    ).rejects.toMatchObject({ status: 404 });
    expect(materials.list(session).draft).toEqual([]);
    expect(readdirSync(`${path}.materials`)).toEqual([]);
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup removes files orphaned after rename and marks interrupted processing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "luna-materials-recover-"));
  const path = join(directory, "state.db");
  const root = `${path}.materials`;
  const log = new EventLog(path);
  try {
    const session = log.create(toAbsPath(directory));
    const store = log.materialStore();
    const uploaded = await store.upload(
      session,
      { ...input, requestId: crypto.randomUUID() },
      bytes("saved"),
    );
    const key = crypto.randomUUID();
    store.reserveSubmission(session, key, "fingerprint", [], "turn");
    const orphanId = crypto.randomUUID();
    const db = new Database(path);
    try {
      db.run(
        `INSERT INTO materials(id, sessionId, kind, displayName, mediaType,
        byteSize, createdAt, updatedAt, status) VALUES (?, ?, 'input', 'a', 'text/plain', 3, 0, 0, 'writing')`,
        [orphanId, session],
      );
      writeFileSync(join(root, `${orphanId}.bin`), "old");
      writeFileSync(join(root, `${crypto.randomUUID()}.part`), "partial");
    } finally {
      db.close();
    }
    const reopened = new EventLog(path);
    try {
      const recovered = reopened.materialStore();
      recovered.recover();
      expect(readdirSync(root)).toEqual([`${uploaded.id}.bin`]);
      expect(recovered.get(session, uploaded.id)).toMatchObject({
        status: "failed",
        errorCode: "interrupted",
      });
      expect(new TextDecoder().decode(await recovered.readBytes(session, uploaded.id))).toBe(
        "saved",
      );
      expect(recovered.getSubmission(session, key)).toEqual({
        status: "interrupted",
        turnId: "turn",
      });
      expect(recovered.reserveSubmission(session, key, "fingerprint", [], "retry").created).toBe(
        true,
      );
    } finally {
      reopened.close();
    }
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("expiration preserves accepted inputs, result snapshots and the original files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "luna-materials-expire-"));
  const path = join(directory, "state.db");
  const original = join(directory, "result.txt");
  const log = new EventLog(path);
  try {
    const session = log.create(toAbsPath(directory));
    const store = log.materialStore();
    const upload = (text: string) =>
      store.upload(session, { ...input, requestId: crypto.randomUUID() }, bytes(text));
    const draft = await upload("draft");
    const accepted = await upload("bound");
    store.finishExtraction(session, draft.id, [{ locator: "text", text: "draft" }]);
    store.finishExtraction(session, accepted.id, [{ locator: "text", text: "bound" }]);
    const key = crypto.randomUUID();
    store.reserveSubmission(session, key, "fingerprint", [accepted.id], "turn");
    store.acceptSubmission(session, key, "turn");
    writeFileSync(original, "original");
    const result = await store.publishResult(
      session,
      { ...input, turnId: "turn" },
      Bun.file(original).stream(),
    );
    writeFileSync(original, "edited");
    const db = new Database(path);
    try {
      db.run("UPDATE materials SET updatedAt = 0");
    } finally {
      db.close();
    }
    store.expireDrafts();
    expect(store.list(session).draft).toEqual([]);
    expect(store.list(session).inputs.map(({ id }) => id)).toEqual([accepted.id]);
    expect(store.list(session).results.map(({ id }) => id)).toEqual([result.id]);
    expect(new TextDecoder().decode(await store.readBytes(session, result.id))).toBe("original");
    expect(await Bun.file(original).text()).toBe("edited");
    expect(log.delete(session)).toBe(true);
    expect(readdirSync(`${path}.materials`)).toEqual([]);
    expect(await Bun.file(original).text()).toBe("edited");
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
