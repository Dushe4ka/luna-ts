import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileCatalog, type ProfileRecord, type ProfileSpec } from "@luna/protocol";
import { defaultConfig } from "../src/config/config.ts";
import type { ProviderSpec } from "../src/config/providers.ts";
import { setEnabled } from "../src/extensions/switches.ts";
import { componentKey, inventory } from "../src/profiles/inventory.ts";
import { builtins } from "../src/profiles/presets.ts";
import {
  type ProfileContext,
  profileCatalog,
  recipientKey,
  recipientsChanged,
  resolveProfile,
} from "../src/profiles/resolve.ts";

let root: string, user: string, project: string, ctx: ProfileContext;
const main = builtins()[0] as ProfileRecord;
const mcp = { kind: "mcp", scope: "user", name: "data" } as const;
const skill = { kind: "skill", scope: "user", name: "table" } as const;
function server(key: string, baseUrl: string): ProviderSpec {
  return {
    key,
    baseUrl,
    defaultModel: "local",
    api: "openai_chat",
    envVar: null,
    project: false,
    options: {},
  };
}
function profile(spec: Partial<ProfileSpec> = {}): ProfileRecord {
  return {
    ref: { scope: "user", id: "p" },
    revision: "r1",
    spec: { ...main.spec, capabilities: ["read"], ...spec },
  };
}
const read = (spec?: Partial<ProfileSpec>) => resolveProfile(profile(spec), ctx).card;
function servers(dir: string, mcpServers: Record<string, unknown>) {
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "profile-resolve-")));
  user = join(root, "config", "luna");
  project = join(root, ".luna");
  mkdirSync(user, { recursive: true });
  mkdirSync(project);
  ctx = {
    root,
    env: {
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
      LUNA_DB: join(root, "luna.db"),
    },
    config: {
      ...defaultConfig(root),
      provider: "lab",
      offline: true,
      customProviders: {
        lab: server("lab", "https://models.corp:8643/Proxy/v1"),
        small: server("small", "http://10.1.2.3:8888/v1"),
      },
    },
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("внутренний DNS, путь прокси, порт и summarize", () => {
  const a = read();
  expect(a.blocked).toEqual([]);
  expect(a.recipients).toHaveLength(1);
  expect(a.recipients[0]?.address).toContain("https://models.corp:8643");
  expect(read().reviewId).toBe(a.reviewId);
  ctx.config.customProviders.lab = server("lab", "https://models.corp:8643/proxy/v1");
  const b = read();
  expect(recipientsChanged(a.reviewId, b.reviewId)).toBe(true);
  ctx.config.roles.summarize = "small:brief";
  const c = read();
  expect(recipientsChanged(b.reviewId, c.reviewId)).toBe(true);
  expect(c.recipients.find((r) => r.role.includes("summarize"))?.model).toBe("brief");
  ctx.config.customProviders.small = server("small", "http://10.1.2.3:8889/v1");
  expect(recipientsChanged(c.reviewId, read().reviewId)).toBe(true);
});

test("strong через plan, исполнители через fast, роль или свою модель", () => {
  ctx.config.roles = { fast: "old", plan: "small:plan-model", vision: "image" };
  ctx.config.fastModel = "small:quick";
  writeFileSync(
    join(user, "subagents.toml"),
    '[subagent.helper]\nmodel="strong"\n[subagent.writer]\nmodel="writer-model"\n',
  );
  const card = read({ delegates: ["reviewer", "helper", "writer"] });
  const role = (name: string) => card.recipients.find((r) => r.model === name)?.role;
  expect(role("quick")).toContain("fast");
  expect(role("quick")).toContain("reviewer");
  expect(role("plan-model")).toContain("plan");
  expect(role("plan-model")).toContain("strong");
  expect(role("plan-model")).toContain("helper");
  expect(role("writer-model")).toContain("writer");
  expect(role("image")).toContain("vision");
  expect(role("local")).toContain("summarize");
  expect(card.recipients).toHaveLength(5);
});

test("Ollama сохраняет префикс, не подставляет localhost при ошибке и отклоняет непроверенный DNS", () => {
  ctx.config.provider = "ollama";
  ctx.env.OLLAMA_HOST = "http://10.0.1.1:1999/TOKEN_CANARY";
  const a = read();
  expect(a.blocked).toEqual([]);
  expect(JSON.stringify(a)).not.toContain("TOKEN_CANARY");
  ctx.env.OLLAMA_HOST = "http://10.0.1.1:1999/service";
  expect(recipientsChanged(a.reviewId, read().reviewId)).toBe(true);
  for (const host of ["http://unknown.corp", "not-a-host"]) {
    ctx.env.OLLAMA_HOST = host;
    expect(read().blocked.length).toBeGreaterThan(0);
    expect(JSON.stringify(read())).not.toContain("localhost");
  }
});

test("секреты адреса скрыты, проект не подтверждает внешний адрес офлайн даже для роли", () => {
  ctx.config.customProviders.lab = server(
    "lab",
    "https://TOKEN_CANARY:pass@models.corp/TOKEN_CANARY?q=TOKEN_CANARY#TOKEN_CANARY",
  );
  expect(JSON.stringify(profileCatalog([profile()], ctx))).not.toContain("TOKEN_CANARY");
  ctx.config.customProviders.lab = { ...server("lab", "https://unconfirmed.corp"), project: true };
  expect(read().blocked.length).toBeGreaterThan(0);
  ctx.config.provider = "small";
  ctx.config.roles.vision = "lab:vision";
  expect(read().blocked.length).toBeGreaterThan(0);
});

test("только настроенная пара, без подстановки или изменения исходного конфига", () => {
  const selected = { provider: "small", model: "local" };
  const catalog = profileCatalog([], ctx);
  expect(catalog.providers).toContainEqual(selected);
  expect(catalog.providers.some((p) => p.provider === "openai")).toBe(false);
  expect(resolveProfile(profile({ target: selected }), ctx).config).toMatchObject(selected);
  expect(ctx.config.provider).toBe("lab");
  for (const target of [
    { ...selected, provider: "unknown" },
    { ...selected, model: "unknown" },
    { ...selected, provider: "toString" },
  ]) {
    const card = read({ target });
    expect([...card.blocked, ...card.missing].length).toBeGreaterThan(0);
    expect(card.recipients).toEqual([]);
  }
});

test("подмена MCP, выключенный навык, отсутствующие зависимости и незаданные переменные различимы", () => {
  mkdirSync(join(user, "skills", "table"), { recursive: true });
  writeFileSync(
    join(user, "skills", "table", "SKILL.md"),
    "---\nname: table\ndescription: Table\n---\n",
  );
  setEnabled(root, ctx.env, skill, false);
  servers(user, {
    data: { command: "local" },
    incomplete: { command: "test", env: { TOKEN: `\${UNKNOWN}` } },
  });
  servers(project, { data: { command: "replacement" } });
  const record = profile({
    components: [
      mcp,
      { ...mcp, scope: "project" },
      skill,
      { ...mcp, name: "absent" },
      { ...mcp, name: "incomplete" },
    ],
    plugins: ["data"],
    delegates: ["lost"],
  });
  const { card } = resolveProfile(record, ctx);
  expect(card.available).toEqual([]);
  expect(card.blocked.join(" ")).toMatch(/конфликт/i);
  expect(card.blocked.join(" ")).toMatch(/выключ/i);
  expect(card.blocked.join(" ")).toMatch(/настрой/i);
  for (const name of ["absent", "lost", "data"]) expect(card.missing.join(" ")).toContain(name);
  const catalog = ProfileCatalog.parse(profileCatalog([record, main], ctx));
  expect(catalog.components.find((c) => c.name === skill.name)?.issue).toMatch(/выключ/i);
  expect(catalog.cards[1]?.record.spec.components).toEqual([{ ...mcp, scope: "project" }]);
  expect(catalog.cards[1]?.record.spec.delegates).toContain("reviewer");
  expect(catalog.cards[1]?.record.spec.plugins).toEqual([]);
  const personal = profileCatalog([main], { ...ctx, root: null });
  expect(personal.components.some((c) => c.scope === "project")).toBe(false);
  expect(personal.cards[0]?.available).toEqual([mcp]);
  expect(read({ components: [mcp] }).available).toEqual([mcp]);
  setEnabled(root, ctx.env, { ...mcp, scope: "project" }, false);
  expect(read({ components: [mcp] }).available).toEqual([mcp]);
  expect(resolveProfile(main, ctx).card.available).toEqual([]);
  servers(user, {});
  expect(read({ components: [mcp] }).blocked.join(" ")).toMatch(/конфликт/i);
});

test("замена команды меняет проверку, секреты и невыбранные серверы не попадают в карточку", () => {
  const transport = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  const spawn = spyOn(childProcess, "spawn").mockImplementation(() => {
    throw new Error("unexpected");
  });
  try {
    const selected = () => read({ components: [mcp] });
    servers(user, { data: { command: "first", args: ["TOKEN_CANARY"] } });
    const a = selected();
    expect(a.available).toEqual([mcp]);
    servers(user, {
      extra: { command: "other" },
      data: { command: "first", args: ["TOKEN_CANARY"] },
    });
    expect(selected().reviewId).toBe(a.reviewId);
    servers(user, { data: { command: "second" } });
    expect(selected().reviewId).not.toBe(a.reviewId);
    expect(JSON.stringify(a)).not.toContain("TOKEN_CANARY");
    expect([transport.mock.calls.length, spawn.mock.calls.length]).toEqual([0, 0]);
  } finally {
    transport.mockRestore();
    spawn.mockRestore();
  }
});

test("права, назначение тех же получателей и ревизия меняют только проверку", () => {
  const a = read();
  for (const record of [
    { ...profile(), revision: "r2" },
    profile({ capabilities: ["read", "write"] }),
    profile({ delegates: ["reviewer"] }),
  ]) {
    const { card } = resolveProfile(record, ctx);
    expect(card.reviewId).not.toBe(a.reviewId);
    expect(recipientsChanged(a.reviewId, card.reviewId)).toBe(false);
    expect(recipientKey(card)).toBe(recipientKey(a));
  }
  ctx.config.access = "full";
  expect(read().reviewId).not.toBe(a.reviewId);
  ctx.config.customProviders.lab = server("lab", "https://models.corp:8643/Other/v1");
  expect(recipientKey(read())).not.toBe(recipientKey(a));
});

test("порядок полей MCP не меняет проверку, замена маршрута меняет получателя", () => {
  servers(user, { data: { type: "http", url: "http://10.0.0.5:7000/First" } });
  const first = read({ components: [mcp] });
  servers(user, { data: { url: "http://10.0.0.5:7000/First", type: "http" } });
  expect(read({ components: [mcp] }).reviewId).toBe(first.reviewId);
  servers(user, { data: { url: "http://10.0.0.5:7000/first", type: "http" } });
  expect(recipientKey(read({ components: [mcp] }))).not.toBe(recipientKey(first));
});

test("перестановка ролей у тех же получателей требует проверки, но не меняет recipientKey", () => {
  ctx.config.roles = { fast: "small:x", plan: "small:y" };
  const a = read();
  ctx.config.roles = { fast: "small:y", plan: "small:x" };
  const b = read();
  expect(b.reviewId).not.toBe(a.reviewId);
  expect(recipientKey(a)).toBe(recipientKey(b));
});

test("повреждённый проектный MCP не блокирует профиль без подключений и не читается в личном режиме", () => {
  writeFileSync(join(project, "mcp.json"), "TOKEN_CANARY");
  const record = profile();
  const list = profileCatalog([record, main], ctx);
  expect(list.cards[0]).toEqual(read());
  expect(list.cards[1]?.blocked.length).toBeGreaterThan(0);
  expect(JSON.stringify(list)).not.toContain("TOKEN_CANARY");
  expect(resolveProfile(main, { ...ctx, root: null }).card.blocked).toEqual([]);
});

test("каталог остаётся в пределах протокола при переполненном Основном, превышение видно", () => {
  servers(
    user,
    Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, { command: "local" }])),
  );
  const list = profileCatalog([main], ctx);
  expect(list.components).toHaveLength(65);
  expect(list.cards[0]?.blocked.length).toBeGreaterThan(0);
  expect(ProfileCatalog.safeParse(list).success).toBe(true);
});

test("настроенные пресеты из временного хранилища и обязательный ключ своего сервера", () => {
  ctx.config.offline = false;
  writeFileSync(join(user, "credentials.toml"), '[openai]\napi_key="TOKEN_CANARY"\n');
  const list = profileCatalog([], ctx);
  expect(list.providers.some((p) => p.provider === "openai")).toBe(true);
  expect(JSON.stringify(list)).not.toContain("TOKEN_CANARY");
  ctx.config.customProviders.small = {
    ...server("small", "http://10.0.1.5"),
    envVar: "TEST_PRIVATE",
  };
  ctx.config.roles.summarize = "small:brief";
  expect(read().blocked.join(" ")).toMatch(/настрой/i);
  ctx.env.TEST_PRIVATE = "TOKEN_CANARY";
  const card = read();
  expect(card.blocked).toEqual([]);
  expect(JSON.stringify(card)).not.toContain("TOKEN_CANARY");
});

test("сравнение адресов не теряет регистр пути даже с безопасной подписью и параметрами", () => {
  ctx.config.customProviders.lab = server("lab", "https://models.corp:8643/Route?key=TOKEN_CANARY");
  const card = read();
  expect(JSON.stringify(card)).not.toContain("TOKEN_CANARY");
  ctx.config.customProviders.lab = server("lab", "https://models.corp:8643/route?key=TOKEN_CANARY");
  expect(recipientKey(read())).not.toBe(recipientKey(card));
});

test("разрешённые дополнительные модели динамических исполнителей видны только у Основного", () => {
  ctx.config.subagentsModels = ["local-worker"];
  ctx.config.subagentsDynamic = true;
  const cards = profileCatalog([main, profile({ delegates: ["researcher"] })], ctx).cards;
  expect(cards[0]?.recipients.some((r) => r.model === "local-worker")).toBe(true);
  expect(cards[1]?.recipients.some((r) => r.model === "local-worker")).toBe(false);
  ctx.config.subagentsDynamic = false;
  expect(resolveProfile(main, ctx).card.recipients.some((r) => r.model === "local-worker")).toBe(
    false,
  );
});

test("встроенный MCP проверяется по фактическому пути установки без запуска", () => {
  const ref = { scope: "builtin", kind: "mcp", name: "ida" } as const;
  const pack = {
    root,
    service: null,
    servers: [{ name: "ida", title: "IDA", description: "" }],
    skills: [],
  };
  const inspect = () => inventory(ctx, main, pack);
  const key = componentKey(ref);
  expect(inspect().components.get(key)?.issue).toMatch(/выключ/i);
  setEnabled(root, ctx.env, ref, true);
  ctx.env.IDADIR = join(root, "not-installed");
  expect(inspect().components.get(key)?.issue).toMatch(/настрой/i);
  const installed = (dir: string) => {
    ctx.env.IDADIR = join(root, dir);
    mkdirSync(ctx.env.IDADIR);
    for (const file of ["ida.exe", "idalib.dll"]) writeFileSync(join(ctx.env.IDADIR, file), "");
    return inspect();
  };
  const a = installed("one");
  expect(a.components.get(key)).toEqual(ref);
  expect(a.revisions.get(key)).not.toBe(installed("two").revisions.get(key));
});

test("плагин меняет reviewId по источнику и получателю, не по чужим разрешениям", () => {
  const record = profile({ plugins: ["pkg:source"] });
  const plugin = {
    dir: root,
    digest: "d",
    card: {
      id: "source",
      origin: "source",
      name: "report",
      version: "1",
      description: "",
      format: "mcp" as const,
      scope: "user" as const,
      installed: true,
      enabled: true,
      favorite: false,
      rollback: false,
      revision: "1",
      profiles: [record.ref],
      issues: [],
      parts: [
        {
          kind: "mcp" as const,
          name: "report",
          server: { type: "http" as const, url: "http://127.0.0.1:9010/v1" },
        },
      ],
    },
  };
  const readId = () => resolveProfile(record, ctx, [plugin]).card.reviewId;
  const first = readId();
  plugin.card.profiles.push(main.ref);
  expect(readId()).toBe(first);
  plugin.card.origin = "another";
  expect(readId()).not.toBe(first);
  const next = readId();
  (plugin.card.parts[0] as { server: { url: string } }).server.url = "http://127.0.0.1:9010/v2";
  expect(recipientsChanged(next, readId())).toBe(true);
});
