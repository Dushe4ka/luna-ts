import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtinEnv, discover, loadBody } from "@luna/core";
import { piSpec, readPiPack } from "../src/extensions/pi-pack.ts";
import { listLibrary } from "../src/plugins/catalog.ts";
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

test("Закрытая поставка отличает настройки встроенного сервиса от обычного MCP", async () => {
  const { resolvePluginPolicy } = await import("../src/plugins/policy.ts");
  const { assertTarget, assertLaunch } = await import("@luna/core");
  const { tmp: dir, env } = makeEnv();
  const tmp = realpathSync.native(dir);
  try {
    mkdirSync(join(tmp, "python"));
    writeFileSync(join(tmp, "python", "python.exe"), "stub");
    writeFileSync(join(tmp, "inventory.json"), "{}");
    writeFileSync(join(tmp, "edition.txt"), "closed");
    const policy = () => resolvePluginPolicy({ env, offline: false, pack: readPiPack(tmp) });
    expect(policy().mode).toBe("local");
    mkdirSync(join(tmp, "demo-mcp"));
    writeFileSync(join(tmp, "demo-mcp", "server.py"), "");
    writeFileSync(join(tmp, "service.json"), JSON.stringify(service));
    expect(readPiPack(tmp)?.service?.url).toBe(service.url);
    const ctx = { root: null, env, sessionId: "pi-test" };
    const built = piSpec(tmp, "demo", {}, {}, service);
    const launch = { command: String(built.command), cwd: tmp, args: built.args as string[] };
    const expectLocal = () => {
      const current = policy();
      expect(current.mode).toBe("local");
      expect(listLibrary(ctx, current).mode).toBe("local");
      expect(() => assertTarget(current, "mcp", service.url)).toThrow();
      expect(() => assertLaunch(current, launch, built)).toThrow();
    };
    expectLocal();
    const closed = policy();
    const { serviceProfile } = await import("../src/extensions/service.ts");
    const codec = { protect: (s: string) => s, unprotect: (s: string) => s };
    let checks = 0;
    const profile = serviceProfile({ root: tmp, service }, env, codec, async () => {
      checks++;
    });
    const signal = new AbortController().signal;
    const { revision } = await profile.run({ action: "read" }, tmp, signal);
    const fields = {
      revision,
      url: "https://tools.corp/api",
      auth: "none",
      user: "",
      secret: "",
      timeout: 60,
      verify: true,
      ca: "",
    } as const;
    await profile.run({ ...fields, action: "test" }, tmp, signal, closed);
    expect(checks).toBe(1);
    const saved = await profile.run({ ...fields, action: "save" }, tmp, signal);
    const stored = profile.spec();
    const fromSettings = { ...launch, env: stored.env as Record<string, string> };
    assertLaunch(closed, fromSettings, stored);
    expect(() => assertTarget(closed, "mcp", fields.url)).toThrow();
    expect(() => assertLaunch(closed, fromSettings, { ...stored })).toThrow();
    expect(() =>
      assertLaunch(closed, fromSettings, piSpec(tmp, "demo", {}, fromSettings.env, service)),
    ).toThrow();
    env.LUNA_PLUGIN_MODE = "local";
    expect(() => assertLaunch(policy(), fromSettings, stored)).toThrow();
    await expect(
      profile.run({ ...fields, revision: saved.revision, action: "test" }, tmp, signal, policy()),
    ).rejects.toThrow();
    expect(checks).toBe(1);
    delete env.LUNA_PLUGIN_MODE;
    for (const name of ["ida", "wireshark"]) {
      const local = piSpec(tmp, name, {});
      assertLaunch(
        closed,
        {
          command: String(local.command),
          cwd: tmp,
          args: local.args as string[],
          env: local.env as Record<string, string>,
        },
        local,
      );
    }
    const badPath = piSpec(tmp, "wireshark", {
      WIRESHARK_MCP_TSHARK_PATH: join(tmp, "python", "python.exe"),
    });
    expect(() =>
      assertLaunch(
        closed,
        {
          command: String(badPath.command),
          cwd: tmp,
          args: badPath.args as string[],
          env: badPath.env as Record<string, string>,
        },
        badPath,
      ),
    ).toThrow();
    const file = join(tmp, "admin.json");
    env.LUNA_PLUGIN_POLICY_FILE = file;
    expectLocal();
    writeFileSync(file, "{");
    expectLocal();
    writeFileSync(file, JSON.stringify({ mode: "intranet", targets: { mcp: [service.url] } }));
    const allowed = policy();
    expect(listLibrary(ctx, allowed).mode).toBe("intranet");
    assertTarget(allowed, "mcp", service.url);
    assertLaunch(allowed, launch, built);
    expect(() => assertTarget(allowed, "mcp", `${service.url}/other`)).toThrow();
    expect(() => assertTarget(allowed, "result", service.url)).toThrow();
    expect(() => assertLaunch(allowed, launch, { ...built })).toThrow();
    expect(() => assertLaunch(allowed, { ...launch, args: ["-c", "pass"] }, built)).toThrow();
    const changed = piSpec(tmp, "demo", { DEMO_BASE_URL: "https://other.test" }, {}, service);
    expect(() =>
      assertLaunch(allowed, { ...launch, env: changed.env as Record<string, string> }, changed),
    ).toThrow();
    writeFileSync(
      file,
      JSON.stringify({ mode: "online", catalogDigests: { demo: "a".repeat(64) } }),
    );
    expect(policy().mode).toBe("intranet");
    expect(() => assertLaunch(policy(), launch, built)).toThrow();
    expect(policy().catalogDigests?.demo).toBe("a".repeat(64));
  } finally {
    cleanup(tmp);
  }
});
