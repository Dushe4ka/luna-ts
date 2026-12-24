import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type MaterialSegment, runArgv, toAbsPath } from "@luna/core";

export const MATERIAL_PARSER_ABI = 1;
const TIMEOUT_MS = 30_000;
export const MAX_REPLY = 32 * 1024 * 1024;
const CLI = join(import.meta.dirname, "..", "cli.ts");

const errors = {
  corrupt: "Файл повреждён или не соответствует формату.",
  password_required: "Файл защищён паролем.",
  no_text: "В документе нет извлекаемого текста.",
  limit: "Материал превышает лимит обработки.",
  timeout: "Истекло время обработки материала.",
  interrupted: "Обработка материала прервана.",
} as const;

export class MaterialParserError extends Error {
  override name = "MaterialParserError";
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

export function invalidMaterial(): never {
  throw new MaterialParserError("corrupt");
}

const formats = ["pdf", "docx", "xlsx", "pptx", "txt", "md", "csv", "png", "jpeg"] as const;
export type MaterialFormat = (typeof formats)[number];
export function isMaterialFormat(value: unknown): value is MaterialFormat {
  return formats.some((format) => value === format);
}

export interface ParserRequest {
  abi: typeof MATERIAL_PARSER_ABI;
  format: MaterialFormat;
  countPdfPages?: boolean;
  path: string;
}

interface ParseOptions {
  cwd?: ReturnType<typeof toAbsPath>;
  env?: Record<string, string | undefined>;
  command?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function packagedPdfWorker(executable: string): string {
  return join(dirname(executable), "pdf.worker.mjs");
}

export function materialParserCommand(): string[] {
  if (/^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(import.meta.path)) {
    return [process.execPath, "__material-parse", "--worker", packagedPdfWorker(process.execPath)];
  }
  return [
    process.execPath,
    "--no-env-file",
    `--config=${join(import.meta.dirname, "../../serve.bunfig.toml")}`,
    CLI,
    "__material-parse",
    "--worker",
    fileURLToPath(import.meta.resolve("pdfjs-dist/build/pdf.worker.min.mjs")),
  ];
}

function isSegment(value: unknown): value is MaterialSegment {
  return (
    value !== null &&
    typeof value === "object" &&
    "locator" in value &&
    typeof value.locator === "string" &&
    "text" in value &&
    typeof value.text === "string"
  );
}

export async function parseMaterial(
  request: ParserRequest,
  options: ParseOptions = {},
): Promise<MaterialSegment[]> {
  if (options.signal?.aborted) throw new MaterialParserError("interrupted");
  const result = await runArgv(options.command ?? materialParserCommand(), {
    cwd: options.cwd ?? toAbsPath(tmpdir()),
    env: options.env ?? { SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT },
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    signal: options.signal,
    maxOutput: MAX_REPLY,
    stderr: "discard",
    input: JSON.stringify({ ...request, path: resolve(request.path) }),
  });
  if (result.aborted) throw new MaterialParserError("interrupted");
  if (result.timedOut) throw new MaterialParserError("timeout");
  if (result.truncated) throw new MaterialParserError("limit");
  if (result.exitCode !== 0) invalidMaterial();

  let reply: {
    abi?: unknown;
    ok?: unknown;
    segments?: unknown;
    error?: { code?: unknown };
  } | null;
  try {
    reply = JSON.parse(result.output);
  } catch {
    invalidMaterial();
  }
  if (reply?.abi !== MATERIAL_PARSER_ABI) invalidMaterial();
  if (reply.ok === true && Array.isArray(reply.segments) && reply.segments.every(isSegment)) {
    return reply.segments;
  }
  const code = reply.error?.code;
  if (reply.ok === false && typeof code === "string" && Object.hasOwn(errors, code)) {
    throw new MaterialParserError(code as keyof typeof errors);
  }
  return invalidMaterial();
}

export function isParserRequest(value: unknown): value is ParserRequest {
  return (
    value !== null &&
    typeof value === "object" &&
    "abi" in value &&
    value.abi === MATERIAL_PARSER_ABI &&
    "format" in value &&
    isMaterialFormat(value.format) &&
    "path" in value &&
    typeof value.path === "string" &&
    isAbsolute(value.path)
  );
}
