import { readFileSync } from "node:fs";
import { setPriority } from "node:os";
import { spawnPiped, toAbsPath } from "@luna/core";

const messages = {
  disabled: "Распознавание выключено.",
  missing: "Локальный комплект OCR не найден.",
  incompatible: "Нужен совместимый комплект распознавания для этой системы.",
  invalid_pack: "Неверный формат комплекта OCR.",
  untrusted: "Контрольная сумма комплекта OCR не подтверждена.",
  invalid_page: "Нужен PNG одной страницы.",
  languages: "Выберите русский или английский язык.",
  limit: "Превышен лимит размера страницы или ответа OCR.",
  busy: "Очередь распознавания заполнена.",
  interrupted: "Распознавание отменено.",
  timeout: "Истекло время распознавания страницы.",
  memory: "Превышен лимит памяти распознавания.",
  worker: "Не удалось распознать страницу.",
};

export class OcrError extends Error {
  override name = "OcrError";
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

export function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw new OcrError("interrupted");
}

// Один процесс на сервер, включая проверку и распаковку. Не копируем растр до получения слота.
let active = false;
const waiting = new Set<() => void>();
export async function onePage<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  checkAbort(signal);
  if (active) {
    if (waiting.size >= 2) throw new OcrError("busy");
    await new Promise<void>((resolve, reject) => {
      function cancel() {
        waiting.delete(wake);
        reject(new OcrError("interrupted"));
      }
      function wake() {
        waiting.delete(wake);
        signal.removeEventListener("abort", cancel);
        resolve();
      }
      waiting.add(wake);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  active = true;
  try {
    checkAbort(signal);
    return await work();
  } finally {
    const next = waiting.values().next().value;
    if (next) next();
    else active = false;
  }
}

export interface WorkerUsage {
  peakRssBytes: number;
  cpuMs?: number;
}
export interface WorkerLimits {
  timeoutMs?: number;
  maxRssBytes?: number;
  onUsage?: (sample: WorkerUsage) => void;
}

// Системные счётчики без дополнительных ps/tasklist и без поиска программ в PATH.
async function memorySampler() {
  if (process.platform === "linux") {
    return (pid: number) => {
      try {
        const match = /^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
        return match ? Number(match[1]) * 1024 : 0;
      } catch {
        return 0;
      }
    };
  }
  const { dlopen, ptr } = await import("bun:ffi");
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libproc.dylib", {
      proc_pid_rusage: { args: ["i32", "i32", "ptr"], returns: "i32" },
    });
    const system = dlopen("/usr/lib/libSystem.B.dylib", {
      mach_timebase_info: { args: ["ptr"], returns: "i32" },
    });
    const scale = new Uint32Array(2);
    if (system.symbols.mach_timebase_info(ptr(scale)) !== 0 || !scale[1])
      throw new OcrError("worker");
    const msPerTick = Number(scale[0]) / scale[1] / 1e6;
    const result = new BigUint64Array(12); // rusage_info_v0, ri_resident_size по смещению 64.
    return (pid: number, usage: WorkerUsage) => {
      if (symbols.proc_pid_rusage(pid, 0, ptr(result)) !== 0) return 0;
      usage.cpuMs = (Number(result[2]) + Number(result[3])) * msPerTick;
      return Number(result[8]);
    };
  }
  if (process.platform === "win32" && process.arch !== "ia32") {
    const { symbols } = dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      K32GetProcessMemoryInfo: { args: ["ptr", "ptr", "u32"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    });
    const info = new BigUint64Array(9); // PROCESS_MEMORY_COUNTERS, x64/arm64.
    return (pid: number) => {
      const handle = symbols.OpenProcess(0x0410, 0, pid);
      if (!handle) return 0;
      try {
        return symbols.K32GetProcessMemoryInfo(handle, ptr(info), info.byteLength)
          ? Number(info[1])
          : 0;
      } finally {
        symbols.CloseHandle(handle);
      }
    };
  }
  throw new OcrError("incompatible");
}

let sampler: ReturnType<typeof memorySampler> | undefined;
const MAX_OUTPUT = 2 * 1024 * 1024;
export async function runWorker(
  argv: string[],
  cwd: string,
  signal: AbortSignal,
  limits: WorkerLimits,
) {
  const usage: WorkerUsage = { peakRssBytes: 0 };
  sampler ??= memorySampler();
  const sample = await sampler;
  const budget = Math.min(limits.maxRssBytes ?? 384 * 1024 * 1024, 384 * 1024 * 1024);
  checkAbort(signal);
  const child = spawnPiped(argv, {
    cwd: toAbsPath(cwd),
    env: {
      OMP_THREAD_LIMIT: "1",
      OMP_NUM_THREADS: "1",
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      LANG: "C",
      PATH: "",
    },
    maxStderr: 2048,
  });
  if (!child.pid) throw new OcrError("worker");
  let failure: OcrError | undefined;
  function stop(code: OcrError["code"]) {
    failure ??= new OcrError(code);
    child.kill();
  }
  const cancel = () => stop("interrupted");
  const timeout = setTimeout(() => stop("timeout"), Math.min(limits.timeoutMs ?? 30_000, 30_000));
  let misses = 0;
  function measure() {
    const rss = sample(child.pid, usage);
    usage.peakRssBytes = Math.max(usage.peakRssBytes, rss);
    if (rss > budget) stop("memory");
    // Между exit и close счётчик уже может исчезнуть.
    if (!rss && ++misses >= 3) stop("worker");
    if (rss) misses = 0;
  }
  const timer = setInterval(measure, 25);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    try {
      setPriority(child.pid, 10);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") stop("worker");
    }
    measure();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OUTPUT) {
        stop("limit");
        break;
      }
      chunks.push(value);
    }
    const { exitCode } = await child.exited;
    if (failure) throw failure;
    if (
      exitCode !== 0 ||
      /Failed loading language|Error opening data file/i.test(child.stderrText())
    )
      throw new OcrError("worker");
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    clearTimeout(timeout);
    clearInterval(timer);
    signal.removeEventListener("abort", cancel);
    child.kill();
    await child.exited;
    limits.onUsage?.(usage);
  }
}
