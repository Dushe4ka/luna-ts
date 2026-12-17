import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverPiEnv, piProgramStatus } from "../src/extensions/pi-discovery.ts";
import { piSpec } from "../src/extensions/pi-pack.ts";
import { cleanup, makeEnv } from "./support/server.ts";

let tmp: string;
beforeEach(() => {
  tmp = makeEnv("pi-").tmp;
});
afterEach(() => cleanup(tmp));

function install(dir: string, ...files: string[]) {
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), "");
  return dir;
}

const idaFiles = ["ida.exe", "idalib.dll"];
const fakeWindows = {
  installed: () => [],
  productMajor: () => 9,
};

test("piSpec: Wireshark в Programs пользователя без PATH, только существующие файлы", () => {
  const dir = install(
    join(tmp, "Programs", "Wireshark"),
    "tshark.exe",
    "capinfos.exe",
    "mergecap.exe",
    "text2pcap.exe",
    "dumpcap.exe",
  );
  mkdirSync(join(dir, "editcap.exe"));
  const spec = piSpec(tmp, "wireshark", { LocalAppData: tmp, OTHER: "private" });
  expect(spec.env).toEqual({
    PYTHONHOME: "",
    PYTHONPATH: "",
    PYTHONNOUSERSITE: "1",
    WIRESHARK_MCP_MAX_RESULT_CHARS: "16000",
    WIRESHARK_MCP_TSHARK_PATH: join(dir, "tshark.exe"),
    WIRESHARK_MCP_CAPINFOS_PATH: join(dir, "capinfos.exe"),
    WIRESHARK_MCP_MERGECAP_PATH: join(dir, "mergecap.exe"),
    WIRESHARK_MCP_TEXT2PCAP_PATH: join(dir, "text2pcap.exe"),
    WIRESHARK_MCP_DUMPCAP_PATH: join(dir, "dumpcap.exe"),
  });
});

test("TShark: настройки выше окружения, соседние утилиты из той же установки", () => {
  const dir = install(join(tmp, "С пробелом"), "tshark.exe", "editcap.exe", "capinfos.exe");
  install(join(tmp, "Wireshark"), "tshark.exe", "mergecap.exe");
  const parent = {
    ProgramFiles: tmp,
    wireshark_mcp_tshark_path: "old",
    Wireshark_Mcp_Capinfos_Path: "custom",
  };
  const settings = { WIRESHARK_MCP_TSHARK_PATH: join(dir, "tshark.exe") };
  expect(discoverPiEnv("wireshark", parent, settings)).toEqual({
    ...settings,
    WIRESHARK_MCP_EDITCAP_PATH: join(dir, "editcap.exe"),
    WIRESHARK_MCP_CAPINFOS_PATH: "custom",
  });
});

test("TShark: PATH, затем реестр с DisplayIcon, затем Program Files (x86)", () => {
  const path = install(join(tmp, "Path"), "tshark.exe");
  const reg = install(join(tmp, "a,b"), "tshark.exe");
  const pf = install(join(tmp, "Wireshark"), "tshark.exe");
  const os = {
    ...fakeWindows,
    installed: () => [
      { displayName: "Other", location: path, icon: "" },
      {
        displayName: "Wireshark 4",
        location: "invalid",
        icon: `"${join(reg, "Wireshark.exe")}",-1`,
      },
    ],
  };
  const env = { "ProgramFiles(x86)": tmp };
  expect(discoverPiEnv("wireshark", { ...env, Path: `.;"${path}"` }, {}, os)).toEqual({
    WIRESHARK_MCP_TSHARK_PATH: join(path, "tshark.exe"),
  });
  expect(discoverPiEnv("wireshark", env, {}, os)).toEqual({
    WIRESHARK_MCP_TSHARK_PATH: join(reg, "tshark.exe"),
  });
  expect(discoverPiEnv("wireshark", env, {}, fakeWindows)).toEqual({
    WIRESHARK_MCP_TSHARK_PATH: join(pf, "tshark.exe"),
  });
});

test("Нет TShark, одни GUI и capinfos, произвольные подкаталоги не обходим", () => {
  install(join(tmp, "Wireshark"), "Wireshark.exe", "capinfos.exe");
  install(join(tmp, "other", "Wireshark"), "tshark.exe");
  install(join(tmp, "other", "IDA Pro 9.1"), ...idaFiles);
  const env = { ProgramFiles: tmp, Path: ".;relative" };
  expect(discoverPiEnv("wireshark", env, {}, fakeWindows)).toEqual({});
  expect(discoverPiEnv("ida", env, {}, fakeWindows)).toEqual({});
});

test("IDA: IDADIR выше конфига, первый IDAUSR выше APPDATA, посторонние ключи не передаются", () => {
  const app = install(join(tmp, "Приложение"), ...idaFiles);
  const other = install(join(tmp, "Другой каталог"), ...idaFiles);
  function config(dir: string, location: string) {
    install(dir);
    writeFileSync(
      join(dir, "ida-config.json"),
      `\uFEFF${JSON.stringify({ Paths: { "ida-install-dir": location } })}`,
    );
  }
  config(join(tmp, "Hex-Rays", "IDA Pro"), app);
  config(join(tmp, "user"), other);
  const parent = { AppData: tmp, PATH: other };
  const custom = { ...parent, IDAUSR: `${join(tmp, "user")};${tmp}` };
  expect(discoverPiEnv("ida", parent, {}, fakeWindows)).toEqual({ IDADIR: app });
  expect(discoverPiEnv("ida", custom, {}, fakeWindows)).toEqual({ IDADIR: other });
  expect(piSpec(tmp, "ida", { ...custom, idadir: app }, { IDADIR: "manual" }).env).toMatchObject({
    IDADIR: "manual",
  });
  expect(discoverPiEnv("ida", { ...custom, idadir: "explicit" }, {})).toEqual({
    IDADIR: "explicit",
  });
});

test("IDA: повреждённый конфиг, проверка версии ida.exe в нестандартной папке из реестра", () => {
  const dir = install(join(tmp, "tools", "custom"), ...idaFiles);
  const wrong = install(join(tmp, "IDA Pro 9.9"), ...idaFiles);
  writeFileSync(join(tmp, "ida-config.json"), "{");
  const os = {
    installed: () => [{ displayName: "IDA Pro", location: `"${dir}"`, icon: "" }],
    productMajor: (exe: string) => (exe === join(dir, "ida.exe") ? 9 : 8),
  };
  const env = { IDAUSR: tmp, PATH: wrong };
  expect(discoverPiEnv("ida", env, {}, os)).toEqual({ IDADIR: dir });
  expect(discoverPiEnv("ida", env, {}, { ...os, productMajor: () => 10 })).toEqual({});
});

test("IDA: при недоступном реестре пропускаем неполные установки, сортируем 9.x численно", () => {
  const env = { ProgramW6432: tmp };
  install(join(tmp, "IDA Pro 9.12"), "ida.exe");
  install(join(tmp, "IDA Pro 9.11"), "idalib.dll");
  const best = install(join(tmp, "IDA Pro 9.10"), ...idaFiles);
  install(join(tmp, "IDA Pro 9.2"), ...idaFiles);
  install(join(tmp, "IDA Pro 8.4"), ...idaFiles);
  install(join(tmp, "IDA Pro 10.0"), ...idaFiles);
  const os = {
    installed: () => {
      throw Error("access denied");
    },
    productMajor: () => undefined,
  };
  expect(discoverPiEnv("ida", env, {}, os)).toEqual({ IDADIR: best });
  expect(piSpec(tmp, "ida", env).env).toMatchObject({ IDADIR: best });
});

test("Wireshark Portable: путь из реестра, явный устаревший путь не подменяем", () => {
  const dir = install(join(tmp, "App", "Wireshark"), "tshark.exe", "editcap.exe");
  const os = {
    ...fakeWindows,
    installed: () => [{ displayName: "Wireshark Portable", location: tmp, icon: "" }],
  };
  expect(discoverPiEnv("wireshark", {}, {}, os)).toEqual({
    WIRESHARK_MCP_TSHARK_PATH: join(dir, "tshark.exe"),
    WIRESHARK_MCP_EDITCAP_PATH: join(dir, "editcap.exe"),
  });
  const override = { WIRESHARK_MCP_TSHARK_PATH: join(tmp, "old", "tshark.exe") };
  expect(discoverPiEnv("wireshark", override, {}, os)).toEqual(override);
});

test("наличие программы проверяется независимо от успешного запуска MCP", () => {
  const dir = install(join(tmp, "local"), "ida.exe", "tshark.exe");
  expect(piProgramStatus("ida", { IDADIR: dir })).toBe("missing");
  install(dir, "idalib.dll");
  expect(piProgramStatus("ida", { IDADIR: dir })).toBe("found");
  expect(
    piProgramStatus("wireshark", { WIRESHARK_MCP_TSHARK_PATH: join(dir, "missing.exe") }),
  ).toBe("missing");
  expect(piProgramStatus("wireshark", { WIRESHARK_MCP_TSHARK_PATH: join(dir, "tshark.exe") })).toBe(
    "found",
  );
});
