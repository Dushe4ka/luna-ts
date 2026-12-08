// Кладёт бинарник luna (bun build --compile) для текущей ОС и архитектуры в apps/desktop/resources/luna/.
// Флаги те же, что в корневом скрипте `build`. Для mac arm64 и x64 собирать на раннерах своей архитектуры (desktop:dist упаковывает только архитектуру хоста).
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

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
console.log(`prepare-luna: ${outfile}`);
