import { expect, spyOn, test } from "bun:test";
import { PackageManifest } from "@luna/protocol";
import { strToU8, zipSync } from "fflate";
import { readZip } from "../src/plugins/archive.ts";
import { checkDependencies, inspectPackage } from "../src/plugins/manifest.ts";

function files(input: Record<string, unknown>) {
  return new Map(
    Object.entries(input).map(([name, value]) => [
      name,
      strToU8(typeof value === "string" ? value : JSON.stringify(value)),
    ]),
  );
}
const skill = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Заметки\n${extra}\n---\nТекст`;
const schema = (version: string, kind = "plugin") =>
  `https://agent-plugins.org/schemas/${version}/${kind}.schema.json`;
const portable = (v = "1.0.0") => ({ name: "meeting-notes", version: "4.2.1", $schema: schema(v) });
const http = { url: "https://demo.invalid/mcp" };
const remote = { mcpServers: { notes: { ...http, type: "http" } } };
const codex = ".codex-plugin/plugin.json";
const claude = ".claude-plugin/plugin.json";

for (const version of ["1.0.0", "1.1.0"]) {
  test(`Agent Plugins ${version} определяет схему отдельно от версии пакета и не исполняет код`, () => {
    const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("process");
    });
    try {
      const m = inspectPackage(
        files({
          "plugin.json": portable(version),
          "skills/decisions/SKILL.md": skill("decisions"),
          "mcp.json": {
            $schema: schema(version, "mcp"),
            mcpServers: {
              reports: { type: "stdio", command: "./bin/reports.exe", args: ["--stdio"] },
            },
          },
          "bin/reports.exe": "data",
          "hooks.json": { run: "never" },
        }),
      );
      expect(PackageManifest.parse(m)).toMatchObject({
        name: "meeting-notes",
        format: "portable",
        version: "4.2.1",
      });
      expect(m.parts).toContainEqual(
        expect.objectContaining({
          kind: "skill",
          name: "decisions",
          path: "skills/decisions/SKILL.md",
        }),
      );
      expect(m.issues.join()).toMatch(/decisions.*не проверена/);
      expect(m.parts.filter((p) => p.kind === "skill" && p.issue)).toHaveLength(0);
      expect(m.parts.find((p) => p.name === "reports")?.server).toEqual({
        type: "stdio",
        command: "./bin/reports.exe",
        args: ["--stdio"],
      });
      expect(m.parts.some((p) => p.kind === "unsupported" && p.name.includes("hooks"))).toBe(true);
      expect(fetch.mock.calls.length + spawn.mock.calls.length).toBe(0);
    } finally {
      fetch.mockRestore();
      spawn.mockRestore();
    }
  });
}

test("неизвестная схема и поддельный домен не активируют компоненты", () => {
  for (const $schema of [
    schema("9.0.0"),
    "https://evil.invalid/1.1.0/plugin.schema.json",
    undefined,
  ]) {
    const m = inspectPackage(
      files({ "plugin.json": { ...portable(), $schema }, "mcp.json": remote }),
    );
    expect(m.parts.some((p) => p.kind !== "unsupported")).toBe(false);
    expect(m.issues.join()).toMatch(/схем/i);
  }
});
test("отдельный навык и отдельно выбранный JSON с MCP", () => {
  const m = inspectPackage(files({ "SKILL.md": skill("summary"), "refs/test.md": "x" }));
  expect(m).toMatchObject({ format: "skill", version: "local", name: "summary" });
  expect(m.parts[0]?.path).toBe("SKILL.md");
  const server = inspectPackage(files({ "custom.json": remote }));
  expect(server.format).toBe("mcp");
  expect(server.parts[0]?.server).toEqual({ ...http, type: "http" });
});
test("Codex подхватывает .mcp.json рядом с Apps, дубль сервера не создаётся", () => {
  const m = inspectPackage(
    files({
      [codex]: { name: "demo", mcpServers: "./config.json", apps: "./.app.json" },
      "config.json": remote,
      ".mcp.json": remote,
      ".app.json": { apps: { demo: { id: "fake" } } },
    }),
  );
  expect(m.format).toBe("codex");
  expect(m.parts.filter((p) => p.kind === "mcp")).toHaveLength(1);
  expect(m.parts.some((p) => p.kind === "unsupported" && /apps/i.test(p.name))).toBe(true);
});
test("только Apps требует адреса от поставщика", () => {
  const m = inspectPackage(files({ ".app.json": { apps: { example: { id: "demo" } } } }));
  expect(m.parts.every((p) => p.kind === "unsupported")).toBe(true);
  expect(m.issues.join()).toContain("адрес MCP");
});
test("Claude без манифеста требует явного выбора, умеет совмещать файлы и встроенный MCP", () => {
  const tree = files({
    "skills/a/SKILL.md": skill("a"),
    ".mcp.json": remote,
    "commands/a.md": "x",
  });
  expect(
    inspectPackage(tree, "claude")
      .parts.map((p) => p.kind)
      .sort(),
  ).toEqual(["mcp", "skill", "unsupported"]);
  const m = inspectPackage(
    files({
      [claude]: {
        name: "kit",
        mcpServers: [
          "./more.json",
          {
            local: { command: `\${CLAUDE_PLUGIN_ROOT}/run`, args: [`\${CLAUDE_PLUGIN_ROOT}/data`] },
          },
        ],
      },
      run: "x",
      "more.json": remote,
    }),
  );
  expect(m.parts.find((p) => p.name === "local")?.server).toEqual({
    type: "stdio",
    command: "./run",
    args: ["./data"],
  });
  expect(m.parts.find((p) => p.name === "notes")?.server?.url).toBe(http.url);
});
test("несколько форматов выбирают один вариант, расхождение блокирует выбор по умолчанию", () => {
  const mixed = {
    "plugin.json": portable(),
    [codex]: { name: "meeting-notes", version: "4.2.1" },
    "mcp.json": remote,
    ".mcp.json": remote,
  };
  const m = inspectPackage(files(mixed));
  expect(m.format).toBe("portable");
  expect(m.parts.filter((p) => p.kind === "mcp")).toHaveLength(1);
  const tree = files({ ...mixed, ".mcp.json": { mcpServers: { other: { command: "demo" } } } });
  const conflict = inspectPackage(tree);
  expect(conflict.parts.every((p) => p.kind === "unsupported")).toBe(true);
  expect(conflict.issues.join()).toMatch(/выберите/i);
  expect(inspectPackage(tree, "codex").parts.map((p) => p.name)).toEqual(["other"]);
  expect(inspectPackage(tree, "portable").parts.map((p) => p.name)).toEqual(["notes"]);
});
test("секреты и адреса с учётными данными блокируют импорт без вывода значений", () => {
  for (const entry of [
    { ...http, headers: { Authorization: "Bearer DUMMY" } },
    { command: "a", env: { API_KEY: "DUMMY" } },
    { url: "https://u:DUMMY@demo.invalid" },
    { url: "https://demo.invalid/?token=DUMMY" },
    { command: "a", args: ["--token", "DUMMY"] },
  ]) {
    expect(() => inspectPackage(files({ "mcp.json": { mcpServers: { bad: entry } } }))).toThrow(
      /секрет/i,
    );
  }
});
test("ссылки на окружение требуют привязки. SSE, переменные, выход из корня и нестрогие args недоступны", () => {
  const m = inspectPackage(
    files({
      "mcp.json": {
        mcpServers: {
          ref: { ...http, headers: { Authorization: `Bearer \${PRIVATE}` } },
          sse: { ...http, type: "sse" },
          bad: { command: `\${HOME}/bin` },
          abs: { command: "C:\\run" },
          esc: { command: "run", args: ["../x"] },
          str: { command: "run", args: "bad" },
          good: { command: "demo", env: { LOG_LEVEL: "info" } },
        },
      },
    }),
  );
  expect(m.parts.filter((p) => p.kind === "unsupported")).toHaveLength(6);
  expect(m.parts.find((p) => p.name === "good")?.server?.env).toEqual({ LOG_LEVEL: "info" });
  expect(JSON.stringify(m)).not.toContain("PRIVATE");
});
test("три навыка и сервер проверяются независимо по переданным возможностям", () => {
  const tree = files({
    "plugin.json": portable(),
    "skills/a/SKILL.md": skill("a", "allowed-tools: echo"),
    "skills/b/SKILL.md": skill("b", "allowed-tools: other"),
    "skills/c/SKILL.md": skill("c"),
    "mcp.json": remote,
  });
  const m = checkDependencies(tree, inspectPackage(tree), { commands: [], tools: ["echo"] });
  expect(m.parts).toHaveLength(4);
  expect(m.parts.find((p) => p.name === "a")?.issue).toBeUndefined();
  expect(m.parts.find((p) => p.name === "b")?.issue).toContain("other");
  expect(m.issues.join()).toMatch(/«c».*не проверена/);
  expect(m.parts.find((p) => p.name === "notes")?.kind).toBe("mcp");
});
test("пропуски видны в отчёте, неверные пути к компонентам не заменяются стандартными", async () => {
  const tree = await readZip(
    zipSync({ ".env": strToU8("dummy"), "SKILL.md": strToU8(skill("a")) }),
    new AbortController().signal,
  );
  expect(inspectPackage(tree).issues.join()).toContain(".env");
  expect(() => inspectPackage(files({ [codex]: { name: "kit", skills: "../skills" } }))).toThrow();
});

test("недопустимый тип транспорта и внешние параметры авторизации не превращаются в обычный HTTP", () => {
  const m = inspectPackage(
    files({
      "mcp.json": {
        mcpServers: {
          a: { ...http, type: ["http"] },
          b: { ...http, auth: { type: "external" } },
          c: { ...http, envHttpHeaders: { X: "NAME" } },
          d: { command: "node", envFile: ".env" },
        },
      },
    }),
  );
  expect(m.parts.every((p) => p.kind === "unsupported" && !p.server)).toBe(true);
});

test("обязательные метаданные и некорректные типы не заменяются значениями по умолчанию", () => {
  for (const doc of [
    { ...portable(), name: undefined },
    { ...portable(), version: null },
    { ...portable(), description: null },
  ]) {
    expect(() => inspectPackage(files({ "plugin.json": doc, "mcp.json": remote }))).toThrow();
  }
});
test("версионный выбор расположений не добавляет сервер из стандартного файла к явно выбранному", () => {
  const tree = files({
    "plugin.json": { ...portable("1.1.0"), skills: ["./handbook"], mcp: "./servers.json" },
    "handbook/one/SKILL.md": skill("one"),
    "skills/two/SKILL.md": skill("two"),
    "servers.json": remote,
    "mcp.json": { mcpServers: { other: { command: "demo" } } },
  });
  expect(
    inspectPackage(tree)
      .parts.map((p) => p.name)
      .sort(),
  ).toEqual(["notes", "one"]);
});
test("ссылка на отсутствующий локальный исполнитель отражена до запуска", () => {
  const m = inspectPackage(
    files({ "mcp.json": { mcpServers: { missing: { command: "./bin/demo" } } } }),
  );
  expect(m.parts[0]?.issue).toMatch(/не найден/i);
});
test("отсутствующая зависимость блокирует только соответствующий компонент", () => {
  const tree = files({
    "mcp.json": { mcpServers: { a: { command: "node" }, b: { command: "dummy" } } },
  });
  const m = checkDependencies(tree, inspectPackage(tree), { commands: ["node"], tools: [] });
  expect(m.parts.find((p) => p.name === "a")?.issue).toBeUndefined();
  expect(m.parts.find((p) => p.name === "b")?.issue).toMatch(/не найден/i);
});
test("лимит компонентов распространяется и на списки ссылок из манифеста", () => {
  const refs = Array.from({ length: 257 }, (_, i) => `./dir${i}`);
  expect(() => inspectPackage(files({ [codex]: { name: "kit", skills: refs } }))).toThrow();
});
test("конфигурация вне поддерживаемых полей 1.0 не подхватывает чужой стандартный сервер", () => {
  const tree = files({ "plugin.json": { ...portable(), mcp: "../mcp.json" }, "mcp.json": remote });
  expect(inspectPackage(tree).parts.some((p) => p.kind === "mcp")).toBe(false);
});
test("команды со ссылкой на секрет требуют привязки, незнакомый ключ не отражается", () => {
  const m = inspectPackage(
    files({
      "mcp.json": { mcpServers: { demo: { command: "demo", args: ["--token", `\${API_TOKEN}`] } } },
    }),
  );
  expect(m.parts[0]?.kind).toBe("unsupported");
  expect(m.parts[0]?.issue).toContain("привязка");
  expect(JSON.stringify(m)).not.toContain("API_TOKEN");
});

test("portable требует явный транспорт, standalone проверяет тип схемы и disabled", () => {
  for (const v of ["1.0.0", "1.1.0"]) {
    const m = inspectPackage(
      files({
        "plugin.json": portable(v),
        "mcp.json": { mcpServers: { a: http, b: { command: "run" } } },
      }),
    );
    expect(m.parts.some((p) => p.kind === "mcp")).toBe(false);
  }
  for (const doc of [
    { $schema: [schema("1.0.0", "mcp")], ...remote },
    { mcpServers: { notes: { ...http, disabled: "false" } } },
  ])
    expect(inspectPackage(files({ "mcp.json": doc })).parts.some((p) => p.kind === "mcp")).toBe(
      false,
    );
});
test("условия OAuth учитываются в обоих порядках и при выборе формата", () => {
  const restricted = { mcpServers: { notes: { ...http, oauth: {} } } };
  for (const [a, b] of [
    [remote, restricted],
    [restricted, remote],
  ] as const)
    expect(() =>
      inspectPackage(files({ [codex]: { name: "kit", mcpServers: a }, ".mcp.json": b })),
    ).toThrow();
  const mixed = files({
    "plugin.json": portable(),
    [codex]: { name: "meeting-notes", version: "4.2.1" },
    "mcp.json": { mcpServers: { notes: { ...http, type: "http" } } },
    ".mcp.json": restricted,
  });
  expect(inspectPackage(mixed).parts).toEqual([]);
});
test("явный выбор изолирует ошибку соседа, но секрет остаётся запретом", () => {
  const mixed = {
    "plugin.json": portable(),
    "skills/a/SKILL.md": skill("a"),
    [codex]: { name: 42 },
  };
  expect(inspectPackage(files(mixed), "portable").parts[0]?.name).toBe("a");
  expect(inspectPackage(files(mixed)).parts).toEqual([]);
  expect(() =>
    inspectPackage(files({ ...mixed, [codex]: { name: 42, API_KEY: "DUMMY" } }), "portable"),
  ).toThrow(/секрет/i);
  expect(
    inspectPackage(files({ ".app.json": {}, "skills/a/SKILL.md": skill("a") }), "claude").parts[0]
      ?.name,
  ).toBe("a");
});
test("диагностика проверяет зависимости навыка от пакета и инструмента, команды отдельно", () => {
  const tree = files({
    "plugin.json": portable(),
    "skills/a/SKILL.md": skill("a", "dependencies:\n  packages: [base]\n  tools: [echo]"),
    "mcp.json": { mcpServers: { srv: { type: "stdio", command: "missing-demo-cmd" } } },
  });
  expect(inspectPackage(tree).parts[1]?.issue).toBeTruthy();
  const available = { commands: [], tools: ["echo"], packages: ["base"] };
  expect(inspectPackage(tree, undefined, available).parts[0]?.issue).toBeUndefined();
  expect(inspectPackage(tree, undefined, { ...available, packages: [] }).parts[0]?.issue).toContain(
    "base",
  );
});
test.skipIf(process.platform === "win32")(
  "на POSIX файл с режимом хранения 0600 не объявляется готовой программой",
  () => {
    const tree = files({ "mcp.json": { mcpServers: { run: { command: "./run" } } }, run: "x" });
    expect(
      checkDependencies(tree, inspectPackage(tree), { commands: ["./run"], tools: [] }).parts[0]
        ?.issue,
    ).toBeTruthy();
  },
);
test("зависимость манифеста от другого пакета не удовлетворяется одноимённым инструментом", () => {
  const tree = files({
    "plugin.json": { ...portable(), dependencies: ["other"] },
    "skills/a/SKILL.md": skill("a"),
    "mcp.json": remote,
  });
  const manifest = inspectPackage(tree);
  const wrong = checkDependencies(tree, manifest, {
    commands: [],
    tools: ["other"],
    packages: ["other-kit"],
  });
  const active = checkDependencies(tree, manifest, {
    commands: [],
    tools: [],
    packages: ["other"],
  });
  expect(wrong.parts.filter((p) => p.issue?.includes("other"))).toHaveLength(2);
  expect(active.parts.filter((p) => !p.issue)).toHaveLength(2);
  expect(active.parts).toHaveLength(2);
});

test("T3 засчитывает инструменты только для того же MCP и способа входа", () => {
  const tree = files({
    "plugin.json": portable(),
    "skills/a/SKILL.md": skill("a", "allowed-tools: echo"),
    "mcp.json": remote,
  });
  const probe = { name: "notes", url: http.url, oauth: false, tools: ["echo"] };
  for (const checked of [
    { ...probe, url: "https://other.invalid/mcp" },
    { ...probe, oauth: true },
    { ...probe, name: "other" },
  ]) {
    expect(
      inspectPackage(tree, undefined, { commands: [], tools: [], probes: [checked] }).parts[0]
        ?.issue,
    ).toBeTruthy();
  }
  expect(
    inspectPackage(tree, undefined, { commands: [], tools: [], probes: [probe] }).parts[0]?.issue,
  ).toBeUndefined();
});
test("hasCommand проверяет только отсутствующие команды навыка и MCP", () => {
  const tree = files({
    "plugin.json": portable(),
    "skills/a/SKILL.md": skill("a", "dependencies:\n  commands: [known, util]"),
    "mcp.json": {
      mcpServers: {
        srv: { type: "stdio", command: "runner" },
        other: { type: "stdio", command: "known" },
        local: { type: "stdio", command: "./missing" },
      },
    },
  });
  const calls: string[] = [];
  const result = inspectPackage(tree, undefined, {
    commands: ["known"],
    tools: [],
    hasCommand: (name: string) => {
      calls.push(name);
      return true;
    },
  });
  expect(calls).toEqual(["util", "runner"]);
  expect(result.parts.filter((p) => p.issue).map((p) => p.name)).toEqual(["local"]);
});

test("макет Higgsfield: три навыка зависят от разных инструментов одного OAuth-сервера", () => {
  const url = "https://media.invalid/mcp";
  const tree = files({
    [codex]: { name: "media", version: "1.0.0", skills: "./skills/", mcpServers: "./.mcp.json" },
    ".mcp.json": { mcpServers: { media: { type: "http", url, oauth: true } } },
    ...Object.fromEntries(
      ["image", "video", "status"].map((name) => [
        "skills/" + name + "/SKILL.md",
        skill(name, "dependencies:\n  tools: [media_" + name + "]"),
      ]),
    ),
  });
  const available = (tools: string[], oauth = true) =>
    inspectPackage(tree, undefined, {
      commands: [],
      tools: [],
      probes: [{ name: "media", url, oauth, tools }],
    })
      .parts.filter((p) => p.kind === "skill" && !p.issue)
      .map((p) => p.name)
      .sort();
  const all = ["media_image", "media_status", "media_video"];
  expect(available(all, false)).toEqual([]);
  expect(available(["media_status"])).toEqual(["status"]);
  expect(available(all)).toEqual(["image", "status", "video"]);
});
