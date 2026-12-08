import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const yml = readFileSync(join(root, "electron-builder.yml"), "utf8");

// Конфиг простой (плоский YAML): достаточно разбора по строкам, без зависимости от парсера.
const has = (re: RegExp): boolean => re.test(yml);

describe("electron-builder.yml", () => {
  test("идентификаторы приложения", () => {
    expect(has(/^appId: dev\.luna\.desktop$/m)).toBe(true);
    expect(has(/^productName: Luna$/m)).toBe(true);
  });

  test("бинарник luna едет в ресурсы", () => {
    expect(has(/extraResources:\s*\n\s*- from: resources\/luna\n\s*to: luna/)).toBe(true);
  });

  test("macOS: ad-hoc подпись, hardened runtime, dmg для arm64 и x64, без нотаризации", () => {
    expect(has(/^ {2}identity: "-"$/m)).toBe(true);
    expect(has(/^ {2}hardenedRuntime: true$/m)).toBe(true);
    expect(has(/target: dmg\n\s*arch: \[arm64, x64\]/)).toBe(true);
    expect(has(/^ {2}notarize: false$/m)).toBe(true);
  });

  test("entitlements содержат нужные права для ad-hoc и JIT бинарника bun", () => {
    const m = yml.match(/^ {2}entitlements: (\S+)$/m);
    expect(m).not.toBeNull();
    const plist = readFileSync(join(root, m?.[1] ?? ""), "utf8");
    expect(plist).toContain("com.apple.security.cs.disable-library-validation");
    expect(plist).toContain("com.apple.security.cs.allow-jit");
    expect(plist).toContain("com.apple.security.cs.allow-unsigned-executable-memory");
    expect(has(/^ {2}entitlementsInherit: build\/entitlements\.mac\.plist$/m)).toBe(true);
  });

  test("Windows: nsis без админа с выбором папки и portable zip", () => {
    expect(has(/^win:[\s\S]*?- nsis\n\s*- zip/m)).toBe(true);
    expect(has(/^ {2}perMachine: false$/m)).toBe(true);
    expect(has(/^ {2}oneClick: false$/m)).toBe(true);
    expect(has(/^ {2}allowToChangeInstallationDirectory: true$/m)).toBe(true);
  });

  test("нет publish (он только в release-джобе) и нет автообновления", () => {
    expect(has(/^publish:/m)).toBe(false);
    expect(has(/generateUpdatesFilesForAllChannels/)).toBe(false);
  });

  test("иконки и entitlements на месте", () => {
    for (const f of ["icon.png", "icon.icns", "icon.ico", "entitlements.mac.plist"]) {
      expect(existsSync(join(root, "build", f))).toBe(true);
    }
  });
});
