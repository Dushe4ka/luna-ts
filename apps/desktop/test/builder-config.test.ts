import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
// biome-ignore lint/suspicious/noExplicitAny: произвольный YAML конфиг
const cfg = Bun.YAML.parse(readFileSync(join(root, "electron-builder.yml"), "utf8")) as any;

describe("electron-builder.yml", () => {
  test("идентификаторы приложения", () => {
    expect(cfg.appId).toBe("dev.luna.desktop");
    expect(cfg.productName).toBe("Luna");
  });

  test("бинарник luna едет в ресурсы", () => {
    expect(cfg.extraResources).toEqual([
      { from: "build/icon.png", to: "icon.png" },
      { from: "resources/luna", to: "luna" },
    ]);
  });

  test("значок окна, Dock и трея содержит версии для маленьких и больших экранов", () => {
    const ico = readFileSync(join(root, cfg.win.icon));
    const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
    expect(sizes).toEqual([16, 24, 32, 48, 64, 128, 256]);
    const mac = readFileSync(join(root, cfg.mac.icon));
    expect(mac.subarray(0, 4).toString()).toBe("icns");
    expect(mac.readUInt32BE(4)).toBe(mac.length);
    expect(mac.includes("ic10")).toBe(true);
    const png = readFileSync(join(root, "build/icon.png"));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512]);
  });

  test("macOS: ad-hoc подпись, hardened runtime, dmg без явной архитектуры, без нотаризации", () => {
    expect(cfg.mac.identity).toBe("-");
    expect(cfg.mac.hardenedRuntime).toBe(true);
    // архитектуру выбирает desktop:dist флагом по хосту; явный arch его перебивал,
    // и раннеры собирали оба dmg, которые портили друг друга в релизе
    expect(cfg.mac.target).toEqual(["dmg"]);
    expect(cfg.mac.notarize).toBe(false);
  });

  test("entitlements: ровно нужный набор", () => {
    expect(cfg.mac.entitlements).toBe("build/entitlements.mac.plist");
    expect(cfg.mac.entitlementsInherit).toBe("build/entitlements.mac.plist");
    expect(cfg.mac.extendInfo.NSMicrophoneUsageDescription).toContain("диктовки");
    const plist = readFileSync(join(root, cfg.mac.entitlements), "utf8");
    const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
    expect(keys).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
      "com.apple.security.device.audio-input",
    ]);
  });

  test("Windows: nsis без админа с выбором папки и portable zip", () => {
    expect(cfg.win.target).toEqual(["nsis", "zip"]);
    expect(cfg.win.extraFiles).toBeUndefined();
    expect(cfg.win.extraResources).toContainEqual({
      from: "resources/native/LunaNotify.exe",
      to: "LunaNotify.exe",
    });
    const uninstall = readFileSync(join(root, cfg.nsis.include), "utf8");
    expect(uninstall).toMatch(/IfNot.*isUpdated/);
    expect(uninstall).toContain('"$INSTDIR\\resources\\luna\\luna.exe" path remove');
    expect(cfg.nsis.perMachine).toBe(false);
    expect(cfg.nsis.oneClick).toBe(false);
    expect(cfg.nsis.allowToChangeInstallationDirectory).toBe(true);
  });

  test("публикация и автообновление отключены", () => {
    expect("publish" in cfg).toBe(true);
    expect(cfg.publish).toBeNull();
    expect(cfg.afterPack).toBeUndefined();
  });

  test("иконки и entitlements на месте", () => {
    for (const f of ["icon.png", "icon.icns", "icon.ico", "entitlements.mac.plist"]) {
      expect(existsSync(join(root, "build", f))).toBe(true);
    }
  });
});
