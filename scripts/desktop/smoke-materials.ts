// Проверка офлайн-разбора именно собранным бинарником: PDF/DOCX/XLSX/PPTX и таймаут процесса.
// Использование: bun scripts/desktop/smoke-materials.ts [путь к бинарнику luna]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { toAbsPath } from "../../packages/core/src/platform/paths.ts";
import { runArgv } from "../../packages/core/src/platform/process.ts";

const root = join(import.meta.dirname, "../..");
const dist = join(root, "apps/desktop/dist");
const fixtures = join(root, "apps/luna/test/fixtures/materials");
const executable = process.platform === "win32" ? "luna.exe" : "luna";
const formats = ["pdf", "docx", "xlsx", "pptx", "png"] as const;
const word = "LUNA_D2_OFFLINE";
const PARSE_TIMEOUT_MS = 30_000;
const HANG_TIMEOUT_MS = 250;

function fail(message: string): never {
  throw new Error(message);
}

function findBinary(): string {
  if (!existsSync(dist)) fail(`нет ${dist}: сначала bun run desktop:dist -- --dir`);
  const candidates: string[] = [];
  for (const dir of readdirSync(dist)) {
    if (process.platform === "darwin" && dir.startsWith("mac")) {
      candidates.push(join(dist, dir, "Luna.app/Contents/Resources/luna", executable));
    } else if (process.platform === "win32" && dir.startsWith("win") && dir.endsWith("unpacked")) {
      candidates.push(join(dist, dir, "resources/luna", executable));
    }
  }
  const found = candidates.filter((path) => existsSync(path));
  if (found.length === 0) fail(`в ${dist} нет упакованного ${executable}`);
  return found.find((path) => path.includes(process.arch)) ?? (found[0] as string);
}

const binary = process.argv[2] === undefined ? findBinary() : resolve(process.argv[2]);
const worker = join(dirname(binary), "pdf.worker.mjs");
const tmp = mkdtempSync(join(tmpdir(), "luna-materials-smoke-"));
const cwd = join(tmp, "empty working directory");
mkdirSync(cwd);
const env: Record<string, string> = {
  HOME: tmp,
  USERPROFILE: tmp,
  XDG_CONFIG_HOME: join(tmp, "config"),
  XDG_STATE_HOME: join(tmp, "state"),
  APPDATA: join(tmp, "AppData", "Roaming"),
  LOCALAPPDATA: join(tmp, "AppData", "Local"),
  PATH: "",
};
if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

interface ParserReply {
  abi?: unknown;
  ok?: unknown;
  segments?: Array<{ locator?: unknown; text?: unknown }>;
  error?: { code?: unknown; message?: unknown };
}

async function invoke(args: string[], input: string, timeoutMs: number) {
  return runArgv([binary, ...args], {
    cwd: toAbsPath(cwd),
    env,
    input,
    timeoutMs,
    stderr: "separate",
    maxOutput: 1_000_000,
  });
}

try {
  console.log(`smoke-materials: ${binary}`);
  if (!existsSync(worker)) fail(`missing packaged PDF worker: ${worker}`);
  if (statSync(worker).size === 0) fail(`empty packaged PDF worker: ${worker}`);

  for (const format of formats) {
    const path = join(fixtures, format === "png" ? "pixel.png" : `known.${format}`);
    const result = await invoke(
      ["__material-parse", "--worker", worker],
      JSON.stringify({ abi: 1, format, path }),
      PARSE_TIMEOUT_MS,
    );
    if (result.timedOut) fail(`${format}: parser timed out`);
    if (result.exitCode !== 0) {
      fail(
        `${format}: exit ${result.exitCode}: ${result.stderrText?.trim() || result.output.trim()}`,
      );
    }
    let reply: ParserReply;
    try {
      reply = JSON.parse(result.output) as ParserReply;
    } catch {
      fail(`${format}: stdout is not one JSON response: ${result.output.trim()}`);
    }
    if (reply.abi !== 1 || reply.ok !== true || !Array.isArray(reply.segments)) {
      fail(`${format}: invalid parser response: ${result.output.trim()}`);
    }
    const text = reply.segments.map((segment) => segment.text).join("\n");
    if (format === "png" && reply.segments.length !== 0) fail("png: expected an empty text index");
    if (format !== "png" && !text.includes(word)) fail(`${format}: known word not found: ${text}`);
    if (!reply.segments.every((segment) => typeof segment.locator === "string")) {
      fail(`${format}: every segment must have a locator`);
    }
    console.log(`smoke-materials: ${format}: OK (${statSync(path).size} fixture bytes)`);
  }

  const started = Date.now();
  const hung = await invoke(["__material-parser-hang"], "", HANG_TIMEOUT_MS);
  if (!hung.timedOut) fail(`hung parser was not killed by timeout: ${JSON.stringify(hung)}`);
  console.log(`smoke-materials: timeout: OK (${Date.now() - started} ms)`);
  console.log(
    `smoke-materials: PDF worker: ${statSync(worker).size} bytes; no node_modules/PATH/Office/Python used`,
  );
  console.log("smoke-materials: OK");
} catch (error) {
  console.error(`smoke-materials: FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(200);
    }
  }
}
