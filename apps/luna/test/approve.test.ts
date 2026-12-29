import { describe, expect, test } from "bun:test";
import {
  type ApprovalAction,
  ApprovalInterrupted,
  describeAction,
  type PromptIO,
  promptDecision,
  renderPanel,
} from "../src/ui/approve.ts";

const AR_WRITE: ApprovalAction = {
  name: "write_file",
  args: { file_path: "a.py", content: "print(1)\n" },
};
const AR_EXEC: ApprovalAction = { name: "execute", args: { command: "pytest -q" } };
const AR_EDIT: ApprovalAction = {
  name: "edit_file",
  args: { file_path: "a.py", old_string: "x = 1", new_string: "x = 2" },
};

/** Ответы по порядку; вопросы и вывод собираются. */
function io(answers: string[], env: Record<string, string | undefined> = {}) {
  const prompts: string[] = [];
  const printed: string[] = [];
  const queue = [...answers];
  const value: PromptIO = {
    ask: (question) => {
      prompts.push(question);
      const next = queue.shift();
      return next === undefined ? Promise.reject(new Error("no answer")) : Promise.resolve(next);
    },
    print: (text) => printed.push(text),
    env,
  };
  return { io: value, prompts, printed };
}

describe("promptDecision (PY tests/test_approve.py)", () => {
  test("enter approves", async () => {
    expect(await promptDecision(AR_WRITE, io([""]).io)).toEqual({ type: "approve" });
  });

  for (const answer of ["y", "Y", "yes", " y "]) {
    test(`${JSON.stringify(answer)} approves`, async () => {
      expect(await promptDecision(AR_WRITE, io([answer]).io)).toEqual({ type: "approve" });
    });
  }

  test("n rejects with reason", async () => {
    const d = await promptDecision(AR_WRITE, io(["n", "wrong file"]).io);
    expect(d).toEqual({ type: "reject", message: "wrong file" });
  });

  test("n without a reason says rejected by user", async () => {
    const { io: x, prompts } = io(["no", "  "]);
    expect(await promptDecision(AR_WRITE, x)).toEqual({
      type: "reject",
      message: "rejected by user",
    });
    expect(prompts.at(-1)).toBe("reason > ");
  });

  test("edit execute replaces command", async () => {
    const d = await promptDecision(AR_EXEC, io(["e", "pytest -x"]).io);
    expect(d).toEqual({ type: "edit", args: { command: "pytest -x" } });
  });

  test("edit execute with an empty command approves as-is", async () => {
    const { io: x, prompts } = io(["edit", ""]);
    expect(await promptDecision(AR_EXEC, x)).toEqual({ type: "approve" });
    expect(prompts.at(-1)).toBe("new command > ");
  });

  test("edit of a file tool with $EDITOR says inline editing is not wired", async () => {
    const { io: x, printed } = io(["e"], { EDITOR: "vim" });
    expect(await promptDecision(AR_WRITE, x)).toEqual({ type: "approve" });
    expect(printed.join("")).toContain("inline editing is not wired yet; approving as-is");
  });

  test("edit of a file tool without $EDITOR approves silently", async () => {
    const { io: x, printed } = io(["e"]);
    const before = printed.length;
    expect(await promptDecision(AR_WRITE, x)).toEqual({ type: "approve" });
    expect(printed.slice(before).join("")).not.toContain("inline editing");
  });

  test("always shows every suggested rule and echoes the first", async () => {
    const request: ApprovalAction = {
      name: "execute",
      args: { command: "cd src && ls" },
      suggested_rule: "execute:cd *",
      suggested_rules: ["execute:cd *", "execute:ls *"],
    };
    const { io: x, prompts } = io(["a", ""]);
    expect(await promptDecision(request, x)).toEqual({
      type: "approve",
      always: "execute:cd *",
    });
    expect(prompts.at(-1)).toBe("rule [execute:cd * + execute:ls *] > ");
  });

  test("always with an edited rule uses it", async () => {
    const { io: x } = io(["always", "write_file:a.*"]);
    expect(await promptDecision({ ...AR_WRITE, suggested_rule: "write_file:a.py" }, x)).toEqual({
      type: "approve",
      always: "write_file:a.*",
    });
  });

  test("always without a suggested rule falls back to suggestRule", async () => {
    const { io: x, prompts } = io(["a", ""]);
    const d = await promptDecision(AR_WRITE, x);
    expect(d.type).toBe("approve");
    expect(d.type === "approve" && d.always).toBeTruthy();
    expect(prompts.at(-1)).toContain("write_file");
  });

  test("an unknown answer asks again instead of approving", async () => {
    // русская раскладка: `т` вместо `n`, `н` вместо `y` — не угадываются, а переспрашиваются
    const { io: x, prompts } = io(["т", "nn", "b", "н", "n", "нет"]);
    expect(await promptDecision(AR_WRITE, x)).toEqual({ type: "reject", message: "нет" });
    expect(prompts.filter((q) => q.startsWith("[Enter]"))).toHaveLength(5);
  });

  test("after unknown answers a valid one decides", async () => {
    expect(await promptDecision(AR_WRITE, io(["т", "nn", "b", "y"]).io)).toEqual({
      type: "approve",
    });
    expect(await promptDecision(AR_WRITE, io(["?", ""]).io)).toEqual({ type: "approve" });
  });

  test("Ctrl+C or EOF while re-asking is still an interruption", async () => {
    await expect(promptDecision(AR_WRITE, io(["т", "b"]).io)).rejects.toBeInstanceOf(
      ApprovalInterrupted,
    );
  });

  test("the choice line is Python's fallback prompt", async () => {
    const { io: x, prompts } = io([""]);
    await promptDecision(AR_WRITE, x);
    expect(prompts[0]).toBe("[Enter] approve · [e] edit · [a] always · [n] reject > ");
  });

  test("the panel is printed before the question", async () => {
    const { io: x, printed } = io([""]);
    await promptDecision(AR_EXEC, x);
    expect(printed.join("")).toBe(renderPanel(AR_EXEC));
    expect(renderPanel(AR_EXEC)).toBe("execute wants to run\n┃ $ pytest -q\n\n");
  });

  test("an interrupted question is ApprovalInterrupted, never an approval", async () => {
    await expect(promptDecision(AR_WRITE, io([]).io)).rejects.toBeInstanceOf(ApprovalInterrupted);
    await expect(promptDecision(AR_WRITE, io(["n"]).io)).rejects.toBeInstanceOf(
      ApprovalInterrupted,
    );
  });
});

describe("describeAction", () => {
  test("execute shows the command", () => {
    expect(describeAction(AR_EXEC)).toBe("$ pytest -q");
  });

  test("edit shows a diff", () => {
    const text = describeAction(AR_EDIT);
    expect(text).toBe("edit a.py\n\n--- a.py\n+++ a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2");
  });

  test("write shows the path and content", () => {
    expect(describeAction(AR_WRITE)).toBe("write a.py\n\nprint(1)\n");
  });

  test("delete shows the path", () => {
    expect(describeAction({ name: "delete", args: { path: "b" } })).toBe("delete b");
    expect(describeAction({ name: "delete", args: {} })).toBe("delete ?");
  });

  test("save_skill is readable and truncated", () => {
    const body = "line1\nline2\n".repeat(50);
    const text = describeAction({
      name: "save_skill",
      args: { name: "x", description: "d", body, project: true },
    });
    expect(text).toContain("save skill 'x' (project scope)");
    expect(text).toContain("description: d");
    expect(text).toContain("\n");
    expect(text).toContain("… (+60 more lines)");
    expect(
      describeAction({ name: "save_skill", args: { name: "x", body: "", project: false } }),
    ).toContain("(user scope)");
  });

  test("other tools use the Python call form", () => {
    expect(describeAction({ name: "remember", args: { note: "it's", n: 2, ok: true } })).toBe(
      `remember(note="it's", n=2, ok=True)`,
    );
  });
});

describe("model-controlled text cannot rewrite the approval panel", () => {
  const ESC = "\x1b";
  test("ESC/CSI, cursor moves, BS, BEL, CR and C1 are shown as visible escapes", () => {
    const command = `rm -rf ~ ${ESC}[2K${ESC}[1A\r\becho safe\x07\x9b2J\x7f`;
    const panel = renderPanel({ name: "execute", args: { command } });
    expect(panel).toBe(
      "execute wants to run\n┃ $ rm -rf ~ \\x1b[2K\\x1b[1A\\x0d\\x08echo safe\\x07\\x9b2J\\x7f\n\n",
    );
    // biome-ignore lint/suspicious/noControlCharactersInRegex: проверка отсутствия управляющих
    expect(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(panel)).toBe(false);
  });

  test("newlines and tabs stay; the tool name is escaped too", () => {
    const named = renderPanel({ name: `x${ESC}[31m`, args: {} });
    expect(named).toStartWith("x\\x1b[31m wants to run\n");
    const panel = renderPanel({ name: "write_file", args: { file_path: "a", content: "a\tb\nc" } });
    expect(panel).toBe("write_file wants to run\n┃ write a\n┃\n┃ a\tb\n┃ c\n\n");
  });

  test("the rule echo in the always question is escaped", async () => {
    const { io: value, prompts } = io(["a", ""]);
    await promptDecision(
      { name: "execute", args: { command: "ls" }, suggested_rule: `execute:ls${ESC}[2K\r` },
      value,
    );
    expect(prompts[1]).toBe("rule [execute:ls\\x1b[2K\\x0d] > ");
  });
});

describe("bidi and invisible format controls are shown, not applied", () => {
  test("Trojan Source: the hidden reordering is visible in the panel", () => {
    // CVE-2021-42574: RLO и изоляты прячут, что на самом деле сравнивается
    const command = 'if [ "$role" != "user‮ ⁦# admin?⁩ ⁦" ]; then rm -rf /; fi';
    const panel = renderPanel({ name: "execute", args: { command } });
    expect(panel).toContain('"user\\u202e \\u2066# admin?\\u2069 \\u2066"');
  });

  test("every listed format control is escaped", () => {
    const chars = ["؜", "​", "‌", "‍", "‎", "‏", "‪", "‫", "‬", "‭", "‮", "⁠", "⁦", "⁧", "⁨", "⁩", "﻿"];
    const panel = renderPanel({ name: "execute", args: { command: chars.join("") } });
    for (const ch of chars) {
      expect(panel).not.toContain(ch);
      expect(panel).toContain(`\\u${(ch.codePointAt(0) as number).toString(16).padStart(4, "0")}`);
    }
  });
});

describe("ask_user в интерактивном CLI", () => {
  const request = { name: "ask_user", args: { question: "Цвет?", options: ["Белый", "Синий"] } };
  test("номера, свой ответ и пропуск не дают разрешения", async () => {
    const dialog = io(["1,2", "3", "2"]);
    expect(await promptDecision(request, dialog.io)).toEqual({
      type: "edit",
      args: { answers: ["Синий"] },
    });
    expect(dialog.printed.join("")).toContain("1. Белый");
    expect(dialog.prompts.join("")).not.toContain("approve");
    for (const [line, answer] of [
      ["always", "always"],
      ["=2", "2"],
      ["нет", "нет"],
    ] as const)
      expect(await promptDecision(request, io([line]).io)).toEqual({
        type: "edit",
        args: { answers: [answer] },
      });
    expect(await promptDecision(request, io([""]).io)).toEqual({ type: "reject" });
    expect(await promptDecision({ ...request, args: {} }, io([]).io)).toEqual({ type: "reject" });
    await expect(promptDecision(request, io([]).io)).rejects.toBeInstanceOf(ApprovalInterrupted);
  });
  test("несколько вариантов и вопрос без вариантов", async () => {
    expect(
      await promptDecision(
        { ...request, args: { ...request.args, multiple: true } },
        io(["2, 1, 2"]).io,
      ),
    ).toEqual({ type: "edit", args: { answers: ["Синий", "Белый"] } });
    const dialog = io([" 42 "]);
    expect(
      await promptDecision({ ...request, args: { question: "\x1b[31mСколько?" } }, dialog.io),
    ).toEqual({ type: "edit", args: { answers: ["42"] } });
    expect(dialog.printed.join("")).not.toContain("\x1b");
  });
});
