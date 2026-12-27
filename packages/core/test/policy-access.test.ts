import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccessLevel, Policy, parseAccess, Rules, Workspace } from "../src/index.ts";

const tool = (name: string, extra: Record<string, unknown> = {}) =>
  ({ name, mutating: !["read_file", "ls", "glob", "grep"].includes(name), ...extra }) as never;

function setup(access: AccessLevel, rules: Record<string, string[]> = {}) {
  const root = mkdtempSync(join(tmpdir(), "доступ-"));
  const outside = mkdtempSync(join(tmpdir(), "снаружи-"));
  writeFileSync(join(outside, "notes.txt"), "x");
  let level = access;
  const workspace = new Workspace(root, { allowOutside: () => level === "full" });
  const policy = new Policy({ rules: new Rules(rules), workspace, access: () => level });
  return {
    root,
    outside,
    policy,
    workspace,
    set: (next: AccessLevel) => {
      level = next;
    },
    done: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    },
  };
}

describe("parseAccess", () => {
  test("четыре уровня, остальное — null", () => {
    expect(["ask", "edits", "auto", "full"].map(parseAccess)).toEqual([
      "ask",
      "edits",
      "auto",
      "full",
    ]);
    expect(parseAccess("yolo")).toBeNull();
    expect(parseAccess(1)).toBeNull();
  });
});

describe("уровни доступа", () => {
  test("ask: чтение без вопроса, правка спрашивает", () => {
    const s = setup("ask");
    expect(s.policy.check(tool("read_file"), { file_path: "a.txt" }).action).toBe("allow");
    expect(s.policy.check(tool("write_file"), { file_path: "a.txt", content: "" }).action).toBe(
      "ask",
    );
    s.done();
  });

  test("edits: правка в проекте без вопроса, команды и удаление спрашивают", () => {
    const s = setup("edits");
    expect(s.policy.check(tool("edit_file"), { file_path: "a.txt" }).action).toBe("allow");
    expect(s.policy.check(tool("execute"), { command: "ls" }).action).toBe("ask");
    expect(s.policy.check(tool("delete"), { path: "a.txt" }).action).toBe("ask");
    s.done();
  });

  test("edits: правило ask для пути по-прежнему спрашивает", () => {
    const s = setup("edits", { ask: ["write:src/**"] });
    expect(s.policy.check(tool("write_file"), { file_path: "src/x.ts", content: "" }).action).toBe(
      "ask",
    );
    s.done();
  });

  test("auto: пользовательский approvalTools действует и для дочерней политики", () => {
    const approvalTools = new Set(["custom_flow", "read_file"]);
    const parent = new Policy({ access: "auto", approvalTools });
    for (const policy of [parent, parent.child(), new Policy({ yolo: true, approvalTools })]) {
      for (const name of approvalTools) {
        expect(policy.check(tool(name), {})).toMatchObject({ action: "ask", request: { name } });
      }
      expect(policy.check(tool("ls"), {}).action).toBe("allow");
      expect(policy.check(tool("delete"), { path: "a" }).action).toBe("ask");
      expect(policy.check(tool("execute"), { command: "git push" }).action).toBe("ask");
    }
  });

  test("auto: requiresApproval сохраняет вопрос и для обычных правок и команд", () => {
    const policy = new Policy({ access: "auto" });
    for (const name of ["write_file", "edit_file", "execute"]) {
      const args = name === "execute" ? { command: "ls" } : { file_path: "a.txt" };
      expect(policy.check(tool(name, { requiresApproval: true }), args).action).toBe("ask");
    }
  });

  test("auto: обычные правки и простые команды проходят без вопроса", () => {
    const policy = new Policy({ access: "auto" });
    for (const name of ["write_file", "edit_file"]) {
      expect(policy.check(tool(name), { file_path: "src/a.ts" }).action).toBe("allow");
    }
    for (const command of [
      "pwd",
      "ls -la",
      "git status",
      "git  diff\t--stat",
      "bun test",
      "pytest",
      "echo hello",
    ]) {
      expect([command, policy.check(tool("execute"), { command }).action]).toEqual([
        command,
        "allow",
      ]);
    }
  });

  test.each([
    "rm -rf build",
    "git reset --hard",
    "git diff --output=out",
    "bun test --update-snapshots",
    "unknown-tool",
    "sudo ls",
    "env git status",
    "sh -c 'ls'",
    "./ls",
    "ls > out",
    "ls && git status",
    "ls\nrm file",
    "git status | cat",
    "echo $(pwd)",
    "echo `pwd`",
    "ls '",
    "",
  ])("auto: спрашивает о команде вне списка %p", (command) => {
    const policy = new Policy({ access: "auto" });
    expect(policy.check(tool("execute"), { command })).toMatchObject({
      action: "ask",
      request: { name: "execute", args: { command } },
    });
  });

  test.each([
    "curl https://example.invalid/",
    "wget https://example.invalid/file",
    "ssh example.invalid",
    "scp a.txt example.invalid:/tmp/",
    "git fetch origin",
    "git push",
    "npm install",
    "bun install",
    "git status && curl https://example.invalid/",
  ])("auto и старый yolo спрашивают перед сетевой командой %p", (command) => {
    for (const policy of [new Policy({ access: "auto" }), new Policy({ yolo: true })]) {
      expect(policy.check(tool("execute"), { command })).toMatchObject({
        action: "ask",
        request: { name: "execute", args: { command } },
      });
    }
  });

  test("auto: разрешение одной сетевой команды не распространяется на другие", () => {
    const rules = new Rules({ allow: ["execute:git fetch origin"], deny: ["execute:git push *"] });
    const policy = new Policy({ access: "auto", rules });
    const check = (command: string) => policy.check(tool("execute"), { command }).action;
    expect(check("git fetch origin")).toBe("allow");
    expect(check("git fetch upstream")).toBe("ask");
    expect(check("git fetch origin && git push origin")).toBe("deny");
  });

  test("auto: правила пользователя, план и разовые подтверждения сохраняют приоритет", () => {
    const rules = new Rules({
      ask: ["execute:git status", "write:src/**"],
      deny: ["execute:ls *", "delete:keep"],
      allow: ["execute:my-check", "execute:ls *", "write:**"],
    });
    const policy = new Policy({ access: "auto", rules });
    expect(policy.check(tool("execute"), { command: "git status" }).action).toBe("ask");
    expect(policy.check(tool("execute"), { command: "ls" }).action).toBe("deny");
    expect(policy.check(tool("execute"), { command: "my-check" }).action).toBe("allow");
    expect(policy.check(tool("delete"), { path: "keep" }).action).toBe("deny");
    expect(policy.check(tool("edit_file"), { file_path: "src/a" }).action).toBe("ask");
    expect(policy.check(tool("write_file"), { file_path: ".luna.toml" }).action).toBe("ask");
    const plan = new Policy({ access: "auto", planMode: true, rules });
    expect(plan.check(tool("execute"), { command: "pwd" }).action).toBe("deny");
    const review = tool("send_file", { reviewOperation: () => ({}), describe: () => "send" });
    for (const access of ["auto", "full"] as const) {
      expect(new Policy({ access }).check(review, {})).toMatchObject({
        action: "ask",
        request: { suggested_rule: "", description: "send" },
      });
    }
  });

  test("уровень чата меняется и для уже созданной дочерней политики", () => {
    let level: AccessLevel = "ask";
    const parent = new Policy({ access: () => level });
    const child = parent.child();
    for (const access of ["ask", "edits", "auto", "full", "ask"] as const) {
      level = access;
      for (const policy of [parent, child]) {
        const guarded = access === "full" ? "allow" : "ask";
        expect(policy.check(tool("delete"), { path: "old.txt" }).action).toBe(guarded);
        expect(policy.check(tool("execute"), { command: "git clean -fd" }).action).toBe(guarded);
        expect(
          policy.check(tool("execute", { requiresApproval: true }), { command: "ls" }).action,
        ).toBe(guarded);
        expect(policy.check(tool("execute"), { command: "ls" }).action).toBe(
          access === "ask" || access === "edits" ? "ask" : "allow",
        );
      }
    }
  });

  test("full: правила ask не действуют, deny действует", () => {
    const s = setup("full", { ask: ["execute:rm *"], deny: ["fs:.env"] });
    expect(s.policy.check(tool("execute"), { command: "rm -rf x" }).action).toBe("allow");
    expect(s.policy.check(tool("read_file"), { file_path: ".env" }).action).toBe("deny");
    s.done();
  });

  test("full: MCP с requiresApproval без вопроса", () => {
    const s = setup("full");
    expect(s.policy.check(tool("crm_create", { requiresApproval: true }), {}).action).toBe("allow");
    s.done();
  });

  test("full: файл вне проекта — можно; ниже full — вне проекта нельзя", () => {
    const s = setup("full");
    const path = join(s.outside, "notes.txt");
    expect(() => s.workspace.resolve(path)).not.toThrow();
    expect(s.policy.check(tool("write_file"), { file_path: path, content: "" }).action).toBe(
      "allow",
    );
    s.set("auto");
    expect(() => s.workspace.resolve(path)).toThrow(/outside the project/);
    s.done();
  });

  test("full: deny по абсолютному пути ловит и прямой путь, и путь через ..", () => {
    const s = setup("full");
    mkdirSync(join(s.outside, ".ssh"));
    // настоящий путь: на macOS tmpdir — симлинк /var → /private/var
    const secret = realpathSync(join(s.outside, ".ssh"));
    writeFileSync(join(secret, "id_rsa"), "k");
    const rules = new Rules({ deny: [`fs:${secret.replaceAll("\\", "/")}/**`] });
    const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
    expect(policy.check(tool("read_file"), { file_path: join(secret, "id_rsa") }).action).toBe(
      "deny",
    );
    const viaDots = join(s.root, "..", secret.split(/[\\/]/).slice(-2).join("/"), "id_rsa");
    expect(policy.check(tool("read_file"), { file_path: viaDots }).action).toBe("deny");
    s.done();
  });

  test("full: симлинк из проекта наружу разрешается в настоящий путь и попадает под deny", () => {
    const s = setup("full");
    writeFileSync(join(s.outside, "secret.txt"), "k");
    const secret = realpathSync(join(s.outside, "secret.txt"));
    symlinkSync(secret, join(s.root, "link.txt"));
    const rules = new Rules({ deny: [`fs:${secret.replaceAll("\\", "/")}`] });
    const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
    expect(policy.check(tool("read_file"), { file_path: "link.txt" }).action).toBe("deny");
    s.done();
  });

  test("full: deny, записанный не настоящим путём (симлинк, 8.3), ловит настоящий путь", () => {
    // субъект правила в `full` — настоящий путь (`realpath`), а пользователь пишет путь так,
    // как его видит: через симлинк (`/tmp` → `/private/tmp` на macOS) или короткое имя 8.3
    // Windows (`RUNNER~1`). Такое deny-правило не должно молча пропускать файл
    const s = setup("full");
    mkdirSync(join(s.outside, ".ssh"));
    writeFileSync(join(s.outside, ".ssh", "id_rsa"), "k");
    const links = mkdtempSync(join(tmpdir(), "ссылки-"));
    const alias = join(links, "наружу");
    // `junction` — ссылка на каталог без прав администратора на Windows; на POSIX тип не важен
    symlinkSync(s.outside, alias, "junction");
    const real = join(realpathSync(s.outside), ".ssh", "id_rsa");
    for (const pattern of [`${alias}/.ssh/**`, `${alias}/.ssh/id_rsa`, `${alias}/.ssh/id_*`]) {
      const rules = new Rules({ deny: [`fs:${pattern.replaceAll("\\", "/")}`] });
      const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
      for (const path of [real, join(alias, ".ssh", "id_rsa")]) {
        expect([
          pattern,
          path,
          policy.check(tool("read_file"), { file_path: path }).action,
        ]).toEqual([pattern, path, "deny"]);
      }
    }
    rmSync(links, { recursive: true, force: true });
    s.done();
  });

  test("full: deny `~/.ssh/**` ловит настоящий файл в домашнем каталоге и путь через симлинк", () => {
    const s = setup("full");
    // временный домашний каталог вместо настоящего `~`
    const home = join(s.outside, "дом");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id_rsa"), "k");
    writeFileSync(join(home, ".env"), "k");
    symlinkSync(join(home, ".ssh", "id_rsa"), join(s.root, "ключ.txt"));
    const rules = new Rules({ deny: ["fs:~/.ssh/**", "fs:~/.env"], home });
    const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
    const real = realpathSync(home);
    for (const path of [
      join(home, ".ssh", "id_rsa"),
      join(real, ".ssh", "id_rsa"),
      join(home, ".env"),
      "ключ.txt",
    ]) {
      expect([path, policy.check(tool("read_file"), { file_path: path }).action]).toEqual([
        path,
        "deny",
      ]);
    }
    // другие файлы дома и файлы проекта — как раньше
    expect(policy.check(tool("read_file"), { file_path: join(home, "notes.txt") }).action).toBe(
      "allow",
    );
    expect(policy.check(tool("read_file"), { file_path: ".ssh/id_rsa" }).action).toBe("allow");
    // шаблон как записан по-прежнему ловит субъект `~/.ssh/…` (через `Workspace` `~` — это
    // настоящий дом хоста, поэтому сверка прямо правилами)
    expect(rules.match("read_file", { file_path: "~/.ssh/id_rsa" })).toBe("deny");
    s.done();
  });

  test("ниже full правило `~/…` ведёт себя как раньше", () => {
    const s = setup("auto");
    const home = join(s.outside, "дом");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    const outside = join(home, ".ssh", "id_rsa");
    const plain = new Policy({ workspace: s.workspace, access: "auto" });
    const rules = new Rules({ deny: ["fs:~/.ssh/**"], home });
    const policy = new Policy({ rules, workspace: s.workspace, access: "auto" });
    for (const path of [outside, ".ssh/id_rsa", "notes.txt"]) {
      expect([path, policy.check(tool("read_file"), { file_path: path }).action]).toEqual([
        path,
        plain.check(tool("read_file"), { file_path: path }).action,
      ]);
    }
    s.done();
  });

  test("раскрытые шаблоны — только для пути вне проекта в full, не по виду строки", () => {
    // ниже `full` внешний путь Windows приходит в правила как `C:/…` (`relPath`) — по виду
    // абсолютный; раскрывать для него `~/…` нельзя, решает только `Policy`
    const seen: [string, unknown, boolean | undefined][] = [];
    class Spy extends Rules {
      override match(t: string, a: Record<string, unknown>, o: { outside?: boolean } = {}) {
        seen.push([t, a.file_path, o.outside]);
        return super.match(t, a, o);
      }
    }
    const win = { windows: true } as const;
    const s = setup("auto");
    const rules = new Spy({ deny: ["fs:~/.ssh/**"], home: s.outside }, win);
    for (const level of ["ask", "edits", "auto"] as const) {
      seen.length = 0;
      const policy = new Policy({ rules, workspace: s.workspace, access: level, platform: win });
      policy.check(tool("read_file"), { file_path: "C:\\Users\\u\\.ssh\\id_rsa" });
      expect(seen).toEqual([["read_file", "C:/Users/u/.ssh/id_rsa", false]]);
    }
    // в `full` настоящий путь вне проекта — `outside: true`; путь проекта — нет
    seen.length = 0;
    s.set("full"); // `Workspace` из `setup` пускает наружу только на уровне `full`
    const full = new Policy({ rules, workspace: s.workspace, access: "full" });
    full.check(tool("read_file"), { file_path: join(s.outside, "notes.txt") });
    full.check(tool("read_file"), { file_path: "a.txt" });
    expect(seen.map(([, , outside]) => outside)).toEqual([true, false]);
    s.done();
  });

  test("edits: MCP с requiresApproval спрашивает", () => {
    const s = setup("edits");
    expect(s.policy.check(tool("crm_create", { requiresApproval: true }), {}).action).toBe("ask");
    s.done();
  });

  test("full: якорь на файл вне проекта: правка изменившегося файла отклоняется", () => {
    const s = setup("full");
    const path = join(s.outside, "notes.txt");
    s.policy.after("read_file", { file_path: path }, true);
    writeFileSync(path, "changed");
    const verdict = s.policy.check(tool("write_file"), { file_path: path, content: "" });
    expect(verdict.action).toBe("deny");
    expect(verdict.action === "deny" && verdict.message).toMatch(/has changed on disk/);
    s.done();
  });

  test("full: якорь вне проекта не путается с <root>/<тот же путь>", () => {
    const s = setup("full");
    const path = join(s.outside, "notes.txt");
    // `<root>/<тот же путь>`: на Windows без буквы диска — `C:` внутри пути недопустимо
    const twin = join(s.root, path.replace(/^[A-Za-z]:/, ""));
    mkdirSync(join(twin, ".."), { recursive: true });
    writeFileSync(twin, "двойник");
    s.policy.after("read_file", { file_path: path }, true);
    writeFileSync(twin, "двойник изменён"); // файл проекта меняется, внешний — нет
    expect(s.policy.check(tool("write_file"), { file_path: path, content: "" }).action).toBe(
      "allow",
    );
    s.done();
  });

  test("режим плана запрещает правки даже в full", () => {
    const root = mkdtempSync(join(tmpdir(), "план-"));
    const policy = new Policy({ workspace: new Workspace(root), access: "full", planMode: true });
    expect(policy.check(tool("write_file"), { file_path: "a.txt", content: "" }).action).toBe(
      "deny",
    );
    rmSync(root, { recursive: true, force: true });
  });

  test("yolo без access — это auto", () => {
    expect(new Policy({ yolo: true }).level).toBe("auto");
    for (const access of ["ask", "edits"] as const) {
      expect(new Policy({ yolo: true, access }).level).toBe(access);
    }
    expect(new Policy({}).level).toBe("ask");
  });
});

describe("файлы управления Luna (.luna.toml, .luna/**)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["write_file", { file_path: ".luna.toml", content: '[agent]\naccess = "auto"' }],
    ["edit_file", { file_path: ".luna/permissions.toml", old_string: "a", new_string: "b" }],
    ["write_file", { file_path: "./.luna/mcp.json", content: "{}" }],
    ["write_file", { file_path: "src/../.luna.toml", content: "" }],
    ["delete", { path: ".luna/permissions.toml" }],
    ["delete", { path: ".luna" }],
    ["delete", { path: "." }],
  ];

  for (const level of ["edits", "auto"] as const) {
    test(`${level}: правка и удаление файлов управления спрашивают`, () => {
      const s = setup(level);
      for (const [name, args] of cases) {
        expect([name, s.policy.check(tool(name), args).action]).toEqual([name, "ask"]);
      }
      // обычные файлы — как раньше
      expect(s.policy.check(tool("write_file"), { file_path: "a.txt", content: "" }).action).toBe(
        "allow",
      );
      expect(s.policy.check(tool("write_file"), { file_path: ".lunarc", content: "" }).action).toBe(
        "allow",
      );
      s.done();
    });
  }

  test("edits: allow-правило не снимает вопрос для файлов управления", () => {
    const s = setup("edits", { allow: ["write:**"] });
    expect(
      s.policy.check(tool("write_file"), { file_path: ".luna.toml", content: "" }).action,
    ).toBe("ask");
    s.done();
  });

  test("deny-правило по-прежнему отказывает", () => {
    const s = setup("auto", { deny: ["write:.luna.toml"] });
    expect(
      s.policy.check(tool("write_file"), { file_path: ".luna.toml", content: "" }).action,
    ).toBe("deny");
    s.done();
  });

  test("full: файлы управления без вопроса", () => {
    const s = setup("full");
    expect(
      s.policy.check(tool("write_file"), { file_path: ".luna.toml", content: "" }).action,
    ).toBe("allow");
    s.done();
  });
});

describe("файлы управления: обходы Windows (точки, пробелы, NTFS-потоки, 8.3)", () => {
  const variants = [
    ".luna.toml.",
    ".luna.toml ",
    ".luna.toml. . ",
    ".luna./x.toml",
    ".luna /permissions.toml",
    ".luna.toml::$DATA",
    ".luna.toml:stream",
    ".luna/mcp.json::$DATA",
    "LUNA~1.TOM",
    "luna~2",
    "LUNA~1/permissions.toml",
    ".LUNA.TOML",
  ];
  for (const path of variants) {
    test(`edits: write_file ${JSON.stringify(path)} спрашивает`, () => {
      const s = setup("edits");
      expect(s.policy.check(tool("write_file"), { file_path: path, content: "" }).action).toBe(
        "ask",
      );
      s.done();
    });
  }

  test("обычные имена не затронуты", () => {
    const s = setup("edits");
    for (const path of ["luna.md", "src/.lunatic.ts", "docs/.luna.toml.md", "luna~x.txt"]) {
      expect([
        path,
        s.policy.check(tool("write_file"), { file_path: path, content: "" }).action,
      ]).toEqual([path, "allow"]);
    }
    s.done();
  });
});
