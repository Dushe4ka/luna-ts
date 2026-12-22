import { expect, spyOn, test } from "bun:test";
import type { PluginPolicy } from "@luna/core";
import { PluginCard } from "@luna/protocol";
import { curatedCards, curatedPackage } from "../src/plugins/curated.ts";
import { inspectPackage } from "../src/plugins/manifest.ts";

const online = { mode: "online" } as const;
const skills = [
  "minutes",
  "tables",
  "documents",
  "review",
  "research",
  "writing",
  "logs",
  "planning",
];
const publicKeys = ["exa", "hugging", "ms", "openai-developers"];
const tokenKeys = ["y-mail", "y-disk", "y-calendar", "y-meet", "github"];
const oauthKeys = [
  "notion",
  "todoist",
  "linear",
  "higgsfield",
  "firecrawl",
  "airtable",
  "clickup",
  "miro",
  "runway",
  "bitrix",
  "tavily",
  "granola",
  "gitlab",
  "monday-com",
  "atlassian-rovo",
  "stripe",
  "cloudflare",
  "supabase",
  "posthog",
  "context7",
];

test("стабильные id и разбор всех пакетов без сети и запуска MCP", () => {
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("process");
  });
  try {
    const cards = curatedCards(online);
    const keys = [...skills, ...publicKeys, ...tokenKeys, ...oauthKeys];
    expect(cards.map((c) => c.curated).sort()).toEqual(keys.sort());
    expect(new Set(cards.map((c) => c.name)).size).toBe(keys.length);
    for (const card of cards) {
      const { id, curated: key, name, description, version, format } = PluginCard.parse(card);
      if (!key) throw Error(id);
      expect(id).toBe(`luna:${key}:1.0.0`);
      expect(card).toMatchObject({ enabled: false, installed: false, profiles: [], issues: [] });
      const pkg = curatedPackage(id, online);
      if (!pkg) throw Error(id);
      expect(pkg.origin).toBe(card.origin);
      const manifest = inspectPackage(pkg.tree);
      expect(manifest).toMatchObject({ name, description, version, format });
      expect(manifest.parts).toHaveLength(1);
      const part = manifest.parts[0];
      expect(part?.issue).toBeUndefined();
      if (skills.includes(key)) {
        expect(manifest.parts).toEqual(card.parts);
        expect(part).toMatchObject({ kind: "skill", name: `luna-${key}` });
        continue;
      }
      expect(manifest.issues).toEqual([]);
      const url = card.parts[0]?.server?.url;
      if (!url) throw Error(key);
      const target = new URL(url);
      expect(target.protocol).toBe("https:");
      expect(target.href).toBe(target.origin + target.pathname);
      const oauth = oauthKeys.includes(key);
      const server = { type: "http", url, oauth } as const;
      expect(card.parts).toEqual([{ kind: "mcp", name: key, server }]);
      expect(JSON.parse(new TextDecoder().decode(pkg.tree.get("mcp.json")))).toEqual({
        mcpServers: { [key]: server },
      });
      // Адаптер нормализует URL и сохраняет только включённый OAuth.
      expect(part).toMatchObject({ kind: "mcp", name: key });
      expect(part?.server).toEqual({
        type: "http",
        url: target.href,
        ...(oauth ? { oauth: true } : {}),
      });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    spawn.mockRestore();
  }
});

test("точные адреса привязок токенов и отдельные пути OAuth", () => {
  const cards = curatedCards(online);
  for (const [key, url] of Object.entries({
    github: "https://api.githubcopilot.com/mcp/",
    todoist: "https://ai.todoist.net/mcp",
    firecrawl: "https://mcp.firecrawl.dev/v2/mcp-oauth",
    "y-mail": "https://mcp.360.yandex.net/v1/mail/mcp",
    "y-disk": "https://mcp.360.yandex.net/v1/disk/mcp",
    "y-calendar": "https://mcp.360.yandex.net/v1/calendar/mcp",
    "y-meet": "https://mcp.360.yandex.net/v1/telemost/mcp",

    "atlassian-rovo": "https://mcp.atlassian.com/v2/mcp",
    context7: "https://mcp.context7.com/mcp/oauth",
  })) {
    expect(cards.find((c) => c.curated === key)?.parts[0]?.server?.url).toBe(url);
  }
});

test("в закрытом контуре доступны только навыки, даже если адреса явно разрешены", () => {
  const remote = curatedCards(online).filter((c) => c.parts[0]?.kind === "mcp");
  const targets = { mcp: remote.map((c) => c.parts[0]?.server?.url ?? "") };
  for (const mode of ["local", "intranet"] as const) {
    const policy = { mode, targets };
    expect(curatedCards(policy).map((c) => c.curated)).toEqual(skills);
    for (const card of remote) {
      expect(() => curatedPackage(card.id, policy)).toThrow("policy_denied");
    }
    for (const card of curatedCards(policy)) {
      expect(curatedPackage(card.id, policy)).toEqual(curatedPackage(card.id, online));
    }
  }
});

test("список и прямой выбор проверяют назначение и точный путь из политики", () => {
  const policy: PluginPolicy = {
    mode: "online",
    targets: {
      mcp: [
        "https://mcp.exa.ai/mcp",
        "https://mcp.360.yandex.net/v1/mail/mcp",
        "https://mcp.firecrawl.dev/v2/mcp",
      ],
      oauth: ["https://mcp.notion.com/mcp"],
    },
  };
  const allowed = [...skills, "exa", "y-mail"];
  expect(
    curatedCards(policy)
      .map((c) => c.curated)
      .sort(),
  ).toEqual(allowed.sort());
  for (const card of curatedCards(online)) {
    if (card.curated && allowed.includes(card.curated)) {
      expect(curatedPackage(card.id, policy)).toBeDefined();
    } else {
      expect(() => curatedPackage(card.id, policy)).toThrow("policy_denied");
    }
  }
});
