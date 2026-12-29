/**
 * Модалки TUI (перенос `PY/luna/tui/approval_modal.py`, `pickers.py`, `key_modal.py`, тесты
 * `PY/tests/test_tui_approval_modal.py`, `test_tui_key_modal.py`, модальная часть
 * `test_tui_themes.py`, пикеры из `test_model_picker.py` и `test_tui_commands.py`) и слой модалок:
 * модалка поверх стриминга (Review Focus 3) и литералы в модалке (Review Focus 4).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerError } from "@luna/client";
import type { ApprovalRequest, CommandInfo, WireDecision } from "@luna/protocol";
import { FALLBACK_COMMANDS } from "@luna/react";
import { type CapturedSpan, type Renderable, TextAttributes } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useState } from "react";
import { GROUP_HEADER } from "../src/commands/base.ts";
import { LunaBanner } from "../src/tui/banner.tsx";
import { diffRoles } from "../src/tui/diff.tsx";
import { ChatInput } from "../src/tui/input.tsx";
import { ApprovalModal } from "../src/tui/modals/approval.tsx";
import { ChoiceModal, ThemeModal } from "../src/tui/modals/choice.tsx";
import { ConfirmModal } from "../src/tui/modals/confirm.tsx";
import { KeyModal } from "../src/tui/modals/key.tsx";
import { ModalLayer } from "../src/tui/modals/layer.tsx";
import { THUMB_CHAR } from "../src/tui/scroll.tsx";
import { buildTuiTheme, ThemeContext, type TuiTheme } from "../src/tui/theme.ts";
import { AUTO, loadThemes, type ThemeSpec } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-modals-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const ENV = { HOME: home, XDG_CONFIG_HOME: join(home, "cfg") };
const THEMES: ThemeSpec[] = loadThemes(ENV).themes;

function specById(id: string): ThemeSpec {
  const spec = THEMES.find((t) => t.id === id);
  if (spec === undefined) throw new Error(`нет темы ${id}`);
  return spec;
}

const themeById = (id: string): TuiTheme => buildTuiTheme(specById(id));
const DARK = themeById("moonlight");

type Setup = Awaited<ReturnType<typeof testRender>>;

/** Обёртка: тема, экран во всю ширину и слой модалок поверх `beneath`. */
function Frame(props: { theme?: TuiTheme; beneath?: ReactNode; children?: ReactNode }): ReactNode {
  return (
    <ThemeContext.Provider value={props.theme ?? DARK}>
      <box width="100%" height="100%" flexDirection="column" backgroundColor={DARK.color.bg}>
        {props.beneath}
        <ModalLayer>{props.children}</ModalLayer>
      </box>
    </ThemeContext.Provider>
  );
}

/** Отрисовать узел; `run` получает рендерер, рендерер уничтожается всегда. */
async function withRender(
  node: ReactNode,
  run: (setup: Setup) => Promise<void>,
  size: { width?: number; height?: number } = {},
): Promise<void> {
  const setup = await testRender(node, { width: size.width ?? 130, height: size.height ?? 36 });
  try {
    await draw(setup);
    await run(setup);
  } finally {
    act(() => setup.renderer.destroy());
  }
}

async function draw(setup: Setup): Promise<void> {
  await act(async () => {
    await setup.renderOnce();
  });
  await setup.renderOnce();
}

async function press(setup: Setup, fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn();
  });
  await draw(setup);
}

async function type(setup: Setup, text: string): Promise<void> {
  await press(setup, () => setup.mockInput.typeText(text));
}

async function enter(setup: Setup): Promise<void> {
  await press(setup, () => setup.mockInput.pressEnter());
}

async function tab(setup: Setup, shift = false): Promise<void> {
  await press(setup, () => setup.mockInput.pressTab(shift ? { shift: true } : undefined));
}

/** Esc приходит через ~20 мс (таймер парсера stdin). */
async function esc(setup: Setup): Promise<void> {
  await act(async () => {
    setup.mockInput.pressEscape();
    await Bun.sleep(50);
  });
  await draw(setup);
}

/** Дождаться асинхронного обработчика (сохранение ключа) и отрисовать кадр. */
async function settle(setup: Setup): Promise<void> {
  await act(async () => {
    await Bun.sleep(20);
  });
  await draw(setup);
}

const frame = (setup: Setup): string => setup.captureCharFrame();

/** Все спаны кадра. */
function spans(setup: Setup): CapturedSpan[] {
  return setup.captureSpans().lines.flatMap((line) => line.spans);
}

/** Спан, текст которого содержит `text`. */
function spanWith(setup: Setup, text: string): CapturedSpan {
  const found = spans(setup).find((s) => s.text.includes(text));
  if (found === undefined) throw new Error(`нет спана с ${JSON.stringify(text)}`);
  return found;
}

/** Спан с текстом ровно `text` (без пробелов по краям). */
function spanExact(setup: Setup, text: string): CapturedSpan {
  const found = spans(setup).find((s) => s.text.trim() === text);
  if (found === undefined) throw new Error(`нет спана ${JSON.stringify(text)}`);
  return found;
}

/** Ячейка кадра в позиции `(x, y)`: цвета и символ. */
function cellAt(setup: Setup, x: number, y: number): { char: string; span: CapturedSpan } {
  const line = setup.captureSpans().lines[y];
  if (line === undefined) throw new Error(`нет строки ${y}`);
  let col = 0;
  for (const span of line.spans) {
    const chars = Array.from(span.text);
    if (x < col + chars.length) return { char: chars[x - col] ?? "", span };
    col += chars.length;
  }
  throw new Error(`нет ячейки ${x},${y}`);
}

/** Позиция первого вхождения `text` в кадре. */
function find(setup: Setup, text: string): { x: number; y: number } {
  const rows = frame(setup).split("\n");
  for (let y = 0; y < rows.length; y++) {
    const x = (rows[y] ?? "").indexOf(text);
    if (x !== -1) return { x, y };
  }
  throw new Error(`нет ${JSON.stringify(text)} в кадре`);
}

const sameColor = (a: { toInts(): number[] }, b: { toInts(): number[] }): boolean =>
  a.toInts().join() === b.toInts().join();

/** Запрос подтверждения в форме провода. */
function req(name: string, args: Record<string, unknown>, extra = {}): ApprovalRequest {
  return { call_id: "c1", name, args, description: "", suggested_rule: "", ...extra };
}

const EXECUTE = req("execute", { command: "ls" });

/** Отрисовать модалку подтверждения; решения — в `decisions`. */
async function withApproval(
  request: ApprovalRequest,
  run: (setup: Setup, decisions: WireDecision[]) => Promise<void>,
  opts: { theme?: TuiTheme; width?: number; height?: number } = {},
): Promise<void> {
  const decisions: WireDecision[] = [];
  await withRender(
    <Frame {...(opts.theme ? { theme: opts.theme } : {})}>
      <ApprovalModal request={request} onDecide={(d) => decisions.push(d)} />
    </Frame>,
    (setup) => run(setup, decisions),
    opts,
  );
}

describe("ApprovalModal", () => {
  test("Enter на фокусе по умолчанию разрешает", async () => {
    await withApproval(EXECUTE, async (setup, decisions) => {
      await enter(setup);
      expect(decisions).toEqual([{ type: "approve" }]);
    });
  });

  test("кнопки по-русски, в одну строку, в порядке Tab; «Изменить» только для execute", async () => {
    await withApproval(EXECUTE, async (setup) => {
      const labels = ["Разрешить", "Разрешить всегда", "Изменить", "Отклонить"];
      const at = labels.map((l) => find(setup, ` ${l} `));
      expect(new Set(at.map((p) => p.y)).size).toBe(1);
      const xs = at.map((p) => p.x);
      expect(xs).toEqual([...xs].sort((a, b) => a - b));
      const hint = find(setup, "Будет сохранено:");
      expect(hint.y).toBeLessThan(at[0]?.y ?? 0);
    });
    await withApproval(req("delete", { file_path: "a" }), async (setup) => {
      expect(frame(setup)).not.toContain("Изменить");
      expect(frame(setup)).toContain("Отклонить");
    });
  });

  test("Tab и стрелки ходят по кнопкам по кругу, Enter нажимает выделенную", async () => {
    await withApproval(EXECUTE, async (setup, decisions) => {
      const focusedLabel = (): string => {
        const primary = DARK.color.primary;
        const hit = spans(setup).find(
          (s) => sameColor(s.bg, primary) && /[А-Яа-я]/.test(s.text) && s.text.trim() !== "",
        );
        return hit?.text.trim() ?? "";
      };
      const seen = [focusedLabel()];
      for (let i = 0; i < 4; i++) {
        await tab(setup);
        seen.push(focusedLabel());
      }
      await tab(setup, true);
      seen.push(focusedLabel());
      await press(setup, () => setup.mockInput.pressArrow("right"));
      seen.push(focusedLabel());
      await press(setup, () => setup.mockInput.pressArrow("left"));
      seen.push(focusedLabel());
      expect(seen).toEqual([
        "Разрешить",
        "Разрешить всегда",
        "Изменить",
        "Отклонить",
        "Разрешить",
        "Отклонить",
        "Разрешить",
        "Отклонить",
      ]);
      await enter(setup);
      expect(decisions).toEqual([{ type: "reject", message: "rejected in TUI" }]);
    });
  });

  test("«Разрешить всегда» берёт suggested_rule запроса", async () => {
    await withApproval(
      req("execute", { command: "ls -la" }, { suggested_rule: "execute:ls *" }),
      async (setup, decisions) => {
        await tab(setup);
        await enter(setup);
        expect(decisions).toEqual([{ type: "approve", always: "execute:ls *" }]);
      },
    );
  });

  test("«Разрешить всегда» без suggested_rule — правило от suggestRule", async () => {
    await withApproval(
      req("write_file", { file_path: "/a.py", content: "x" }),
      async (setup, decisions) => {
        await tab(setup);
        await enter(setup);
        const decision = decisions[0];
        expect(decision?.type).toBe("approve");
        expect(decision && "always" in decision ? decision.always : "").toBeTruthy();
      },
    );
  });

  test("клик мышью по кнопке", async () => {
    await withApproval(req("delete", { file_path: "/a.py" }), async (setup, decisions) => {
      const at = find(setup, "Отклонить");
      await press(setup, () => setup.mockMouse.click(at.x + 1, at.y));
      expect(decisions).toEqual([{ type: "reject", message: "rejected in TUI" }]);
    });
  });

  test("«Изменить»: поле с командой, Enter — изменённые аргументы", async () => {
    await withApproval(req("execute", { command: "ls", timeout: 5 }), async (setup, decisions) => {
      await tab(setup);
      await tab(setup);
      await enter(setup);
      expect(frame(setup)).toContain("Enter — выполнить изменённую команду · Esc — назад");
      expect(frame(setup)).not.toContain("Отклонить");
      await type(setup, " -la");
      await enter(setup);
      expect(decisions).toEqual([{ type: "edit", args: { command: "ls -la", timeout: 5 } }]);
    });
  });

  test("пустая изменённая команда не отправляется, режим правки остаётся", async () => {
    await withApproval(req("execute", { command: "ls" }), async (setup, decisions) => {
      await tab(setup);
      await tab(setup);
      await enter(setup);
      await press(setup, () => setup.mockInput.pressBackspace());
      await press(setup, () => setup.mockInput.pressBackspace());
      await type(setup, "   ");
      await enter(setup);
      expect(decisions).toEqual([]);
      expect(frame(setup)).toContain("Команда пуста — введите команду или Esc — назад");
      expect(frame(setup)).toContain("Будет сохранено");
      await type(setup, "pwd ");
      await enter(setup);
      expect(decisions).toEqual([{ type: "edit", args: { command: "pwd" } }]);
    });
  });

  test("Esc в поле правки возвращает кнопки, ширина модалки не меняется", async () => {
    await withApproval(EXECUTE, async (setup, decisions) => {
      const box = (): Renderable => {
        const found = setup.renderer.root.findDescendantById("approval-modal");
        if (found === undefined) throw new Error("нет модалки");
        return found;
      };
      const widths = [box().width];
      await tab(setup);
      await tab(setup);
      await enter(setup);
      widths.push(box().width);
      expect(frame(setup)).toContain("Esc — назад");
      await esc(setup);
      widths.push(box().width);
      expect(frame(setup)).not.toContain("Esc — назад");
      expect(frame(setup)).toContain("Будет сохранено");
      expect(frame(setup)).toContain("Отклонить");
      expect(widths[0]).toBe(widths[1] as number);
      expect(widths[1]).toBe(widths[2] as number);
      expect(widths[0]).toBeGreaterThanOrEqual(50);
      expect(widths[0]).toBeLessThan(0.8 * 130 - 10);
      await enter(setup);
      expect(decisions).toEqual([{ type: "approve" }]);
    });
  });

  const hints: Array<[ApprovalRequest, string]> = [
    [
      req(
        "execute",
        { command: "cd src && ls" },
        { suggested_rule: "execute:cd *", suggested_rules: ["execute:cd *", "execute:ls *"] },
      ),
      "Будет сохранено: execute:cd *, execute:ls *",
    ],
    [
      req("execute", { command: "cd src && ls" }, { suggested_rule: "execute:* *" }),
      "не будет сохранено",
    ],
    [req("write_file", { file_path: "*" }), "Будет сохранено: write_file:[*]"],
    [
      req("delete", { file_path: "x" }, { suggested_rule: "delete:*" }),
      "«Разрешить всегда»: правило не будет сохранено (небезопасно)",
    ],
  ];
  for (const [request, expected] of hints) {
    test(`подсказка правила: ${expected}`, async () => {
      await withApproval(request, async (setup) => {
        expect(frame(setup)).toContain(expected);
      });
    });
  }

  // biome-ignore lint/suspicious/noTemplateCurlyInString: команда bash, а не шаблон
  for (const command of ['echo "[/]"', "echo ${arr[$i]} [b]x[/b] **x**"]) {
    test(`команда показывается литерально: ${command}`, async () => {
      await withApproval(req("execute", { command }), async (setup) => {
        expect(frame(setup)).toContain(`$ ${command}`);
      });
    });
  }

  test("ESC-последовательности вырезаны, кириллица в пути цела (Review Focus 4)", async () => {
    await withApproval(
      req("execute", { command: "printf '\x1b[31mred\x1b[0m' > /tmp/папка/файл" }),
      async (setup) => {
        expect(frame(setup)).toContain("$ printf 'red' > /tmp/папка/файл");
        expect(frame(setup)).not.toContain("\x1b");
      },
    );
  });

  test("дифф edit_file — цветами темы", async () => {
    await withApproval(
      req("edit_file", { file_path: "a.py", old_string: "x = 1", new_string: "x = 2" }),
      async (setup) => {
        const add = spanWith(setup, "+x = 2");
        expect(sameColor(add.fg, DARK.color.add)).toBe(true);
        expect(sameColor(add.bg, DARK.color.add_bg)).toBe(true);
        const del = spanWith(setup, "-x = 1");
        expect(sameColor(del.fg, DARK.color.del)).toBe(true);
        expect(sameColor(del.bg, DARK.color.del_bg)).toBe(true);
        expect(sameColor(spanWith(setup, "@@").fg, DARK.color.primary)).toBe(true);
        expect(sameColor(spanWith(setup, "edit a.py").fg, DARK.color.muted)).toBe(true);
      },
    );
  });

  test("длинный дифф прокручивается, кнопки остаются на экране", async () => {
    const old = Array.from({ length: 80 }, (_, i) => `line_${i} = ${i}`).join("\n");
    await withApproval(
      req("edit_file", {
        file_path: "a.py",
        old_string: old,
        new_string: old.replace("= 1", "= 2"),
      }),
      async (setup, decisions) => {
        const row = find(setup, "Отклонить");
        expect(row.y).toBeLessThan(36);
        expect(frame(setup)).toContain("Разрешить всегда");
        await enter(setup);
        expect(decisions).toEqual([{ type: "approve" }]);
      },
    );
  });

  test("полоса warn слева, фон element", async () => {
    await withApproval(EXECUTE, async (setup) => {
      const at = find(setup, "$ ls");
      const bar = cellAt(setup, at.x - 3, at.y);
      expect(bar.char).toBe("▌");
      expect(sameColor(bar.span.fg, DARK.color.warn)).toBe(true);
      expect(sameColor(cellAt(setup, at.x, at.y).span.bg, DARK.color.element)).toBe(true);
    });
  });

  // все шесть встроенных тем, включая ANSI: фокус виден и там (фон primary + жирный)
  for (const id of THEMES.map((t) => t.id)) {
    test(`кнопки на токенах темы ${id}`, async () => {
      const theme = themeById(id);
      expect(sameColor(theme.color.primary, theme.color.panel)).toBe(false);
      await withApproval(
        EXECUTE,
        async (setup) => {
          const focused = spanExact(setup, "Разрешить");
          expect(sameColor(focused.bg, theme.color.primary)).toBe(true);
          expect(sameColor(focused.fg, theme.color.on_primary)).toBe(true);
          expect(focused.attributes & 1).toBe(1); // bold
          const resting = spanExact(setup, "Разрешить всегда");
          expect(sameColor(resting.bg, theme.color.panel)).toBe(true);
          expect(sameColor(resting.fg, theme.color.text)).toBe(true);
          const ok = find(setup, " Разрешить ");
          const okBar = cellAt(setup, ok.x - 2, ok.y);
          expect(okBar.char).toBe("▌");
          expect(sameColor(okBar.span.fg, theme.color.ok)).toBe(true);
          const err = find(setup, " Отклонить ");
          const errBar = cellAt(setup, err.x - 2, err.y);
          expect(errBar.char).toBe("▌");
          expect(sameColor(errBar.span.fg, theme.color.err)).toBe(true);
        },
        { theme },
      );
    });
  }
});

describe("diffRoles", () => {
  test("---/+++ — заголовки только до первого ханка", () => {
    expect(diffRoles("--- a\n+++ b\n@@ -1 +1 @@\n-- x\n++ y\n ctx")).toEqual([
      "header",
      "header",
      "hunk",
      "del",
      "add",
      "ctx",
    ]);
  });
});

/** Варианты `/model`: группы провайдеров, во второй — `n` моделей. */
function modelOptions(n = 12): Array<{ value: string; label: string }> {
  return [
    { value: GROUP_HEADER, label: "deepseek" },
    { value: "deepseek deepseek-chat", label: "deepseek-chat" },
    { value: GROUP_HEADER, label: "openai" },
    ...Array.from({ length: n }, (_, i) => ({ value: `openai gpt-${i}`, label: `gpt-${i}` })),
  ];
}

/** Строка кадра, выделенная фоном `primary` (подсвеченный вариант). */
function highlighted(setup: Setup): string {
  const hit = spans(setup).find(
    (s) => sameColor(s.bg, DARK.color.primary) && s.text.trim() !== "" && s.text.trim() !== "▌",
  );
  return hit?.text.trim() ?? "";
}

async function withChoice(
  props: { title: string; items: Array<{ value: string; label: string }>; current?: string },
  run: (setup: Setup, picked: Array<string | null>, seen: string[]) => Promise<void>,
): Promise<void> {
  const picked: Array<string | null> = [];
  const seen: string[] = [];
  await withRender(
    <Frame>
      <ChoiceModal {...props} onPick={(v) => picked.push(v)} onHighlight={(v) => seen.push(v)} />
    </Frame>,
    (setup) => run(setup, picked, seen),
  );
}

describe("ChoiceModal", () => {
  for (const id of THEMES.map((t) => t.id)) {
    test(`выделенная строка видна в теме ${id}: фон primary, текст on_primary`, async () => {
      const theme = themeById(id);
      await withRender(
        <Frame theme={theme}>
          <ChoiceModal
            title="Провайдер"
            items={[
              { value: "a", label: "альфа" },
              { value: "b", label: "бета" },
            ]}
            onPick={() => {}}
          />
        </Frame>,
        async (setup) => {
          const lit = spanWith(setup, "альфа");
          expect(sameColor(lit.bg, theme.color.primary)).toBe(true);
          expect(sameColor(lit.fg, theme.color.on_primary)).toBe(true);
          const rest = spanWith(setup, "бета");
          expect(sameColor(rest.bg, lit.bg)).toBe(false);
          // метка курсора не только цветом (решение B3): выделенная строка жирная
          expect(lit.attributes & TextAttributes.BOLD).toBeTruthy();
          expect(rest.attributes & TextAttributes.BOLD).toBeFalsy();
        },
      );
    });

    test(`выбор темы: строка под курсором жирная в теме ${id} (B3)`, async () => {
      const theme = themeById(id);
      await withRender(
        <Frame theme={theme}>
          <ThemeModal
            current="moonlight"
            themes={THEMES}
            darkTerminal
            onPreview={() => {}}
            onPick={() => {}}
          />
        </Frame>,
        async (setup) => {
          const lit = spanExact(setup, specById("moonlight").title);
          expect(sameColor(lit.bg, theme.color.primary)).toBe(true);
          expect(lit.attributes & TextAttributes.BOLD).toBeTruthy();
          const rest = spanExact(setup, specById("daymoon").title);
          expect(rest.attributes & TextAttributes.BOLD).toBeFalsy();
          await press(setup, () => setup.mockInput.pressArrow("down"));
          expect(
            spanExact(setup, specById("daymoon").title).attributes & TextAttributes.BOLD,
          ).toBeTruthy();
          expect(
            spanExact(setup, specById("moonlight").title).attributes & TextAttributes.BOLD,
          ).toBeFalsy();
        },
      );
    });
  }

  test("заголовки групп пропускаются, фильтр сужает список по вводу", async () => {
    await withChoice({ title: "Модель", items: modelOptions() }, async (setup, picked) => {
      expect(frame(setup)).toContain("печатайте для фильтра · ↑↓ выбрать · Enter подтвердить");
      expect(highlighted(setup)).toBe("deepseek-chat");
      await press(setup, () => setup.mockInput.pressArrow("down"));
      expect(highlighted(setup)).toBe("gpt-0");
      await type(setup, "gpt-1");
      const text = frame(setup);
      expect(text).toContain("openai");
      expect(text).not.toContain("deepseek");
      expect(text).toContain("gpt-10");
      expect(text).not.toContain("gpt-2 ");
      expect(highlighted(setup)).toBe("gpt-1");
      await press(setup, () => setup.mockInput.pressArrow("down"));
      await enter(setup);
      expect(picked).toEqual(["openai gpt-10"]);
    });
  });

  test("ничего не найдено — видно, Enter ничего не делает", async () => {
    await withChoice({ title: "Модель", items: modelOptions() }, async (setup, picked) => {
      await type(setup, "zzz");
      await enter(setup);
      expect(picked).toEqual([]);
      expect(frame(setup)).toContain("ничего не найдено");
    });
  });

  test("короткий список — без фильтра, подсказка без фильтра", async () => {
    await withChoice(
      {
        title: "Провайдер",
        items: [
          { value: "a", label: "a" },
          { value: "b", label: "b" },
        ],
      },
      async (setup, picked) => {
        expect(frame(setup)).toContain("↑↓ выбрать · Enter подтвердить · Esc отмена");
        expect(frame(setup)).not.toContain("печатайте");
        await press(setup, () => setup.mockInput.pressArrow("down"));
        await enter(setup);
        expect(picked).toEqual(["b"]);
      },
    );
  });

  test("Esc в фильтре — null", async () => {
    await withChoice({ title: "Модель", items: modelOptions() }, async (setup, picked) => {
      await type(setup, "gpt");
      await esc(setup);
      expect(picked).toEqual([null]);
    });
  });

  test("текущее значение выделено при открытии; onHighlight — при перемещении", async () => {
    await withChoice(
      {
        title: "Провайдер",
        items: [
          { value: "a", label: "alpha" },
          { value: "b", label: "beta" },
          { value: "c", label: "gamma" },
        ],
        current: "b",
      },
      async (setup, picked, seen) => {
        expect(highlighted(setup)).toBe("beta");
        await press(setup, () => setup.mockInput.pressArrow("down"));
        expect(seen).toEqual(["c"]);
        await enter(setup);
        expect(picked).toEqual(["c"]);
      },
    );
  });

  test("заголовок и варианты — литералы", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: команда bash, а не шаблон
    const title = "fix [/] and [$ok] ${arr[$i]}";
    await withChoice({ title, items: [{ value: "a", label: "[/] option [$x]" }] }, async (s) => {
      expect(frame(s)).toContain(title);
      expect(frame(s)).toContain("[/] option [$x]");
    });
  });
});

/** Хост ThemeModal: выбранная тема применяется ко всему дереву (живой просмотр). */
function ThemeHost(props: {
  current: string;
  previews: string[];
  picked: Array<string | null>;
}): ReactNode {
  const [themeId, setThemeId] = useState(props.current === AUTO ? "moonlight" : props.current);
  return (
    <Frame theme={themeById(themeId)}>
      <ThemeModal
        current={props.current}
        themes={THEMES}
        darkTerminal
        onPreview={(id) => {
          props.previews.push(id);
          setThemeId(id === AUTO ? "moonlight" : id);
        }}
        onPick={(id) => props.picked.push(id)}
      />
    </Frame>
  );
}

describe("ThemeModal", () => {
  test("первая строка — «Авто», выделение — живой просмотр, Esc возвращает прежнюю", async () => {
    const previews: string[] = [];
    const picked: Array<string | null> = [];
    await withRender(
      <ThemeHost current={AUTO} previews={previews} picked={picked} />,
      async (s) => {
        const text = frame(s);
        expect(text).toContain("Тема оформления");
        expect(text).toContain("Авто (по фону терминала) — сейчас: ");
        expect(text).toContain("↑↓ просмотр · Enter сохранить · Esc — оставить");
        const rows = frame(s).split("\n");
        const auto = rows.findIndex((r) => r.includes("Авто (по фону терминала)"));
        const first = rows.findIndex((r) => r.trim() === `▌  ${specById("moonlight").title}`);
        expect(auto).toBeGreaterThan(-1);
        expect(first).toBe(auto + 1);
        await press(s, () => s.mockInput.pressArrow("down"));
        await press(s, () => s.mockInput.pressArrow("down"));
        expect(previews).toEqual(["moonlight", "daymoon"]);
        // живой просмотр: модалка уже в цветах daymoon
        const panel = specById("daymoon").tokens.panel;
        expect(sameColor(spanWith(s, "Тема оформления").bg, themeById("daymoon").color.panel)).toBe(
          panel !== "default",
        );
        await esc(s);
        expect(previews).toEqual(["moonlight", "daymoon", AUTO]);
        expect(picked).toEqual([null]);
      },
    );
  });

  test("Enter сохраняет выделенную; открывается на текущей", async () => {
    const previews: string[] = [];
    const picked: Array<string | null> = [];
    await withRender(
      <ThemeHost current="daymoon" previews={previews} picked={picked} />,
      async (s) => {
        const title = specById("daymoon").title;
        const hit = spans(s).find(
          (sp) => sameColor(sp.bg, themeById("daymoon").color.primary) && sp.text.trim() === title,
        );
        expect(hit).toBeDefined();
        await press(s, () => s.mockInput.pressArrow("down"));
        await enter(s);
        expect(picked.length).toBe(1);
        expect(picked[0]).toBe(previews.at(-1) ?? "");
      },
    );
  });
});

describe("ConfirmModal", () => {
  async function withConfirm(
    question: string,
    run: (setup: Setup, answers: boolean[]) => Promise<void>,
  ): Promise<void> {
    const answers: boolean[] = [];
    await withRender(
      <Frame>
        <ConfirmModal question={question} onAnswer={(yes) => answers.push(yes)} />
      </Frame>,
      (setup) => run(setup, answers),
    );
  }

  test("Да/Нет в одной строке; по умолчанию «Нет» — случайный Enter не подтверждает", async () => {
    await withConfirm("точно?", async (setup, answers) => {
      const yes = find(setup, " Да ");
      const no = find(setup, " Нет ");
      expect(yes.y).toBe(no.y);
      expect(yes.x).toBeLessThan(no.x);
      expect(sameColor(spanExact(setup, "Нет").bg, DARK.color.primary)).toBe(true);
      const bar = cellAt(setup, yes.x - 2, yes.y);
      expect(bar.char).toBe("▌");
      expect(sameColor(bar.span.fg, DARK.color.warn)).toBe(true);
      await enter(setup);
      expect(answers).toEqual([false]);
    });
  });

  test("Tab на «Да» и Enter — да; Esc — нет", async () => {
    await withConfirm("точно?", async (setup, answers) => {
      await tab(setup);
      await enter(setup);
      await esc(setup);
      expect(answers).toEqual([true, false]);
    });
  });

  test("вопрос — литерал", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: команда bash, а не шаблон
    const q = "fix [/] and [$ok] ${arr[$i]}";
    await withConfirm(q, async (setup) => {
      expect(frame(setup)).toContain(q);
    });
  });
});

const SECRET = "sk-ant-TUI-SECRET-77";
const NEED = {
  provider: "anthropic",
  env_var: "ANTHROPIC_API_KEY",
  hint: "Где взять ключ: https://console.anthropic.com/settings/keys",
  path: "~/.config/luna/credentials.toml",
};

/** Все тексты дерева рендеринга (содержимое полей и текстов), чтобы искать в них ключ. */
function treeText(node: Renderable): string {
  const own = node as unknown as { plainText?: unknown; content?: unknown };
  const parts: string[] = [];
  if (typeof own.plainText === "string") parts.push(own.plainText);
  if (own.content !== undefined) parts.push(String(own.content));
  for (const child of node.getChildren()) parts.push(treeText(child));
  return parts.join("\n");
}

async function withKey(
  save: (key: string) => Promise<void>,
  run: (setup: Setup, done: boolean[]) => Promise<void>,
): Promise<void> {
  const done: boolean[] = [];
  await withRender(
    <Frame>
      <KeyModal need={NEED} save={save} onDone={(saved) => done.push(saved)} />
    </Frame>,
    (setup) => run(setup, done),
  );
}

describe("KeyModal", () => {
  test("поле с маской, объясняет, куда попадёт ключ", async () => {
    await withKey(
      async () => {},
      async (setup) => {
        const text = frame(setup);
        expect(text).toContain("Ключ для anthropic");
        expect(text).toContain("ANTHROPIC_API_KEY · хранится в ~/.config/luna/credentials.toml");
        expect(text).toContain("0600");
        expect(text).toContain("console.anthropic.com");
        expect(text).toContain("вставьте ключ");
        expect(text).toContain("Enter сохранить · Esc отмена");
        await type(setup, "sk-abc");
        expect(frame(setup)).toContain("••••••");
        expect(frame(setup)).not.toContain("sk-abc");
      },
    );
  });

  test("сохранение: ключ уходит в save, затем нигде не остаётся", async () => {
    const saved: string[] = [];
    await withKey(
      async (key) => {
        saved.push(key);
      },
      async (setup, done) => {
        await type(setup, SECRET);
        expect(frame(setup)).not.toContain(SECRET);
        expect(treeText(setup.renderer.root)).not.toContain(SECRET);
        await enter(setup);
        await settle(setup);
        expect(saved).toEqual([SECRET]);
        expect(done).toEqual([true]);
        expect(frame(setup)).not.toContain(SECRET);
        expect(frame(setup)).not.toContain("•");
        expect(treeText(setup.renderer.root)).not.toContain(SECRET);
      },
    );
  });

  test("вставка ключа (bracketed paste) — тоже под маской", async () => {
    const saved: string[] = [];
    await withKey(
      async (key) => {
        saved.push(key);
      },
      async (setup) => {
        await press(setup, () => setup.mockInput.pasteBracketedText(`  ${SECRET}\n`));
        expect(frame(setup)).not.toContain(SECRET);
        await enter(setup);
        await settle(setup);
        expect(saved).toEqual([SECRET]);
      },
    );
  });

  test("Esc закрывает без сохранения", async () => {
    const saved: string[] = [];
    await withKey(
      async (key) => {
        saved.push(key);
      },
      async (setup, done) => {
        await type(setup, "sk-abc");
        await esc(setup);
        expect(saved).toEqual([]);
        expect(done).toEqual([false]);
      },
    );
  });

  test("пустой ввод — подсказка, модалка открыта", async () => {
    const saved: string[] = [];
    await withKey(
      async (key) => {
        saved.push(key);
      },
      async (setup, done) => {
        await type(setup, " ");
        await enter(setup);
        await settle(setup);
        expect(frame(setup)).toContain("Ключ пустой — вставьте ключ или нажмите Esc.");
        expect(saved).toEqual([]);
        expect(done).toEqual([]);
      },
    );
  });

  test("ошибка сервера — строкой по-русски, модалка открыта, ключа нет", async () => {
    await withKey(
      async () => {
        throw new ServerError("HTTP 400: unknown_provider", { status: 400 });
      },
      async (setup, done) => {
        await type(setup, SECRET);
        await enter(setup);
        await settle(setup);
        expect(frame(setup)).toContain("Неизвестный провайдер.");
        expect(frame(setup)).not.toContain(SECRET);
        expect(treeText(setup.renderer.root)).not.toContain(SECRET);
        expect(done).toEqual([]);
      },
    );
  });

  test("Esc во время сохранения закрывает один раз; поздний успех не вызывает onDone(true)", async () => {
    let finish: () => void = () => {};
    const saved: string[] = [];
    await withKey(
      (key) =>
        new Promise<void>((resolve) => {
          saved.push(key);
          finish = resolve;
        }),
      async (setup, done) => {
        await type(setup, SECRET);
        await enter(setup);
        await esc(setup);
        expect(done).toEqual([false]);
        await act(async () => {
          finish();
        });
        await settle(setup);
        expect(saved).toEqual([SECRET]);
        expect(done).toEqual([false]);
      },
    );
  });

  test("неожиданный сбой — общий текст без деталей", async () => {
    await withKey(
      async () => {
        throw new Error(`boom ${SECRET}`);
      },
      async (setup, done) => {
        await type(setup, SECRET);
        await enter(setup);
        await settle(setup);
        expect(frame(setup)).toContain(
          "Не удалось сохранить ключ. Попробуйте ещё раз или нажмите Esc.",
        );
        expect(frame(setup)).not.toContain(SECRET);
        expect(done).toEqual([]);
      },
    );
  });
});

/** Записи хоста «чат + модалка». */
interface ChatCalls {
  submitted: string[];
  appEsc: number;
  decisions: WireDecision[];
}

/** Глобальный обработчик приложения (Esc отменяет ход), зарегистрированный раньше слоя. */
function AppKeys(props: { calls: ChatCalls }): ReactNode {
  useKeyboard((key) => {
    if (key.name === "escape") props.calls.appEsc += 1;
  });
  return null;
}

/** Глобальный обработчик теста: записывает Ctrl+C и прочие клавиши. */
function CtrlCProbe(props: { seen: string[] }): ReactNode {
  useKeyboard((key) => {
    props.seen.push(key.ctrl ? `ctrl+${key.name}` : key.name);
  });
  return null;
}

/** Хост Review Focus 3: поле ввода, «стриминг» ответа и подтверждение, пришедшее посреди. */
function ChatHost(props: { calls: ChatCalls; commands?: readonly CommandInfo[] }): ReactNode {
  const [reply, setReply] = useState("Luna печатает");
  const [pending, setPending] = useState<ApprovalRequest | null>(null);
  ChatHost.controls = { setReply, setPending };
  return (
    <Frame
      beneath={
        <>
          <AppKeys calls={props.calls} />
          <box flexGrow={1}>
            <text>{reply}</text>
          </box>
          <ChatInput
            workdir={home}
            commands={props.commands ?? FALLBACK_COMMANDS}
            busy={false}
            focused
            onSubmit={(text) => props.calls.submitted.push(text)}
            onCancel={() => {}}
          />
        </>
      }
    >
      {pending ? (
        <ApprovalModal
          request={pending}
          onDecide={(d) => {
            props.calls.decisions.push(d);
            setPending(null);
          }}
        />
      ) : null}
    </Frame>
  );
}
ChatHost.controls = null as null | {
  setReply(text: string): void;
  setPending(request: ApprovalRequest | null): void;
};

describe("ModalLayer", () => {
  test("модалка поверх стриминга забирает клавиши, после ответа фокус — в поле (RF3)", async () => {
    const calls: ChatCalls = { submitted: [], appEsc: 0, decisions: [] };
    await withRender(<ChatHost calls={calls} />, async (setup) => {
      const controls = ChatHost.controls;
      if (controls === null) throw new Error("нет хоста");
      await type(setup, "abc");
      await press(setup, () => {
        controls.setReply("Luna печатает ещё");
        controls.setPending(req("execute", { command: "ls" }));
      });
      expect(frame(setup)).toContain("Разрешить всегда");
      await press(setup, () => controls.setReply("Luna печатает ещё и ещё"));
      await type(setup, "xyz");
      await esc(setup);
      expect(calls.appEsc).toBe(0);
      await enter(setup);
      expect(calls.decisions).toEqual([{ type: "approve" }]);
      expect(calls.submitted).toEqual([]);
      expect(frame(setup)).not.toContain("Разрешить всегда");
      // фокус вернулся в поле: набранное до модалки на месте, ввод продолжается
      await type(setup, "def");
      await enter(setup);
      expect(calls.submitted).toEqual(["abcdef"]);
      await esc(setup);
      expect(calls.appEsc).toBe(1);
    });
  });

  test("Ctrl+C и Ctrl+Q при открытой модалке доходят до глобального обработчика", async () => {
    const seen: string[] = [];
    const answers: boolean[] = [];
    await withRender(
      <Frame beneath={<CtrlCProbe seen={seen} />}>
        <ConfirmModal question="точно?" onAnswer={(yes) => answers.push(yes)} />
      </Frame>,
      async (setup) => {
        await press(setup, () => setup.mockInput.pressKey("q", { ctrl: true }));
        // прочие клавиши по-прежнему не доходят
        await type(setup, "x");
        expect(seen).toEqual(["ctrl+q"]);
        // Ctrl+C — последним: рендерер теста по умолчанию закрывается на нём
        await press(setup, () => setup.mockInput.pressKey("c", { ctrl: true }));
        expect(seen).toEqual(["ctrl+q", "ctrl+c"]);
        expect(answers).toEqual([]);
      },
    );
  });

  test("фон под модалкой — сплошной bg, текст под слоем не виден (решение B1)", async () => {
    await withRender(
      <Frame beneath={<text fg={DARK.color.text}>под модалкой</text>}>
        <ConfirmModal question="точно?" onAnswer={() => {}} />
      </Frame>,
      async (setup) => {
        expect(frame(setup)).not.toContain("модалкой");
        // ячейка в углу экрана, вне модалки: пробел на фоне `bg` темы, без прозрачности
        const corner = cellAt(setup, 0, 0);
        expect(corner.char).toBe(" ");
        expect(sameColor(corner.span.bg, DARK.color.bg)).toBe(true);
        expect(corner.span.bg.toInts()[3]).toBe(255);
      },
    );
  });

  test("ANSI-тема: подложка тоже сплошная — вне модалки только пробелы (B1)", async () => {
    await withRender(
      <Frame theme={themeById("ansi-dark")} beneath={<SentinelField width={80} height={20} />}>
        <ConfirmModal question="точно?" onAnswer={() => {}} />
      </Frame>,
      async (setup) => {
        const text = frame(setup);
        expect(text).toContain("точно?");
        expect(text).not.toContain(SENTINEL);
      },
      { width: 80, height: 20 },
    );
  });

  test("без модалок слой ничего не перехватывает", async () => {
    const calls: ChatCalls = { submitted: [], appEsc: 0, decisions: [] };
    await withRender(<ChatHost calls={calls} />, async (setup) => {
      await type(setup, "hi");
      await enter(setup);
      await esc(setup);
      expect(calls.submitted).toEqual(["hi"]);
      expect(calls.appEsc).toBe(1);
    });
  });
});

/** Прямоугольник узла `id` на экране. */
function rectOf(setup: Setup, id: string): { x: number; y: number; width: number; height: number } {
  const node = setup.renderer.root.findDescendantById(id);
  if (node === undefined) throw new Error(`нет узла ${id}`);
  return { x: node.x, y: node.y, width: node.width, height: node.height };
}

/** Символы кадра внутри прямоугольника, по строкам. */
function inside(setup: Setup, r: { x: number; y: number; width: number; height: number }) {
  return frame(setup)
    .split("\n")
    .slice(r.y, r.y + r.height)
    .map((row) => [...row].slice(r.x, r.x + r.width).join(""));
}

const LONG_EXECUTE = req("execute", {
  command:
    'find . -name "*.py" | xargs grep -n "TODO" | sort | uniq -c | sort -rn | head -50 && ' +
    // `$` отдельно: литерал shell-команды, а не шаблон JS
    'echo "[/]" $' +
    "{arr[$i]} **готово** > отчёт.txt; echo ещё одна длинная часть команды",
});

const DIFF_EDIT = req("edit_file", {
  file_path: "README.md",
  old_string: Array.from({ length: 40 }, (_, i) => `строка ${i}`).join("\n"),
  new_string: "одна строка",
});

/** Все модалки для проверок слоя: подпись, id узла и сама модалка. */
const MODALS: ReadonlyArray<readonly [string, string, () => ReactNode]> = [
  [
    "approval (execute)",
    "approval-modal",
    () => <ApprovalModal request={LONG_EXECUTE} onDecide={() => {}} />,
  ],
  [
    "approval (дифф)",
    "approval-modal",
    () => <ApprovalModal request={DIFF_EDIT} onDecide={() => {}} />,
  ],
  [
    "key",
    "key-modal",
    () => (
      <KeyModal
        need={{ provider: "openai", env_var: "OPENAI_API_KEY" }}
        save={async () => {}}
        onDone={() => {}}
      />
    ),
  ],
  [
    "choice",
    "choice-modal",
    () => (
      <ChoiceModal
        title="Модель"
        items={Array.from({ length: 30 }, (_, i) => ({ value: `m${i}`, label: `модель ${i}` }))}
        filter={false}
        onPick={() => {}}
      />
    ),
  ],
  [
    "confirm",
    "confirm-modal",
    () => <ConfirmModal question="Удалить сессию?" onAnswer={() => {}} />,
  ],
  [
    "theme",
    "choice-modal",
    () => <ThemeModal current="moonlight" themes={THEMES} onPreview={() => {}} onPick={() => {}} />,
  ],
];

/** Символ-метка под слоем: его не рисует ни одна модалка. */
const SENTINEL = "¤";

/** Экран, сплошь заполненный {@link SENTINEL}: каждая ячейка под модалкой — не пробел. */
function SentinelField(props: { width: number; height: number }): ReactNode {
  return (
    <box position="absolute" left={0} top={0} flexDirection="column">
      {Array.from({ length: props.height }, (_, y) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: строки поля одинаковы и не переставляются
        <text key={y} wrapMode="none">
          {SENTINEL.repeat(props.width)}
        </text>
      ))}
    </box>
  );
}

describe("критика дизайна: модалки", () => {
  for (const [label, id, modal] of MODALS) {
    test(`B1: ${label} — ни один символ из-под слоя не виден внутри прямоугольника`, async () => {
      await withRender(
        <Frame beneath={<SentinelField width={100} height={30} />}>{modal()}</Frame>,
        async (setup) => {
          await draw(setup);
          const rect = rectOf(setup, id);
          expect(rect.width).toBeGreaterThan(0);
          expect(rect.height).toBeGreaterThan(0);
          const rows = inside(setup, rect);
          expect(rows).toHaveLength(rect.height);
          for (const row of rows) {
            expect([...row]).toHaveLength(rect.width);
            expect(row).not.toContain(SENTINEL);
          }
          // решение пользователя B1: вне прямоугольника модалки — только пробелы подложки,
          // поле под слоем не просвечивает
          const all = frame(setup).split("\n");
          all.forEach((line, y) => {
            [...line].forEach((ch, x) => {
              const within =
                x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
              if (!within) expect(ch).toBe(" ");
            });
          });
        },
        { width: 100, height: 30 },
      );
    });

    test(`B1: ${label} непрозрачна — внутри нет символов баннера под ней`, async () => {
      await withRender(
        <Frame beneath={<LunaBanner version="0.0.1" />}>{modal()}</Frame>,
        async (setup) => {
          await draw(setup);
          const rect = rectOf(setup, id);
          expect(rect.width).toBeGreaterThan(0);
          const rows = inside(setup, rect);
          expect(rows).toHaveLength(rect.height);
          for (const row of rows) expect(row).not.toMatch(/[░▒▓█▀▄]/);
          // фон модалки — по всей площади, без «дыр» с затемнённым фоном экрана
          const spansIn = setup
            .captureSpans()
            .lines.slice(rect.y, rect.y + rect.height)
            .map((line) => {
              let col = 0;
              const bgs: number[][] = [];
              for (const span of line.spans) {
                for (const _ of span.text) {
                  if (col > rect.x && col < rect.x + rect.width) bgs.push(span.bg.toInts());
                  col += 1;
                }
              }
              return bgs;
            });
          const first = spansIn[0]?.[0];
          for (const bgs of spansIn) for (const bg of bgs) expect(bg[3]).toBe(255);
          expect(first).toBeDefined();
        },
        { width: 100, height: 30 },
      );
    });

    test(`B6: ${label} — по центру экрана по вертикали (одно правило для всех)`, async () => {
      await withRender(
        <Frame>{modal()}</Frame>,
        async (setup) => {
          await draw(setup);
          const rect = rectOf(setup, id);
          const above = rect.y;
          const below = 30 - rect.y - rect.height;
          expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
          const left = rect.x;
          const right = 100 - rect.x - rect.width;
          expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
        },
        { width: 100, height: 30 },
      );
    });
  }

  test("B2: короткая команда — модалка по содержимому, без пустого тела", async () => {
    const command = "echo один\necho два\necho три";
    await withApproval(
      req("execute", { command }),
      async (setup) => {
        await draw(setup);
        const rect = rectOf(setup, "approval-modal");
        // отступ 1 + 3 строки команды + (1 + подсказка) + (1 + кнопки) + отступ 1
        expect(rect.height).toBeLessThanOrEqual(3 + 2 + 2 + 2);
        const rows = inside(setup, rect).map((r) => r.slice(1).trim());
        expect(rows[0]).toBe("");
        expect(rows[1]).toBe("$ echo один");
        expect(rows[3]).toBe("echo три");
        // подсказка и кнопки — сразу после тела
        expect(rows[4]).toBe("");
        expect(rows[5]).toStartWith("Будет сохранено:");
        expect(rows[7]).toContain("Разрешить");
      },
      { width: 100, height: 30 },
    );
  });

  test("B2: длинный дифф — тело до предела, кнопки видны", async () => {
    const old = Array.from({ length: 80 }, (_, i) => `line_${i} = ${i}`).join("\n");
    await withApproval(
      req("edit_file", { file_path: "a.py", old_string: old, new_string: "x = 1" }),
      async (setup) => {
        await draw(setup);
        const rect = rectOf(setup, "approval-modal");
        expect(rect.height).toBeLessThanOrEqual(Math.floor(30 * 0.8));
        expect(frame(setup)).toContain("Отклонить");
      },
      { width: 100, height: 30 },
    );
  });

  test("B5: путь ключа не рвётся посреди слова на узком экране", async () => {
    await withRender(
      <Frame>
        <KeyModal
          need={{ provider: "openai", env_var: "OPENAI_API_KEY" }}
          save={async () => {}}
          onDone={() => {}}
        />
      </Frame>,
      async (setup) => {
        await draw(setup);
        const rows = frame(setup).split("\n");
        expect(rows.some((r) => r.includes("~/.config/luna/credentials.toml"))).toBe(true);
        expect(rows.some((r) => /credentials\.\s*$/.test(r) || /luna\/\s*$/.test(r))).toBe(false);
      },
      { width: 70, height: 30 },
    );
  });

  test("B3: тонкая полоса в списке выбора — «▐» цвета muted", async () => {
    await withRender(
      <Frame>{MODALS[3]?.[2]()}</Frame>,
      async (setup) => {
        await draw(setup);
        expect(frame(setup)).toContain(THUMB_CHAR);
        expect(frame(setup)).not.toMatch(/[█▀▄]/);
        const at = find(setup, THUMB_CHAR);
        const cell = cellAt(setup, at.x, at.y);
        expect(sameColor(cell.span.fg, DARK.color.muted)).toBe(true);
        expect(sameColor(cell.span.bg, DARK.color.panel)).toBe(true);
      },
      { width: 100, height: 30 },
    );
  });
});

describe("ask_user в TUI", () => {
  const args = { question: "Какой формат?", options: ["CSV", "JSON"] };
  test("варианты без действий и правил", async () => {
    await withApproval(
      req("ask_user", args),
      async (s, d) => {
        expect(frame(s)).toContain(args.question);
        expect(frame(s)).toContain("Свой ответ");
        expect(frame(s)).not.toContain("Разрешить");
        await tab(s);
        await enter(s);
        expect(d).toEqual([{ type: "edit", args: { answers: ["JSON"] } }]);
      },
      { width: 80, height: 24 },
    );
  });
  test("отметки и свой ответ вместе, узкий терминал", async () => {
    await withApproval(
      req("ask_user", { ...args, multiple: true }),
      async (s, d) => {
        await enter(s);
        expect(d).toHaveLength(0);
        await type(s, " ");
        await tab(s);
        await type(s, " ");
        expect(frame(s)).toContain("[x] JSON");
        await tab(s);
        await type(s, "XML");
        await enter(s);
        expect(d).toEqual([{ type: "edit", args: { answers: ["CSV", "JSON", "XML"] } }]);
      },
      { width: 44, height: 12 },
    );
  });
  test("свободный ввод с фокусом и явный пропуск", async () => {
    await withApproval(req("ask_user", { question: "Что добавить?" }), async (s, d) => {
      await enter(s);
      expect(d).toHaveLength(0);
      await press(s, () => s.mockInput.pasteBracketedText(" /stop "));
      await enter(s);
      expect(d).toEqual([{ type: "edit", args: { answers: ["/stop"] } }]);
    });
    for (const data of [
      {},
      args,
      {
        ...args,
        question: "Выберите ".repeat(180),
        options: Array.from({ length: 6 }, (_, i) => String(i).repeat(190)),
      },
    ])
      await withApproval(
        req("ask_user", data),
        async (s, d) => {
          expect(frame(s)).toContain("Esc");
          await esc(s);
          expect(d).toEqual([{ type: "reject" }]);
        },
        { width: 42, height: 12 },
      );
  });
});

test("ask_user · длинный вариант и свой ввод видны в светлой теме, запрос в пути блокирует повтор", async () => {
  const request = req("ask_user", { question: "Формат?", options: ["X".repeat(190)] });
  await withApproval(
    request,
    async (s, d) => {
      expect(frame(s)).toContain("› XXXXX");
      expect(frame(s)).toContain("Свой ответ");
      await tab(s);
      await type(s, "ABC");
      await enter(s);
      expect(d).toEqual([{ type: "edit", args: { answers: ["ABC"] } }]);
    },
    { theme: themeById("daymoon"), width: 42, height: 12 },
  );
  const decisions: WireDecision[] = [];
  await withRender(
    <Frame>
      <ApprovalModal request={request} sending onDecide={(d) => decisions.push(d)} />
    </Frame>,
    async (s) => {
      expect(frame(s)).toContain("Отправляю ответ");
      await enter(s);
      await esc(s);
      expect(decisions).toEqual([]);
    },
  );
});
