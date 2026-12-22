import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PortableProfile } from "@luna/protocol";
import { createProfileFiles } from "../src/main/profile-file.ts";

const copy: PortableProfile = {
  format: "luna-profile",
  version: 1,
  spec: {
    name: "Обзор",
    instructions: "Проверь текст.\nСм. https://docs.internal/guide и @notes.md",
    target: "inherit",
    capabilities: ["read", "canvas"],
    components: [{ scope: "project", kind: "mcp", name: "notes" }],
    plugins: ["docs"],
    delegates: ["reviewer"],
  },
};
const trusted = () => true;
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-profile-"));
  file = join(dir, "CANARY.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function files(path: string | null = file) {
  return createProfileFiles({
    chooseProfileImport: async () => path,
    chooseProfileExport: async () => path,
  });
}

test("копия без данных сессии и подключений, импорт возвращает только профиль", async () => {
  const io = files();
  expect(await io.exportProfileFile(copy, trusted)).toBe("saved");
  const text = readFileSync(file, "utf8");
  expect(JSON.parse(text)).toEqual(copy);
  expect(text).not.toContain("CANARY");
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await io.importProfileFile(trusted)).toEqual(copy);
  expect(readdirSync(dir)).toEqual(["CANARY.json"]);
});

test("не пропускает другую версию, сессию, env и лишние поля вложенных ссылок", async () => {
  const io = files();
  for (const value of [
    { ...copy, version: 2 },
    { ...copy, revision: "SESSION_CANARY" },
    { ...copy, env: { TOKEN: "CANARY" } },
    { ...copy, spec: { ...copy.spec, root: "/CANARY" } },
    {
      ...copy,
      spec: { ...copy.spec, components: [{ ...copy.spec.components[0], command: "CANARY" }] },
    },
  ]) {
    expect(PortableProfile.safeParse(value).success).toBe(false);
    await expect(io.exportProfileFile(value, trusted)).rejects.toThrow(/формат/i);
    writeFileSync(file, JSON.stringify(value));
    await expect(io.importProfileFile(trusted)).rejects.toThrow(/формат/i);
  }
});

test("блокирует секреты и локальные пути во всех строках до диалога и при импорте", async () => {
  let dialogs = 0;
  const io = createProfileFiles({
    chooseProfileImport: async () => file,
    chooseProfileExport: async () => {
      dialogs++;
      return file;
    },
  });
  for (const fields of [
    { instructions: "обратись к https://user:CANARY@docs.internal" },
    { instructions: "См. https://docs.internal/?a=1&access_token=CANARY" },
    { instructions: "См. //user:CANARY@docs.internal/" },
    { instructions: "Читай @/home/user/CANARY" },
    { instructions: "Ключ sk-CANARY" },
    { instructions: "Заголовок X-Auth-Token: CANARY" },
    { instructions: "https://docs.internal/?%61pi_key=CANARY" },
    { instructions: 'Заголовок "Authorization": "Basic CANARY"' },
    { instructions: "OPENAI_API_KEY=CANARY" },
    { instructions: "Вход sk-proj-CANARY1234567890" },
    { instructions: "-----BEGIN PRIVATE KEY-----\nCANARY" },
    { instructions: "Читай /Users/test/CANARY.txt" },
    { instructions: "Читай C:\\Users\\test\\CANARY.txt" },
    { target: { provider: "local", model: "Bearer CANARY" } },
    { plugins: ["ghp_CANARY123456789012345678901234567890"] },
    { components: [{ kind: "skill", scope: "user", name: "X-API-Key: CANARY" }] },
  ]) {
    const value = { ...copy, spec: { ...copy.spec, ...fields } };
    await expect(io.exportProfileFile(value, trusted)).rejects.toThrow(/секрет/i);
    writeFileSync(file, JSON.stringify(value));
    await expect(io.importProfileFile(trusted)).rejects.toThrow(/секрет/i);
  }
  expect(dialogs).toBe(0);
});

test("64 КиБ по UTF-8 до JSON.parse, включая пробелы и многобайтовые символы", async () => {
  const io = files();
  const text = JSON.stringify(copy);
  const full = text + " ".repeat(65536 - Buffer.byteLength(text));
  writeFileSync(file, full);
  expect(await io.importProfileFile(trusted)).toEqual(copy);
  writeFileSync(file, `${full}{`);
  await expect(io.importProfileFile(trusted)).rejects.toThrow("64 КиБ");
  const names = Array.from({ length: 64 }, (_, i) => String(i) + "я".repeat(254));
  const large = {
    ...copy,
    spec: { ...copy.spec, plugins: names, delegates: names, instructions: "я".repeat(8000) },
  };
  expect(PortableProfile.safeParse(large).success).toBe(true);
  await expect(io.exportProfileFile(large, trusted)).rejects.toThrow("64 КиБ");
  expect(readFileSync(file, "utf8")).toBe(`${full}{`);
});

test("отмена и ошибка записи сохраняют черновик, путь и содержимое не попадают в ошибки", async () => {
  const draft = structuredClone(copy);
  expect(await files(null).exportProfileFile(draft, trusted)).toBe("cancelled");
  expect(await files(null).importProfileFile(trusted)).toBeNull();
  expect(readdirSync(dir)).toEqual([]);
  await expect(
    files(join(dir, "CANARY", "x.json")).exportProfileFile(draft, trusted),
  ).rejects.toThrow(/^Не удалось сохранить профиль\.?$/);
  expect(draft).toEqual(copy);
  writeFileSync(file, "{CANARY}");
  await expect(files().importProfileFile(trusted)).rejects.toThrow(/^Неверный формат профиля\.?$/);
});

test.skipIf(process.platform === "win32")(
  "отклоняет символические ссылки в обоих направлениях",
  async () => {
    const target = join(dir, "source.json");
    const text = JSON.stringify(copy);
    writeFileSync(target, text);
    symlinkSync(target, file);
    await expect(files().importProfileFile(trusted)).rejects.toThrow();
    await expect(files().exportProfileFile(copy, trusted)).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe(text);
  },
);

test("не заменяет неверный UTF-8 символом подстановки в корректном JSON", async () => {
  const bytes = Buffer.from(JSON.stringify(copy));
  bytes[bytes.indexOf("Обзор")] = 0xff;
  writeFileSync(file, bytes);
  await expect(files().importProfileFile(trusted)).rejects.toThrow(/формат/i);
});

test("отзыв доверия во время импорта исключает выдачу содержимого", async () => {
  writeFileSync(file, JSON.stringify(copy));
  let current = true;
  const io = createProfileFiles({
    chooseProfileImport: async () => {
      current = false;
      return file;
    },
    chooseProfileExport: async () => null,
  });
  expect(await io.importProfileFile(() => current)).toBeNull();
});

test("при отказе от замены существующий файл цел и временная копия удалена", async () => {
  writeFileSync(file, "исходный файл");
  const current = () => readdirSync(dir).length === 1;
  expect(await files().exportProfileFile(copy, current)).toBe("cancelled");
  expect(readFileSync(file, "utf8")).toBe("исходный файл");
  expect(readdirSync(dir)).toEqual(["CANARY.json"]);
});
