// One native runner per target, including the OpenTUI native library.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const windows = process.platform === "win32";
const suffix = windows ? ".exe" : "";
const binary = process.argv[2] ?? `dist/luna${suffix}`;
const out = process.argv[3] ?? "dist/cli";
const name = `luna-${process.platform}-${process.arch}${suffix}`;
const installer = windows ? "install.ps1" : "install.sh";
mkdirSync(out, { recursive: true });
copyFileSync(binary, join(out, name));
const digest = createHash("sha256")
  .update(readFileSync(join(out, name)))
  .digest("hex");
writeFileSync(join(out, `${name}.sha256`), `${digest}  ${name}\n`);
copyFileSync(join(import.meta.dir, installer), join(out, installer));
