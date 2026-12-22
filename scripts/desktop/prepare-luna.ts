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
