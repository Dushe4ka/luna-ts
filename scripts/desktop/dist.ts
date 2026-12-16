// desktop:dist — luna для текущей ОС/архитектуры, сборка Electron и упаковка только под архитектуру хоста
// (dmg никогда не содержит luna чужой архитектуры). Доп. аргументы идут в electron-builder (например, --dir).
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const desktop = join(root, "apps/desktop");
const luna = join(desktop, "resources/luna", process.platform === "win32" ? "luna.exe" : "luna");

function run(cmd: string[], cwd: string): void {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (p.exitCode !== 0) process.exit(p.exitCode ?? 1);
}

run([process.execPath, join(root, "scripts/desktop/prepare-luna.ts")], root);
if (!existsSync(luna)) {
  console.error(`desktop:dist: нет ${luna}; prepare-luna не создал бинарник luna`);
  process.exit(1);
}
// Общий комплект собирается только из проверенных публичных ресурсов.
if (process.platform === "win32" && process.arch === "x64") {
  run(
    ["python", join(root, "scripts/desktop/prepare_pi.py"), join(desktop, "resources/luna/pi")],
    root,
  );
}
run([process.execPath, "run", "build"], desktop);

const archFlag =
  process.platform === "darwin" ? [process.arch === "arm64" ? "--arm64" : "--x64"] : [];
run([process.execPath, "run", "dist", "--", ...archFlag, ...process.argv.slice(2)], desktop);
