import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { userConfigDir } from "@luna/core";
import type { ProfileSpec } from "@luna/protocol";
import { ProfileStore } from "../src/profiles/store.ts";

const spec: ProfileSpec = {
  name: "Сверка",
  instructions: "Укажи строки отчёта.",
  target: "inherit",
  capabilities: ["read"],
  components: [
    { scope: "user", kind: "mcp", name: "reports" },
    { scope: "project", kind: "mcp", name: "reports" },
    { scope: "builtin", kind: "skill", name: "tables" },
  ],
  plugins: [],
  delegates: [],
};

let tmp: string;
let root: string;
let other: string;
let env: Record<string, string>;
let path: string;
let store: ProfileStore;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "Luna profiles "));
  root = join(tmp, "Проект 1");
  other = join(tmp, "Проект 2");
  mkdirSync(root);
  mkdirSync(other);
  env = { HOME: tmp, XDG_CONFIG_HOME: join(tmp, "local config") };
  path = join(userConfigDir(env), "profiles.json");
  store = new ProfileStore(env);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("два проекта и личное пространство разграничены даже при совпадении имён", () => {
  const presets = store.list(null);
  expect(presets.map((p) => p.ref.id)).toEqual(["main", "analyst", "developer", "reviewer"]);
  expect(existsSync(path)).toBe(false);
  const user = store.save(null, "user", spec);
  const local = store.save(root, "project", spec);
  const second = store.save(other, "project", spec);
  expect(local.ref.id).not.toBe(user.ref.id);
  expect(local.ref.id).not.toBe(second.ref.id);
  const reopened = new ProfileStore(env);
  expect(reopened.list(root)).toEqual([...presets, user, local]);
  expect(reopened.list(other)).toEqual([...presets, user, second]);
  expect(reopened.list(null)).toEqual([...presets, user]);
  expect(user.spec.components).toEqual(spec.components);
  expect(readdirSync(root)).toEqual([]);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("два редактора не затирают изменения и не восстанавливают удалённую версию", () => {
  const otherEditor = new ProfileStore(env);
  const first = store.save(root, "project", spec);
  const previous = { id: first.ref.id, revision: first.revision };
  const updated = otherEditor.save(root, "project", { ...spec, name: "Новое имя" }, previous);
  expect(updated.ref).toEqual(first.ref);
  expect(updated.revision).not.toBe(first.revision);
  const bytes = readFileSync(path);
  expect(() => store.save(root, "project", spec, previous)).toThrow("profile_conflict");
  expect(() => store.remove(root, first.ref, first.revision)).toThrow("profile_conflict");
  expect(readFileSync(path)).toEqual(bytes);
  expect(store.list(root)).toContainEqual(updated);
  store.remove(root, updated.ref, updated.revision);
  expect(otherEditor.list(root)).not.toContainEqual(updated);
  expect(() => otherEditor.save(root, "project", spec, previous)).toThrow("profile_conflict");
});

test("запись требует допустимой области, подходящего проекта и валидной спецификации", () => {
  const main = store.list(null)[0];
  if (!main) throw new Error("Нет встроенного профиля");
  expect(() => store.remove(null, main.ref, main.revision)).toThrow("profile_invalid");
  expect(() => store.save(null, "builtin" as "user", spec)).toThrow("profile_invalid");
  expect(() => store.save(null, "project", spec)).toThrow("profile_invalid");
  expect(() => store.save(".", "project", spec)).toThrow("profile_invalid");
  expect(() => store.save(null, "user", { ...spec, name: "" })).toThrow("profile_invalid");
  expect(existsSync(path)).toBe(false);
  const local = store.save(root, "project", spec);
  const previous = { id: local.ref.id, revision: local.revision };
  expect(() => store.save(other, "project", spec, previous)).toThrow("profile_conflict");
  expect(() => store.save(root, "user", spec, previous)).toThrow("profile_conflict");
  expect(() => store.remove(other, local.ref, local.revision)).toThrow("profile_conflict");
  expect(() => store.remove(null, local.ref, local.revision)).toThrow("profile_invalid");
  expect(store.list(root)).toContainEqual(local);
});

test("канонический корень объединяет ссылки на один проект", () => {
  const alias = join(tmp, "alias");
  symlinkSync(root, alias, "junction");
  const local = store.save(alias, "project", spec);
  expect(store.list(root)).toContainEqual(local);
  store.remove(root, local.ref, local.revision);
  expect(store.list(alias)).not.toContainEqual(local);
});

test("повреждённый каталог нельзя перезаписать или принять за пустой", () => {
  const user = store.save(null, "user", spec);
  const json = readFileSync(path, "utf8");
  for (const invalid of [
    "{",
    "null",
    '{"version":99}',
    json.replace('"user"', '"builtin"'),
    json.replace("Сверка", ""),
  ]) {
    writeFileSync(path, invalid);
    expect(() => store.list(null)).toThrow("profile_invalid");
    expect(() => store.save(null, "user", spec)).toThrow("profile_invalid");
    expect(() => store.remove(null, user.ref, user.revision)).toThrow("profile_invalid");
    expect(readFileSync(path, "utf8")).toBe(invalid);
  }
});

test.skipIf(process.platform === "win32")(
  "ссылка вместо файла не раскрывает и не меняет цель",
  () => {
    const user = store.save(null, "user", spec);
    const target = join(tmp, "other.json");
    renameSync(path, target);
    const bytes = readFileSync(target);
    symlinkSync(target, path);
    expect(() => store.list(null)).toThrow("profile_invalid");
    expect(() => store.remove(null, user.ref, user.revision)).toThrow("profile_invalid");
    expect(readFileSync(target)).toEqual(bytes);
    rmSync(target);
    expect(() => store.save(null, "user", spec)).toThrow("profile_invalid");
    expect(existsSync(target)).toBe(false);
  },
);

test("ссылка вместо каталога Luna не перенаправляет запись в проект", () => {
  mkdirSync(dirname(dirname(path)), { recursive: true });
  symlinkSync(root, dirname(path), "junction");
  expect(() => store.save(null, "user", spec)).toThrow("profile_invalid");
  expect(readdirSync(root)).toEqual([]);
});

test("ошибка UTF-8 внутри инструкции не приводит к тихой порче данных при записи", () => {
  store.save(null, "user", { ...spec, instructions: "invalid-utf8" });
  const bytes = readFileSync(path);
  const start = bytes.indexOf("invalid-utf8");
  expect(start).toBeGreaterThan(0);
  bytes[start] = 0xff;
  writeFileSync(path, bytes);
  expect(() => store.save(null, "user", spec)).toThrow("profile_invalid");
  expect(readFileSync(path)).toEqual(bytes);
});

test("файл не может служить корнем проекта", () => {
  const file = join(tmp, "file");
  writeFileSync(file, "");
  expect(() => store.save(file, "project", spec)).toThrow("profile_invalid");
  expect(existsSync(path)).toBe(false);
});

test("профили с портретами и без них переживают повторное открытие и изменение ссылок", () => {
  const legacy = store.save(null, "user", spec);
  const added = store.save(root, "project", { ...spec, avatar: 6 });
  const reopened = new ProfileStore(env);
  expect(reopened.list(root)).toContainEqual(legacy);
  const saved = reopened.list(root).find((r) => r.ref.id === added.ref.id);
  expect(saved?.spec.avatar).toBe(6);
  const linked = reopened.save(
    root,
    "project",
    { ...added.spec, plugins: ["pkg:notes"] },
    {
      id: added.ref.id,
      revision: added.revision,
    },
  );
  expect(store.list(root)).toContainEqual({
    ...linked,
    spec: { ...spec, avatar: 6, plugins: ["pkg:notes"] },
  });
});
