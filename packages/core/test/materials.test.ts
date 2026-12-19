import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userMessage } from "@luna/protocol";
import { toAbsPath } from "../src/platform/paths.ts";
import { Session } from "../src/session.ts";
import { EventLog } from "../src/store/eventlog.ts";
import { initMaterialSchema } from "../src/store/materials.ts";

const input = { displayName: "a.txt", mediaType: "text/plain" };

async function* bytes(text: string) {
  yield new TextEncoder().encode(text);
}

test("fork owns the attachments referenced by its history after the parent is deleted", async () => {
  const directory = mkdtempSync(join(tmpdir(), "luna-materials-fork-"));
  const path = join(directory, "state.db");
  const log = new EventLog(path);
  try {
    const store = log.materialStore();
    const parent = Session.create(log, toAbsPath(directory));
    const upload = async (value: string) => {
      const item = await store.upload(
        parent.id,
        { ...input, requestId: crypto.randomUUID() },
        bytes(value),
      );
      store.finishExtraction(parent.id, item.id, [{ locator: "text", text: value }]);
      return item.id;
    };
    const submit = (id: string, turnId: string) => {
      const key = crypto.randomUUID();
      const materials = store.resolveAttachments(parent.id, [id]);
      store.reserveSubmission(parent.id, key, "fingerprint", [id], turnId);
      parent.appendSubmission(
        userMessage("question"),
        userMessage(`Attachment ${id}`),
        materials,
        () => store.acceptSubmission(parent.id, key, turnId),
      );
    };
    const accepted = await upload("accepted");
    submit(accepted, "turn");
    const cutoff = parent.records().at(-1)?.seq ?? 0;
    const draft = await upload("draft");
    const future = await upload("future");
    submit(future, "later");
    const child = parent.fork(cutoff);
    expect(store.isAcceptedInput(child.id, accepted)).toBe(true);
    expect(log.delete(parent.id)).toBe(true);
    const grandchild = child.fork();
    expect(log.delete(child.id)).toBe(true);
    expect(grandchild.records()[0]?.payload).toMatchObject({
      materials: [{ id: accepted, sessionId: grandchild.id }],
      model_message: userMessage(`Attachment ${accepted}`),
    });
    const reopened = new EventLog(path);
    try {
      const persisted = reopened.materialStore();
      persisted.recover();
      expect(persisted.list(grandchild.id)).toMatchObject({
        draft: [],
        inputs: [{ id: accepted, sessionId: grandchild.id }],
        results: [],
      });
      expect(persisted.isAcceptedInput(grandchild.id, accepted)).toBe(true);
      expect(await persisted.readIndex(grandchild.id, accepted)).toEqual([
        { locator: "text", text: "accepted" },
      ]);
      expect(await persisted.content(grandchild.id, accepted).file.text()).toBe("accepted");
      for (const excluded of [draft, future]) {
        expect(persisted.get(grandchild.id, excluded)).toBeNull();
      }
      expect(persisted.get(reopened.create(toAbsPath(directory)), accepted)).toBeNull();
      expect(reopened.delete(grandchild.id)).toBe(true);
      expect(readdirSync(`${path}.materials`)).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed fork rolls back its session and removes copied files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "luna-materials-fork-rollback-"));
  const path = join(directory, "state.db");
  const log = new EventLog(path);
  try {
    const store = log.materialStore();
    const parent = Session.create(log, toAbsPath(directory));
    const { id } = await store.upload(
      parent.id,
      { ...input, requestId: crypto.randomUUID() },
      bytes("accepted"),
    );
    store.finishExtraction(parent.id, id, [{ locator: "text", text: "accepted" }]);
    const key = crypto.randomUUID();
    const materials = store.resolveAttachments(parent.id, [id]);
    store.reserveSubmission(parent.id, key, "fingerprint", [id], "turn");
    const message = userMessage("question");
    parent.appendSubmission(message, message, materials, () =>
      store.acceptSubmission(parent.id, key, "turn"),
    );
    const root = `${path}.materials`;
    rmSync(join(root, `${id}.json`));
    expect(() => parent.fork()).toThrow(/ENOENT/);
    expect(log.list().map((session) => session.id)).toEqual([parent.id]);
    expect(readdirSync(root)).toEqual([`${id}.bin`]);
    expect(await store.content(parent.id, id).file.text()).toBe("accepted");
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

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

test("настройки чтения не меняют индекс черновика и откатываются вместе с принятием", async () => {
  const log = new EventLog(":memory:");
  try {
    const store = log.materialStore();
    const session = log.create(toAbsPath(process.cwd()));
    const { id } = await store.upload(
      session,
      { displayName: "data.csv", mediaType: "text/csv", requestId: crypto.randomUUID() },
      bytes("\ufeff🐈".padEnd(10000, "A")),
    );
    const index = [{ locator: "text", text: "auto" }];
    store.finishExtraction(session, id, index);
    const preview = await store.readIndex(session, id, { encoding: "utf-8", limit: 2 });
    expect(preview[0]?.text).toStartWith("🐈AA");
    expect(preview[0]?.text.length).toBeLessThan(20);
    expect(await store.readIndex(session, id)).toEqual(index);
    const key = crypto.randomUUID();
    store.reserveSubmission(session, key, "fingerprint", [id], "turn");
    expect(() =>
      log.transaction(() => {
        store.acceptSubmission(session, key, "turn", {
          [id]: { encoding: "utf-8", separator: ",", header: true },
        });
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    store.interruptSubmission(session, key, "turn");
    expect(await store.readIndex(session, id)).toEqual(index);
    expect(store.resolveAttachments(session, [id])).toHaveLength(1);
  } finally {
    log.close();
  }
});

test("выбор UTF-16LE учитывает BOM и границу пары суррогатов", async () => {
  const log = new EventLog(":memory:");
  try {
    const store = log.materialStore();
    const session = log.create(toAbsPath(process.cwd()));
    const text = "🐈".repeat(100);
    const { id } = await store.upload(
      session,
      {
        displayName: "data.tsv",
        mediaType: "text/tab-separated-values",
        requestId: crypto.randomUUID(),
      },
      (async function* () {
        yield Buffer.from(`\ufeff${text}`, "utf16le");
      })(),
    );
    store.finishExtraction(session, id, [{ locator: "text", text: "auto" }]);
    const [preview] = await store.readIndex(session, id, { encoding: "utf-16le", limit: 3 });
    expect(preview?.text).toStartWith("🐈".repeat(4));
    const key = crypto.randomUUID();
    store.reserveSubmission(session, key, "fingerprint", [id], "turn");
    store.acceptSubmission(session, key, "turn", {
      [id]: { encoding: "utf-16le", separator: "\t", header: false },
    });
    expect(await store.readIndex(session, id)).toEqual([{ locator: "text", text }]);
  } finally {
    log.close();
  }
});

test("старая БД сохраняет материалы без настройки кодировки", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE sessions(id TEXT PRIMARY KEY)");
    initMaterialSchema(db);
    db.run("ALTER TABLE materials DROP COLUMN readEncoding");
    db.run(`INSERT INTO materials(id, sessionId, kind, displayName, mediaType, byteSize, createdAt,
      updatedAt, status) VALUES ('old','s','input','old.csv','text/csv',4,1,1,'ready')`);
    initMaterialSchema(db);
    initMaterialSchema(db);
    expect(db.query("SELECT id, readEncoding FROM materials").all()).toEqual([
      { id: "old", readEncoding: null },
    ]);
  } finally {
    db.close();
  }
});
