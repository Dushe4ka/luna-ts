import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, toAbsPath } from "@luna/core";
import type { ProfileBinding } from "@luna/protocol";
import { displayBinding, readBinding } from "../src/profiles/binding.ts";

const saved: ProfileBinding = {
  version: 1,
  record: {
    ref: { scope: "user", id: crypto.randomUUID() },
    revision: crypto.randomUUID(),
    spec: {
      name: "Аудитор",
      instructions: "Частные инструкции",
      target: "inherit",
      capabilities: ["read"],
      components: [],
      delegates: [],
      plugins: [],
    },
  },
  reviewId: "a".repeat(64),
};

test("только отсутствие привязки означает обычный чат", () => {
  expect(readBinding({ kind: "fork" })).toBeNull();
  for (const leadProfile of [
    undefined,
    null,
    false,
    {},
    { ...saved, version: 99 },
    { ...saved, reviewId: "" },
    { ...saved, record: { ...saved.record, spec: {} } },
  ]) {
    expect(() => readBinding({ leadProfile })).toThrow("profile_invalid");
  }
});

test("журнал восстанавливает снимок после перезапуска без исходного шаблона", () => {
  const tmp = mkdtempSync(join(tmpdir(), "profile-binding-"));
  const path = join(tmp, "luna.db");
  let log = new EventLog(path);
  try {
    const id = log.create(toAbsPath(tmp), { meta: { kind: "fork", leadProfile: saved } });
    log.close();
    log = new EventLog(path);
    const restored = readBinding(log.info(id)?.meta ?? {});
    if (!restored) throw new Error("Потеряна привязка");
    expect(restored).toEqual(saved);
    expect(displayBinding(restored, []).status).toBe("removed");
  } finally {
    log.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("описание сохраняет исходную версию и скрывает инструкции при смене шаблона", () => {
  const { record, reviewId } = saved;
  const { ref, revision } = record;
  const description = { name: "Аудитор", ref, revision, reviewId };
  expect(displayBinding(saved, [record])).toEqual({ ...description, status: "ready" });
  const newer = {
    ref,
    revision: crypto.randomUUID(),
    spec: { ...record.spec, name: "Другое имя" },
  };
  expect(displayBinding(saved, [newer])).toEqual({ ...description, status: "changed" });
  expect(displayBinding(saved, [{ ...record, ref: { ...ref, scope: "project" } }])).toEqual({
    ...description,
    status: "removed",
  });
});

test("портрет берётся из снимка, даже если профиль изменён или удалён", () => {
  const { record } = saved;
  const snapshot = { ...saved, record: { ...record, spec: { ...record.spec, avatar: 0 } } };
  const newer = { ...record, revision: "new", spec: { ...record.spec, avatar: 5 } };
  expect(displayBinding(snapshot, [newer]).avatar).toBe(0);
  expect(displayBinding(snapshot, []).avatar).toBe(0);
  expect(displayBinding(saved, [newer])).not.toHaveProperty("avatar");
});
