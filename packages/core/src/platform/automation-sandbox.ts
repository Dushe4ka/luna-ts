import { AutomationValue } from "@luna/protocol";
import { z } from "zod";
import type { AbsPath } from "./paths.ts";
import { runArgv } from "./process.ts";

const languageSchema = z.enum(["javascript", "python"]);
export type Language = z.output<typeof languageSchema>;
const jobSchema = z.strictObject({
  language: languageSchema,
  code: z.string().min(1).max(262144),
  input: AutomationValue,
});
export type IsolatedJob = z.output<typeof jobSchema>;
const limits = Object.freeze({
  wallMs: 5000,
  cpuMs: 2000,
  memoryBytes: 134217728,
  processes: 1,
  inputBytes: 1048576,
  outputBytes: 1048576,
});
type Proof = {
  language: Language;
  platform: NodeJS.Platform;
  arch: string;
  revision: string;
  isolated: true;
};
export type Capability =
  | { available: false; reason: string }
  | { available: true; revision: string };
/** Доверенный адаптер поставки. Не принимать от клиента, проекта или из окружения. */
export interface SandboxHost {
  verify(language: Language): Proof | null;
  run(proof: Proof, request: string, signal: AbortSignal): Promise<string>;
}
const reason =
  process.platform === "darwin"
    ? "Запуск запрещён. Для изоляции на macOS не подтверждён жёсткий предел памяти 128 МиБ. Код можно редактировать."
    : "Нет проверенной изоляции для этой среды. Код можно редактировать.";
function plain(data: AutomationValue): boolean {
  if (!data || typeof data !== "object") return true;
  if ("kind" in data && (data.kind === "file" || data.kind === "recipient")) return false;
  return Object.values(data).every(plain);
}
function cancelled() {
  return Error("Выполнение отменено");
}
export function createSandbox(host: SandboxHost) {
  function verify(language: Language) {
    try {
      if (!languageSchema.safeParse(language).success) return null;
      const proof = host.verify(language);
      return proof?.isolated === true &&
        proof.language === language &&
        proof.platform === process.platform &&
        proof.arch === process.arch &&
        proof.revision
        ? proof
        : null;
    } catch {
      return null;
    }
  }
  function probeSandbox(language: Language): Capability {
    const proof = verify(language);
    return proof ? { available: true, revision: proof.revision } : { available: false, reason };
  }
  async function executeCode(job: IsolatedJob, signal: AbortSignal): Promise<AutomationValue> {
    if (signal.aborted) throw cancelled();
    const parsed = jobSchema.safeParse(job);
    if (!parsed.success || !plain(parsed.data.input)) throw Error("Недопустимые данные для кода");
    const request = JSON.stringify({ ...parsed.data, limits });
    if (Buffer.byteLength(request) > limits.inputBytes) throw Error("Превышен лимит входа");
    const proof = verify(parsed.data.language);
    if (!proof) throw Error(reason);
    if (signal.aborted) throw cancelled();
    const deadline = AbortSignal.timeout(limits.wallMs);
    const stop = AbortSignal.any([signal, deadline]);
    try {
      const raw = await host.run(proof, request, stop);
      stop.throwIfAborted();
      if (Buffer.byteLength(raw) > limits.outputBytes) throw Error();
      const result = AutomationValue.parse(JSON.parse(raw));
      if (!plain(result)) throw Error();
      return result;
    } catch {
      if (signal.aborted) throw cancelled();
      if (deadline.aborted) throw Error("Превышено время выполнения");
      throw Error("Не получен допустимый результат кода");
    }
  }
  return { probeSandbox, executeCode };
}

/** Только встроенные адаптеры после отдельной аттестации комплекта на целевой ОС. */
interface Release {
  verify(language: Language): Proof | null;
  /** Неизменяемый комплект, без поиска исполняемого файла через PATH. */
  executable: AbsPath;
  root: AbsPath;
}
const releases: Readonly<Partial<Record<NodeJS.Platform, Release>>> = Object.freeze({});
const host: SandboxHost = {
  verify(language) {
    return releases[process.platform]?.verify(language) ?? null;
  },
  async run(proof, request, signal) {
    const release = releases[process.platform];
    const fresh = release?.verify(proof.language);
    if (
      !release ||
      signal.aborted ||
      !fresh ||
      fresh.isolated !== true ||
      fresh.platform !== proof.platform ||
      fresh.arch !== proof.arch ||
      fresh.language !== proof.language ||
      fresh.revision !== proof.revision
    )
      throw Error(reason);
    const result = await runArgv([release.executable, "--isolated-json"], {
      cwd: release.root,
      env: {},
      input: request,
      signal,
      timeoutMs: limits.wallMs,
      maxBytes: limits.outputBytes,
      maxOutput: limits.outputBytes,
      stderr: "separate",
    });
    if (
      result.exitCode !== 0 ||
      result.truncated ||
      result.timedOut ||
      result.aborted ||
      result.startFailed ||
      result.signal ||
      result.stderrText
    )
      throw Error("Ошибка исполнителя");
    return result.output;
  },
};
export const { probeSandbox, executeCode } = createSandbox(host);
