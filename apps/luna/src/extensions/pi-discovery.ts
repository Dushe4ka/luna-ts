/** Поиск локальных установок для встроенных MCP. Не запускает найденные программы. */
import { dlopen, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse } from "node:path";
import { isFile, readTextBounded } from "@luna/core";

type Env = Record<string, string | undefined>;
type Program = "ida" | "wireshark";
interface Entry {
  displayName: string;
  location: string;
  icon: string;
}
interface Windows {
  installed(): Entry[];
  productMajor(exe: string): number | undefined;
}

const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le");
const HKLM = 0xffffffff80000002n;
const HKCU = 0xffffffff80000001n;
const uninstall = "Microsoft\\Windows\\CurrentVersion\\Uninstall";
const readAccess = 0x01 | 0x08; // KEY_QUERY_VALUE | KEY_ENUMERATE_SUB_KEYS
const stringTypes = 0x02 | 0x04; // RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ

/** Только разделы списка установленных приложений, без запуска reg.exe или PowerShell. */
function installed(system: string): Entry[] {
  const lib = dlopen(join(system, "advapi32.dll"), {
    RegOpenKeyExW: { args: ["u64", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    RegEnumKeyW: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    RegGetValueW: { args: ["u64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    RegCloseKey: { args: ["u64"], returns: "i32" },
  });
  const api = lib.symbols;
  const result: Entry[] = [];
  try {
    const sub = Buffer.alloc(512);
    const data = Buffer.alloc(8192);
    const bytes = new Uint32Array(1);
    const title = wide("DisplayName");
    for (const [root, path] of [
      [HKLM, `SOFTWARE\\${uninstall}`],
      [HKLM, `SOFTWARE\\WOW6432Node\\${uninstall}`],
      [HKCU, `SOFTWARE\\${uninstall}`],
    ] as const) {
      const key = new BigUint64Array(1);
      if (api.RegOpenKeyExW(root, wide(path), 0, readAccess, key)) continue;
      const handle = key[0];
      if (!handle) continue;
      try {
        const value = (name: Buffer) => {
          bytes[0] = data.length;
          if (api.RegGetValueW(handle, sub, name, stringTypes, null, data, bytes)) return "";
          return data.toString("utf16le", 0, bytes[0]).replace(/\0+$/, "");
        };
        for (let i = 0; i < 4096; i++) {
          if (api.RegEnumKeyW(handle, i, sub, sub.length / 2)) break;
          const displayName = value(title);
          if (/^(Wireshark|IDA)\b/i.test(displayName)) {
            result.push({
              displayName,
              location: value(wide("InstallLocation")),
              icon: value(wide("DisplayIcon")),
            });
          }
        }
      } finally {
        api.RegCloseKey(handle);
      }
    }
    return result;
  } finally {
    lib.close();
  }
}

/** ProductMajorPart из ресурса версии ida.exe. В память загружается только системная DLL. */
function productMajor(system: string, exe: string): number | undefined {
  const lib = dlopen(join(system, "version.dll"), {
    GetFileVersionInfoSizeW: { args: ["ptr", "ptr"], returns: "u32" },
    GetFileVersionInfoW: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    VerQueryValueW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  });
  try {
    const api = lib.symbols;
    const path = wide(exe);
    const size = api.GetFileVersionInfoSizeW(path, null);
    if (!size || size > 1024 * 1024) return;
    const data = Buffer.alloc(size);
    if (!api.GetFileVersionInfoW(path, 0, size, data)) return;
    const address = new BigUint64Array(1);
    const length = new Uint32Array(1);
    if (!api.VerQueryValueW(data, wide("\\"), address, length)) return;
    // VS_FIXEDFILEINFO лежит внутри data. dwProductVersionMS — пятый DWORD.
    const offset = Number(address[0]) - Number(ptr(data));
    if ((length[0] ?? 0) < 20 || offset < 0 || offset + 20 > size) return;
    if (data.readUInt32LE(offset) === 0xfeef04bd) return data.readUInt32LE(offset + 16) >>> 16;
  } finally {
    lib.close();
  }
}

let cache: { until: number; entries: Entry[] } | undefined;

function windows(): Windows | undefined {
  if (process.platform !== "win32" || process.arch !== "x64") return;
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !/^[A-Z]:[\\/]/i.test(root)) return;
  const system = join(root, "System32");
  return {
    installed() {
      // mcpSnapshot собирает оба сервера и повторяется при обновлении списка расширений.
      if (!cache || cache.until < Date.now()) {
        cache = { entries: installed(system), until: Date.now() + 30000 };
      }
      return cache.entries;
    },
    productMajor: (exe) => productMajor(system, exe),
  };
}

function local(value?: string): string | undefined {
  const path = value?.trim().replace(/^"(.*)"$/, "$1");
  if (!path || !isAbsolute(path) || /^[\\/]{2}/.test(path)) return;
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path)) return;
  const dir = normalize(path);
  return dirname(dir) === dir ? undefined : dir;
}

function idaConfig(env: Env): string | undefined {
  // idapro использует первый элемент IDAUSR вместо каталога в APPDATA.
  const appData = local(env.APPDATA);
  const dir = env.IDAUSR
    ? local(env.IDAUSR.split(";")[0])
    : appData && join(appData, "Hex-Rays", "IDA Pro");
  if (!dir) return;
  try {
    const text = readTextBounded(join(dir, "ida-config.json"), 65536);
    const path = JSON.parse(text.replace(/^\uFEFF/, ""))?.Paths?.["ida-install-dir"];
    if (typeof path === "string") return local(path);
  } catch {
    // Нет конфига, повреждён или недоступен — пробуем другие источники.
  }
}

function* candidates(name: Program, env: Env, os: Windows | undefined) {
  if (name === "ida") yield idaConfig(env);
  for (const dir of env.PATH?.split(";") ?? []) yield local(dir);
  try {
    const pattern = name === "ida" ? /^IDA\b/i : /^Wireshark\b/i;
    for (const entry of os?.installed() ?? []) {
      if (!pattern.test(entry.displayName)) continue;
      const icon = local(entry.icon.replace(/,\s*-?\d+\s*$/, ""));
      for (const dir of [local(entry.location), icon && local(dirname(icon))]) {
        if (!dir) continue;
        yield dir;
        if (name === "wireshark") yield join(dir, "App", "Wireshark");
      }
    }
  } catch {
    // Реестр может быть недоступен.
  }

  const profile = local(env.USERPROFILE);
  const user = local(env.LOCALAPPDATA) ?? (profile && join(profile, "AppData", "Local"));
  const system = local(env.SYSTEMROOT);
  const drive = process.platform === "win32" && system && parse(system).root;
  const roots = new Set([
    local(env.PROGRAMW6432),
    local(env.PROGRAMFILES) ?? (drive && join(drive, "Program Files")),
    local(env["PROGRAMFILES(X86)"]) ?? (drive && join(drive, "Program Files (x86)")),
    user && join(user, "Programs"),
  ]);
  for (const root of roots) {
    if (!root) continue;
    if (name === "wireshark") {
      yield join(root, "Wireshark");
      yield join(root, "WiresharkPortable", "App", "Wireshark");
      continue;
    }
    // Только один уровень известных каталогов программ.
    try {
      const dirs = readdirSync(root)
        .filter((dir) => /^IDA(?:\s|\d|$)/i.test(dir))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const dir of dirs) yield join(root, dir);
    } catch {
      // Переходим к следующему корню.
    }
  }
}

function findDir(name: Program, env: Env, os: Windows | undefined) {
  const seen = new Set<string>();
  for (const dir of candidates(name, env, os)) {
    if (!dir || seen.has(dir.toLowerCase())) continue;
    seen.add(dir.toLowerCase());
    if (name === "wireshark") {
      if (isFile(join(dir, "tshark.exe"))) return dir;
      continue;
    }
    const exe = join(dir, "ida.exe");
    if (!isFile(exe) || !isFile(join(dir, "idalib.dll"))) continue;
    try {
      const major = os?.productMajor(exe);
      if (major !== undefined ? major === 9 : /^IDA(?: Pro)?\s*9\b/i.test(basename(dir)))
        return dir;
    } catch {
      // Не удалось прочитать метаданные конкретной установки.
    }
  }
}

const tools = ["tshark", "capinfos", "mergecap", "editcap", "dumpcap", "text2pcap"];
const toolKey = (tool: string) => `WIRESHARK_MCP_${tool.toUpperCase()}_PATH`;
const pathKeys = new Set(["IDADIR", "IDAUSR", ...tools.map(toolKey)]);
const systemKeys = new Set([
  "PATH",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "SYSTEMROOT",
  "PROGRAMW6432",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
]);

export function discoverPiEnv(
  name: Program,
  parent: Env,
  settings: Env,
  os?: Windows,
): Record<string, string> {
  const env: Env = {};
  for (const source of [parent, settings]) {
    for (const key of Object.keys(source)) {
      const upper = key.toUpperCase();
      if (!pathKeys.has(upper) && (source === settings || !systemKeys.has(upper))) continue;
      const value = source[key];
      if (value?.trim()) env[upper] = value;
    }
  }
  const native = os ?? (env.SYSTEMROOT ? windows() : undefined);
  if (name === "ida") {
    const dir = env.IDADIR || findDir(name, env, native);
    return dir ? { IDADIR: dir } : {};
  }
  const result: Record<string, string> = {};
  const explicit = env.WIRESHARK_MCP_TSHARK_PATH;
  const path = local(explicit);
  // Даже если явный путь устарел, не подменяем его другой установкой.
  const dir = explicit ? path && local(dirname(path)) : findDir(name, env, native);
  for (const tool of tools) {
    const key = toolKey(tool);
    const file = dir && join(dir, `${tool}.exe`);
    if (env[key]) result[key] = env[key];
    else if (file && isFile(file)) result[key] = file;
  }
  return result;
}

/** Диагностика по тем же путям, что и при запуске. В UI не уходят пути и переменные. */
export function piProgramStatus(name: Program, paths: Env) {
  if (name === "wireshark") {
    const file = local(paths.WIRESHARK_MCP_TSHARK_PATH);
    return file && isFile(file) ? "found" : "missing";
  }
  const dir = local(paths.IDADIR);
  return dir && isFile(join(dir, "ida.exe")) && isFile(join(dir, "idalib.dll"))
    ? "found"
    : "missing";
}
