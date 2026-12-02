import { dlopen, FFIType, ptr } from "bun:ffi";

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) на x64; LimitFlags по смещению 16. */
const LIMIT_INFO_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;

function load() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    SetInformationJobObject: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
}

type Kernel32 = ReturnType<typeof load>["symbols"];
type Handle = ReturnType<Kernel32["CreateJobObjectW"]>;

/** Один Job Object на запущенный процесс: TerminateJobObject убивает всё дерево, включая MSYS-exec. */
export class WinJobs {
  private readonly jobs = new Map<number, Handle>();

  constructor(private readonly k32: Kernel32) {}

  track(pid: number): void {
    const job = this.k32.CreateJobObjectW(null, null);
    if (!job) return;
    const info = new Uint8Array(LIMIT_INFO_SIZE);
    new DataView(info.buffer).setUint32(
      LIMIT_FLAGS_OFFSET,
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      true,
    );
    this.k32.SetInformationJobObject(
      job,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      ptr(info),
      LIMIT_INFO_SIZE,
    );
    const proc = this.k32.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid);
    if (!proc) {
      this.k32.CloseHandle(job);
      return;
    }
    const assigned = this.k32.AssignProcessToJobObject(job, proc);
    this.k32.CloseHandle(proc);
    if (assigned) this.jobs.set(pid, job);
    else this.k32.CloseHandle(job);
  }

  kill(pid: number): boolean {
    const job = this.jobs.get(pid);
    if (!job) return false;
    this.k32.TerminateJobObject(job, 1);
    this.k32.CloseHandle(job);
    this.jobs.delete(pid);
    return true;
  }

  forget(pid: number): void {
    const job = this.jobs.get(pid);
    if (job) this.k32.CloseHandle(job);
    this.jobs.delete(pid);
  }
}

let symbols: Kernel32 | null | undefined;
function kernel32(): Kernel32 | null {
  if (symbols !== undefined) return symbols;
  symbols = null;
  if (process.platform !== "win32") return symbols;
  try {
    symbols = load().symbols;
  } catch {
    symbols = null;
  }
  return symbols;
}

let cached: WinJobs | null | undefined;
export function winJobs(): WinJobs | null {
  if (cached !== undefined) return cached;
  const k32 = kernel32();
  cached = k32 ? new WinJobs(k32) : null;
  return cached;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;

/**
 * Жив ли процесс (Python `_windows_is_alive`): `OpenProcess` + `GetExitCodeProcess` ==
 * STILL_ACTIVE; процесс, сам вышедший с кодом 259, читается живым — принято. `null` — kernel32
 * недоступен (не Windows).
 */
export function winProcessAlive(pid: number): boolean | null {
  const k32 = kernel32();
  if (!k32) return null;
  const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return false;
  try {
    const code = new Uint32Array(1);
    if (!k32.GetExitCodeProcess(handle, ptr(code))) return false;
    return code[0] === STILL_ACTIVE;
  } finally {
    k32.CloseHandle(handle);
  }
}
