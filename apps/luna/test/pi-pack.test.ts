import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtinEnv, discover, loadBody } from "@luna/core";
import { piSpec, readPiPack } from "../src/extensions/pi-pack.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const service = {
  name: "demo",
  prefix: "DEMO_",
  ping: "demo_ping",
  url: "https://example.invalid",
  title: "Service",
  description: "Sample",
};
test("PI: встроенный скил сохраняет тело и ссылку на исходный каталог", () => {
  const { tmp } = makeEnv();
  try {
    expect(readPiPack(tmp)).toBeNull();
    const dir = join(tmp, "skills", "common", "sample");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(tmp, "python"));
    writeFileSync(join(tmp, "inventory.json"), "{}");
    writeFileSync(join(tmp, "python", "python.exe"), "");
    const path = join(dir, "SKILL.md");
    writeFileSync(path, "---\nname: sample\ndescription: Example\n---\noriginal\n");
    const pack = readPiPack(tmp);
    if (!pack) throw Error("Missing pack");
    expect(pack.servers.map((s) => s.name)).toEqual(["wireshark", "ida"]);
    mkdirSync(join(tmp, "demo-mcp"));
    writeFileSync(join(tmp, "demo-mcp", "server.py"), "");
    writeFileSync(join(tmp, "service.json"), JSON.stringify(service));
    writeFileSync(join(tmp, "edition.txt"), "public");
    expect(readPiPack(tmp)?.service).toBeNull();
    writeFileSync(join(tmp, "edition.txt"), "closed");
    expect(readPiPack(tmp)?.servers.map((s) => s.name)).toEqual(["demo", "wireshark", "ida"]);
    const dirs = [
      { dir: join(tmp, "user-skills"), root: tmp, scope: "user" as const, embedded: pack.skills },
    ];
    expect(discover(dirs)[0]?.path).toBe(dir);
    expect(loadBody("sample", dirs)).toBe("original\n");
  } finally {
    cleanup(tmp);
  }
});
test("PI: отдельные настройки Demo и изоляция дочерних процессов", () => {
  const { tmp } = makeEnv();
  try {
    const file = join(tmp, "mcp.json");
    const parent = {
      DEMO_TOKEN: "parent",
      KEY: "fake-token",
      OTHER_SECRET: "hidden",
      IDADIR: "test-directory",
    };
    writeFileSync(
      file,
      JSON.stringify({
        builtinEnv: {
          demo: { DEMO_TOKEN: `\${KEY}`, DEMO_VERIFY_SSL: false, UNKNOWN: "hidden" },
        },
      }),
    );
    const cfg = builtinEnv(file, "demo", parent);
    const fm = piSpec(tmp, "demo", parent, cfg, service);
    expect(fm.command).toBe(join(tmp, "python", "python.exe"));
    expect(fm.args).toEqual(["-E", "-s", "-X", "utf8", join(tmp, "demo-mcp", "server.py")]);
    expect(fm.env).toEqual({ DEMO_TOKEN: "fake-token", DEMO_VERIFY_SSL: "false" });
    const ws = piSpec(tmp, "wireshark", parent);
    expect(ws.args).toContain("analysis");
    expect(ws.env).not.toHaveProperty("DEMO_TOKEN");
    const ida = piSpec(tmp, "ida", parent);
    expect(ida.env).toMatchObject({ IDADIR: "test-directory" });
    expect(ida.env).not.toHaveProperty("DEMO_TOKEN");
  } finally {
    cleanup(tmp);
  }
});
