/** Комплект автора в resources/luna. Проверка не запускает код из пакета. */
import assert from "node:assert/strict";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createPluginSourcePicker } from "../../apps/desktop/src/main/plugin-source.ts";
import type { ServerConnection } from "../../apps/desktop/src/shared/bridge.ts";
import { unzipSync } from "../../apps/luna/node_modules/fflate";
import { piSpec, readPiPack } from "../../apps/luna/src/extensions/pi-pack.ts";
import type { LunaClient } from "../../packages/client/src/client.ts";
import type { PluginAction } from "../../packages/protocol/src/plugins.ts";

export type Edition = "public" | "closed";
const kit = ["plugins.md", "meeting-notes/plugin.json", "meeting-notes/skills/decisions/SKILL.md"];
const source = (file: string) =>
  join(import.meta.dir, "../../docs", file === "plugins.md" ? file : `examples/plugins/${file}`);

function regular(path: string) {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.size > 0, "Нужен обычный непустой файл");
  return stat;
}

export function copyPluginKit(dir: string) {
  const base = join(dir, "plugins");
  mkdirSync(base);
  for (const file of kit) {
    const target = join(base, file);
    regular(source(file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source(file), target);
  }
}

function only(dir: string, allowed: string[]) {
  assert(lstatSync(dir).isDirectory());
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    assert(
      allowed.includes(entry.name) && (entry.isDirectory() || entry.isFile()),
      "Посторонний ресурс в поставке",
    );
  }
}

function checkTree(base: string, files: string[]) {
  const directories = new Set([""]);
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(`${parts.slice(0, i).join("/")}/`);
  }
  for (const prefix of directories) {
    only(
      join(base, prefix),
      files
        .filter((f) => f.startsWith(prefix))
        .map((f) => f.slice(prefix.length).split("/")[0] as string),
    );
  }
}

function checkKit(dir: string) {
  const base = join(dir, "plugins");
  checkTree(base, kit);
  for (const file of kit) {
    const target = join(base, file);
    assert(
      regular(target).size === regular(source(file)).size &&
        readFileSync(target).equals(readFileSync(source(file))),
      "Изменён учебный комплект",
    );
  }
  return join(base, "meeting-notes");
}

function checkPublicPi(pi: string, python: string) {
  // Эталон берём из исходников сборки, а не из проверяемого inventory.json.
  const resources = unzipSync(readFileSync(join(import.meta.dir, "public-resources.zip")), {
    filter: ({ name }) => name.startsWith("skills/") || name.endsWith(".lock"),
  });
  const skills = Object.keys(resources).filter((path) => path.startsWith("skills/"));
  assert.equal(skills.filter((path) => path.endsWith("/SKILL.md")).length, 12);
  checkTree(
    join(pi, "skills"),
    skills.map((path) => path.slice("skills/".length)),
  );
  for (const [path, bytes] of Object.entries(resources)) {
    const file = join(pi, path);
    assert(
      regular(file).size === bytes.length && readFileSync(file).equals(bytes),
      "Изменён публичный ресурс",
    );
  }

  const modules = [
    {
      name: "ida",
      entry: "ida_pro_mcp/idalib_supervisor.py",
      args: ["ida_pro_mcp.idalib_supervisor", "--stdio"],
    },
    {
      name: "wireshark",
      entry: "wireshark_mcp/__main__.py",
      args: ["wireshark_mcp", "serve", "--profile", "analysis"],
    },
  ];
  for (const { name, entry, args } of modules) {
    regular(join(pi, "python/Lib/site-packages", entry));
    const spec = piSpec(pi, name, {}, {}, null);
    assert.equal(spec.command, python);
    assert.equal(spec.cwd, pi);
    assert.deepEqual(spec.args, ["-E", "-s", "-X", "utf8", "-m", ...args]);
  }
}

export function checkDelivery(
  dir: string,
  edition: Edition,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
) {
  const windows = platform === "win32" && arch === "x64";
  const exe = platform === "win32" ? "luna.exe" : "luna";
  only(dir, [
    exe,
    "plugins",
    "cmaps",
    "standard_fonts",
    "licenses",
    "pdf.worker.mjs",
    ...(windows ? ["pi"] : []),
  ]);
  regular(join(dir, exe));
  const folder = checkKit(dir);
  if (!windows) {
    assert(edition === "public", "Закрытая поставка требует Windows x64");
    return folder;
  }
  const pi = join(dir, "pi");
  const marker = join(pi, "edition.txt");
  assert(
    regular(marker).size <= 128 && readFileSync(marker, "utf8").trim() === edition,
    "Не совпадает тип поставки",
  );
  regular(join(pi, "inventory.json"));
  const python = join(pi, "python/python.exe");
  regular(python);
  if (edition === "public") {
    only(pi, [
      "inventory.json",
      "edition.txt",
      "python",
      "skills",
      "requirements.lock",
      "requirements-local.lock",
    ]);
    checkPublicPi(pi, python);
  } else {
    regular(join(pi, "service.json"));
    const service = readPiPack(pi)?.service;
    assert(service, "Неполная закрытая поставка");
    const script = join(pi, `${service.name}-mcp`, "server.py");
    regular(script);
    const spec = piSpec(pi, service.name, {}, {}, service);
    assert(
      spec.command === python &&
        spec.cwd === pi &&
        Array.isArray(spec.args) &&
        spec.args.at(-1) === script,
      "Неверная команда сервиса",
    );
  }
  return folder;
}

/** Сервер уже запущен smoke-packaged в одноразовом профиле. */
export async function smokePlugins(
  client: LunaClient,
  id: string,
  conn: ServerConnection,
  key: string,
  folder: string,
  edition: Edition,
  picker: ReturnType<typeof createPluginSourcePicker> | undefined = undefined,
) {
  const session = { id };
  const pick =
    picker ??
    createPluginSourcePicker({
      server: () => conn,
      pluginSession: () => session,
      pluginSourceKeyPath: () => key,
      showPluginDialog: async () => folder,
    });
  async function confirmChange(action: PluginAction) {
    const { confirmation } = await client.previewPluginChange(id, action);
    assert(confirmation, "Нет подтверждения изменения");
    await client.applyPlugin(id, { ...action, confirmation });
  }
  const before = await client.listPlugins(id);
  assert(
    before.items.some((item) => item.curated === "minutes") &&
      before.items.every((item) => item.curated && !item.installed) &&
      before.sources.length === 0,
    "На чистом профиле ожидается встроенный каталог",
  );
  if (edition === "closed")
    assert(before.mode === "local", "Закрытая поставка без политики должна работать локально");
  const selected = await pick(id, "folder", () => true);
  assert(selected);
  const review = await client.inspectPlugin(id, {
    scope: "user",
    source: { kind: "folder", ticket: selected.ticket },
  });
  const part = review.parts[0];
  assert(
    review.name === "meeting-notes" &&
      review.format === "portable" &&
      review.version === "1.0.0" &&
      review.parts.length === 1 &&
      part?.kind === "skill" &&
      part.name === "decisions" &&
      !part.issue,
    "Неверный состав примера",
  );
  await confirmChange({ action: "install", reviewId: review.reviewId, parts: ["skill:decisions"] });
  const page = await client.listPlugins(id);
  const item = page.items[0];
  assert(
    page.total === before.total + 1 &&
      item?.installed &&
      item.name === review.name &&
      !item.enabled &&
      item.profiles.length === 0,
    "Нарушена изоляция установки",
  );
  await confirmChange({ action: "remove", id: item.id, expectedRevision: item.revision });
  assert((await client.listPlugins(id)).total === before.total, "Пакет не удалён");
}

if (import.meta.main) {
  const [edition, dir] = process.argv.slice(2);
  assert(
    (edition === "public" || edition === "closed") && dir,
    "bun scripts/desktop/smoke-plugins.ts public|closed <resources/luna>",
  );
  checkDelivery(resolve(dir), edition);
  console.log("smoke-plugins: состав проверен", edition);
}
