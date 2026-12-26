// Кладёт бинарник luna (bun build --compile) для текущей ОС и архитектуры в apps/desktop/resources/luna/.
// Флаги те же, что в корневом скрипте `build`. Для mac arm64 и x64 собирать на раннерах своей архитектуры (desktop:dist упаковывает только архитектуру хоста).
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { copyPluginKit } from "./smoke-plugins.ts";

const root = join(import.meta.dirname, "../..");
const outDir = join(root, "apps/desktop/resources/luna");
const outfile = join(outDir, process.platform === "win32" ? "luna.exe" : "luna");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const proc = Bun.spawnSync(
  [
    process.execPath,
    "build",
    join(root, "apps/luna/src/cli.ts"),
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    "--outfile",
    outfile,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
if (proc.exitCode !== 0) {
  console.error("prepare-luna: bun build --compile завершился с ошибкой");
  process.exit(proc.exitCode ?? 1);
}
// Разрешаем зависимости из workspace Luna, в котором Bun закрепил их версии.
const dependencies = join(root, "apps/luna/node_modules");
const pdf = join(dependencies, "pdfjs-dist");
copyFileSync(join(pdf, "build/pdf.worker.min.mjs"), join(outDir, "pdf.worker.mjs"));
for (const resource of ["cmaps", "standard_fonts"]) {
  cpSync(join(pdf, resource), join(outDir, resource), { recursive: true });
}
const licenses = join(outDir, "licenses");
mkdirSync(licenses);
for (const name of ["pdfjs-dist", "fflate", "fast-xml-parser"]) {
  copyFileSync(join(dependencies, name, "LICENSE"), join(licenses, `${name}.txt`));
}
copyPluginKit(outDir);
console.log(`prepare-luna: ${outfile} + ресурсы парсеров`);

// Встроенный Info.plist задаёт идентификатор подписи при упаковке. Без него
// macOS выдаёт отдельные разрешения для вспомогательного исполняемого файла.
if (process.platform === "darwin") {
  const helper = join(outDir, "..", "LunaNotify");
  const notify = Bun.spawnSync(
    [
      "/usr/bin/clang",
      "-arch",
      process.arch === "arm64" ? "arm64" : "x86_64",
      "-mmacosx-version-min=12.0",
      "-Os",
      "-fobjc-arc",
      "-framework",
      "Foundation",
      "-framework",
      "UserNotifications",
      "-Wl,-sectcreate,__TEXT,__info_plist,scripts/desktop/notify.plist",
      "scripts/desktop/notify.m",
      "-o",
      helper,
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );
  if (notify.exitCode !== 0) process.exit(notify.exitCode ?? 1);
  // В PR electron-builder пропускает подпись. Подписываем помощник локально
  // без сертификатов, чтобы и в тестовой сборке он получил идентификатор Luna.
  const sign = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", helper], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (sign.exitCode !== 0) process.exit(sign.exitCode ?? 1);
}

// Сборка установщика, ZIP и локального комплекта использует один помощник.
// Cargo нужен только на машине сборки, в Desktop попадает один exe.
if (process.platform === "win32") {
  const cwd = join(import.meta.dirname, "notify-windows");
  const target = join(cwd, "target");
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const notify = Bun.spawnSync(
    ["cargo", "build", "--locked", "--release", "--target", triple, "--target-dir", target],
    {
      cwd,
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, RUSTFLAGS: "-C target-feature=+crt-static" },
    },
  );
  if (notify.exitCode !== 0) process.exit(notify.exitCode ?? 1);
  const native = join(outDir, "..", "native");
  mkdirSync(native, { recursive: true });
  copyFileSync(join(target, triple, "release/luna-notify.exe"), join(native, "LunaNotify.exe"));
  // При запуске из исходников рядом с помощником тоже нужна иконка.
  copyFileSync(join(root, "apps/desktop/build/icon.png"), join(native, "icon.png"));
}
