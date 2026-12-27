/**
 * Поле ввода чата TUI (перенос `PY/luna/tui/chat.py` `ChatInput`, `on_input_changed`, `on_key`,
 * `_accept_highlighted_command`, `_allowed_while_busy`, `on_input_submitted`; тесты
 * `PY/tests/test_tui_commands.py` (UI-часть) и вставки из `PY/tests/test_tui_background.py`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandInfo } from "@luna/protocol";
import { FALLBACK_COMMANDS } from "@luna/react";
import type { CapturedSpan } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useState } from "react";
import { ChatInput, INPUT_PLACEHOLDER, imagePaste } from "../src/tui/input.tsx";
import { StatusBar } from "../src/tui/status-bar.tsx";
import { buildTuiTheme, ThemeContext, type TuiTheme } from "../src/tui/theme.ts";
import { loadThemes } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-input-"));
const project = join(home, "proj");
mkdirSync(project);
writeFileSync(join(project, "shot.png"), "\x89PNG\r\n\x1a\n");
writeFileSync(join(project, "notes.txt"), "x");
writeFileSync(join(project, "my shot.png"), "x");
writeFileSync(join(home, "outside.png"), "x");
afterAll(() => rmSync(home, { recursive: true, force: true }));

const IMAGE_OUTSIDE_TEXT = "Картинка вне проекта — скопируйте её в папку проекта.";

const THEMES = loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes;
const DARK: TuiTheme = buildTuiTheme(
  THEMES.find((t) => t.id === "moonlight") ?? (THEMES[0] as (typeof THEMES)[number]),
);

/** Записи колбэков поля ввода. */
interface Calls {
  submitted: string[];
  cancelled: number;
  refused: string[];
}

interface HostProps {
  calls: Calls;
  commands?: readonly CommandInfo[];
  busy?: boolean;
  planMode?: boolean;
  focused?: boolean;
  workdir?: string;
}

function Host(props: HostProps): ReactNode {
  const { calls } = props;
  return (
    <ThemeContext.Provider value={DARK}>
      <box flexDirection="column" width="100%" height="100%" justifyContent="flex-end">
        <ChatInput
          workdir={props.workdir ?? project}
          commands={props.commands ?? FALLBACK_COMMANDS}
          busy={props.busy ?? false}
          focused={props.focused ?? true}
          planMode={props.planMode ?? false}
          onSubmit={(text) => calls.submitted.push(text)}
          onCancel={() => {
            calls.cancelled += 1;
          }}
          onRefused={(text) => calls.refused.push(text)}
        />
      </box>
    </ThemeContext.Provider>
  );
}

type Setup = Awaited<ReturnType<typeof testRender>>;

/** Отрисовать поле; `run` получает рендерер и записи колбэков, рендерер уничтожается всегда. */
async function withInput(
  props: Omit<HostProps, "calls">,
  run: (setup: Setup, calls: Calls) => Promise<void>,
  opts: { width?: number; height?: number; kittyKeyboard?: boolean } = {},
): Promise<void> {
  const calls: Calls = { submitted: [], cancelled: 0, refused: [] };
  const setup = await testRender(<Host {...props} calls={calls} />, {
    width: opts.width ?? 70,
    height: opts.height ?? 16,
    kittyKeyboard: opts.kittyKeyboard ?? false,
  });
  try {
    await draw(setup);
    await run(setup, calls);
  } finally {
    act(() => setup.renderer.destroy());
  }
}

/**
 * Отрисовать кадр. `onContentChange` поля приходит во время отрисовки и меняет состояние
 * React, поэтому первый проход — внутри `act`, второй рисует результат.
 */
async function draw(setup: Setup): Promise<void> {
  await act(async () => {
    await setup.renderOnce();
  });
  await setup.renderOnce();
}

/** Набрать текст и отрисовать кадр. */
async function type(setup: Setup, text: string): Promise<void> {
  await act(async () => {
    await setup.mockInput.typeText(text);
  });
  await draw(setup);
}

/** Клавиши (обработчики меняют состояние React — внутри `act`) и кадр. */
async function press(setup: Setup, fn: () => void): Promise<void> {
  act(fn);
  await draw(setup);
}

/** Вставка (bracketed paste) и кадр. */
async function paste(setup: Setup, text: string): Promise<void> {
  await act(async () => {
    await setup.mockInput.pasteBracketedText(text);
  });
  await draw(setup);
}

/** Esc приходит через ~20 мс (таймер парсера stdin). */
async function pressEsc(setup: Setup): Promise<void> {
  await act(async () => {
    setup.mockInput.pressEscape();
    await Bun.sleep(50);
  });
  await draw(setup);
}

function rows(setup: Setup): string[] {
  return setup.captureCharFrame().split("\n");
}

function cellsOf(spans: { lines: { spans: CapturedSpan[] }[] }) {
  return spans.lines.map((line) =>
    line.spans.flatMap((span) => [...span.text].map((ch) => ({ ch, fg: span.fg, bg: span.bg }))),
  );
}

const CMDS: CommandInfo[] = [
  { name: "/usage", help: "show token usage and cost this session", kind: "read" },
  { name: "/undo", help: "revert the last turn (files + conversation)", kind: "mutate" },
  { name: "/model", help: "pick a model", kind: "mutate" },
  { name: "/ship", help: "ship it", kind: "prompt" },
];

describe("автодополнение slash-команд", () => {
  test("список только для строки с «/»; не больше 10 строк", async () => {
    await withInput({}, async (setup) => {
      await type(setup, "hi");
      expect(setup.captureCharFrame()).not.toContain("/help");
      await press(setup, () => setup.mockInput.pressBackspace());
      await press(setup, () => setup.mockInput.pressBackspace());
      await type(setup, "/");
      const frame = rows(setup);
      const listed = frame.filter((r) => /^▌ \/\w/.test(r));
      expect(listed.length).toBe(10);
      expect(listed[0]).toContain("/help  show this help");
      expect(listed[9]).toContain(FALLBACK_COMMANDS[9]?.name ?? "?");
    });
  });

  test("узкий терминал: /skill выполняется, даже когда рядом есть /skills", async () => {
    await withInput(
      {},
      async (setup, calls) => {
        await type(setup, "/sk");
        expect(setup.captureCharFrame()).toContain("/skill ");
        expect(setup.captureCharFrame()).toContain("/skills ");
        await type(setup, "ill");
        await press(setup, () => setup.mockInput.pressEnter());
        expect(calls.submitted).toEqual(["/skill"]);
      },
      { width: 42, height: 8 },
    );
  });

  test("снапшот кадра: поле со списком", async () => {
    await withInput(
      { commands: CMDS },
      async (setup) => {
        await type(setup, "/u");
        expect(setup.captureCharFrame()).toMatchSnapshot();
      },
      { width: 60, height: 8 },
    );
  });

  test("первая строка выделена; Up/Down двигают выделение, Enter подставляет", async () => {
    await withInput({ commands: CMDS }, async (setup, calls) => {
      await type(setup, "/u");
      const highlighted = () => {
        const spans = cellsOf(setup.captureSpans());
        return rows(setup)
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => /^▌ \/\w/.test(r))
          .filter(({ i }) => spans[i]?.[2]?.bg.equals(DARK.color.element) === true)
          .map(({ r }) => r.trim().split(" ")[1]);
      };
      expect(highlighted()).toEqual(["/usage"]);
      await press(setup, () => setup.mockInput.pressArrow("down"));
      expect(highlighted()).toEqual(["/undo"]);
      await press(setup, () => setup.mockInput.pressArrow("down")); // упор в конец
      expect(highlighted()).toEqual(["/undo"]);
      await press(setup, () => setup.mockInput.pressArrow("up"));
      await press(setup, () => setup.mockInput.pressArrow("up")); // упор в начало
      expect(highlighted()).toEqual(["/usage"]);
      await press(setup, () => setup.mockInput.pressArrow("down"));
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual([]);
      expect(setup.captureCharFrame()).not.toContain("revert the last turn");
      // подставлено «/undo »: следующий Enter отправляет строку как есть
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["/undo "]);
    });
  });

  test("Tab подставляет выделенную команду", async () => {
    await withInput({ commands: CMDS }, async (setup, calls) => {
      await type(setup, "/sh");
      await press(setup, () => setup.mockInput.pressTab());
      await type(setup, "now");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["/ship now"]);
    });
  });

  test("полностью набранная команда выполняется с первого Enter", async () => {
    await withInput({ commands: CMDS }, async (setup, calls) => {
      await type(setup, "/usage");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["/usage"]);
    });
  });

  test("Esc закрывает список и не отменяет ход", async () => {
    await withInput({ commands: CMDS, busy: true }, async (setup, calls) => {
      await type(setup, "/u");
      expect(setup.captureCharFrame()).toContain("/usage  show token usage");
      await pressEsc(setup);
      expect(setup.captureCharFrame()).not.toContain("show token usage");
      expect(calls.cancelled).toBe(0);
      // набор снова открывает список
      await type(setup, "s");
      expect(setup.captureCharFrame()).toContain("/usage  show token usage");
    });
  });

  test("Esc без списка во время хода — onCancel; без хода — ничего", async () => {
    await withInput({ busy: true }, async (setup, calls) => {
      await pressEsc(setup);
      expect(calls.cancelled).toBe(1);
    });
    await withInput({ busy: false }, async (setup, calls) => {
      await pressEsc(setup);
      expect(calls.cancelled).toBe(0);
    });
  });

  test("единственное совпадение видно (регрессия Python: высота 0)", async () => {
    await withInput({ commands: [{ name: "/exit", help: "leave", kind: "ui" }] }, async (setup) => {
      await type(setup, "/ex");
      expect(rows(setup).some((r) => r.startsWith("▌ /exit  leave"))).toBe(true);
    });
  });

  test("длинный список прокручивается за выделением", async () => {
    await withInput({}, async (setup) => {
      await type(setup, "/");
      await press(setup, () => {
        for (let i = 0; i < 11; i++) setup.mockInput.pressArrow("down");
      });
      const listed = rows(setup).filter((r) => /^▌ \/\w/.test(r));
      expect(listed.length).toBe(10);
      expect(listed[9]).toContain(FALLBACK_COMMANDS[11]?.name ?? "?");
    });
  });

  test("справка команды выводится литералом", async () => {
    const evil = [{ name: "/x", help: "a\u001b[31mred\u001b[0m [b]", kind: "read" }];
    await withInput({ commands: evil }, async (setup) => {
      await type(setup, "/x");
      expect(setup.captureCharFrame()).toContain("/x  ared [b]");
    });
  });
});

describe("отправка и правила хода", () => {
  test("Enter отправляет и очищает поле; пустая строка не уходит", async () => {
    await withInput({}, async (setup, calls) => {
      await type(setup, "привет");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["привет"]);
      expect(setup.captureCharFrame()).not.toContain("привет");
      await type(setup, "   ");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["привет"]);
    });
  });

  test("во время хода текст и /queue уходят контроллеру, /undo остаётся недоступной", async () => {
    await withInput({ commands: CMDS, busy: true }, async (setup, calls) => {
      await type(setup, "/usage");
      await press(setup, () => setup.mockInput.pressEnter());
      await type(setup, "hello");
      await press(setup, () => setup.mockInput.pressEnter());
      await type(setup, "/queue");
      await press(setup, () => setup.mockInput.pressEnter());
      await type(setup, "/undo");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["/usage", "hello", "/queue"]);
      expect(calls.refused).toEqual(["Дождитесь окончания ответа."]);
    });
  });

  test("во время хода /access <уровень> уходит на сервер (решает он), /access без уровня — нет", async () => {
    await withInput({ commands: CMDS, busy: true }, async (setup, calls) => {
      for (const line of ["/access ask", "/access edits --project", "/access"]) {
        await type(setup, line); // /access нет в CMDS: список не открывается
        await press(setup, () => setup.mockInput.pressEnter());
      }
      expect(calls.submitted).toEqual(["/access ask", "/access edits --project"]);
      expect(calls.refused).toEqual(["Дождитесь окончания ответа."]);
    });
  });

  test("во время хода разрешены /help, /exit, /quit; /clear отклоняется", async () => {
    await withInput({ commands: CMDS, busy: true }, async (setup, calls) => {
      for (const line of ["/help", "/exit", "/quit", "/clear"]) {
        await type(setup, line); // этих команд нет в CMDS: список не открывается
        await press(setup, () => setup.mockInput.pressEnter());
      }
      expect(calls.submitted).toEqual(["/help", "/exit", "/quit"]);
      expect(calls.refused).toEqual(["Очистка недоступна во время ответа."]);
    });
  });

  test("Shift+Enter (kitty) — перевод строки, Enter — отправка", async () => {
    await withInput(
      {},
      async (setup, calls) => {
        await type(setup, "раз");
        await press(setup, () => setup.mockInput.pressEnter({ shift: true }));
        await type(setup, "два");
        expect(calls.submitted).toEqual([]);
        await press(setup, () => setup.mockInput.pressEnter());
        expect(calls.submitted).toEqual(["раз\nдва"]);
      },
      { kittyKeyboard: true },
    );
  });

  test("Ctrl+J — перевод строки в терминале без kitty", async () => {
    await withInput({}, async (setup, calls) => {
      await type(setup, "раз");
      await press(setup, () => setup.mockInput.pressKey("j", { ctrl: true }));
      await type(setup, "два");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["раз\nдва"]);
    });
  });

  test("Ctrl+J — перевод строки и в kitty", async () => {
    await withInput(
      {},
      async (setup, calls) => {
        await type(setup, "a");
        await press(setup, () => setup.mockInput.pressKey("j", { ctrl: true }));
        await type(setup, "b");
        await press(setup, () => setup.mockInput.pressEnter());
        expect(calls.submitted).toEqual(["a\nb"]);
      },
      { kittyKeyboard: true },
    );
  });
});

describe("вставка", () => {
  test("обычный текст вставляется как есть, многострочный — с переводами", async () => {
    await withInput({}, async (setup, calls) => {
      await paste(setup, "hello");
      expect(setup.captureCharFrame()).toContain("hello");
      await paste(setup, "\nстрока 2");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["hello\nстрока 2"]);
    });
  });

  test("путь картинки превращается в @упоминание", async () => {
    await withInput({}, async (setup, calls) => {
      await paste(setup, join(project, "shot.png"));
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["@shot.png "]);
    });
  });

  test("картинка вне проекта — предупреждение, ничего не вставлено", async () => {
    await withInput({}, async (setup, calls) => {
      await paste(setup, join(home, "outside.png"));
      await type(setup, "x");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.refused).toEqual(["Картинка вне проекта — скопируйте её в папку проекта."]);
      expect(calls.submitted).toEqual(["x"]);
    });
  });

  test("путь неизвестного ~user вставляется текстом", async () => {
    await withInput({}, async (setup, calls) => {
      await paste(setup, "~nosuchuser_luna/x.png");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(calls.submitted).toEqual(["~nosuchuser_luna/x.png"]);
    });
  });
});

describe("imagePaste (правила Python `_on_paste`)", () => {
  const wd = project;
  test("абсолютный, относительный, в кавычках, с экранированными пробелами", () => {
    expect(imagePaste(join(project, "shot.png"), wd)).toEqual({
      kind: "mention",
      text: "@shot.png ",
    });
    expect(imagePaste("shot.png", wd)).toEqual({ kind: "mention", text: "@shot.png " });
    expect(imagePaste(`  '${join(project, "shot.png")}'\n`, wd)).toEqual({
      kind: "mention",
      text: "@shot.png ",
    });
    expect(imagePaste(join(project, "my\\ shot.png"), wd)).toEqual({
      kind: "warn",
      text: "Путь картинки с пробелами — переименуйте файл.",
    });
  });

  test("через symlink-путь к папке проекта (realpath)", () => {
    // tmpdir на macOS — symlink /var → /private/var: сравнение по realpath
    const real = realpathSync(project);
    expect(imagePaste(join(real, "shot.png"), wd)).toEqual({ kind: "mention", text: "@shot.png " });
  });

  test("не картинка, нет файла, многострочный, пустой — текст", () => {
    expect(imagePaste(join(project, "notes.txt"), wd)).toEqual({ kind: "text" });
    expect(imagePaste(join(project, "missing.png"), wd)).toEqual({ kind: "text" });
    expect(imagePaste(`${join(project, "shot.png")}\nmore`, wd)).toEqual({ kind: "text" });
    expect(imagePaste("   ", wd)).toEqual({ kind: "text" });
    expect(imagePaste("~nosuchuser_luna/x.png", wd)).toEqual({ kind: "text" });
  });

  test("ссылка внутри проекта на картинку снаружи — предупреждение", () => {
    const link = join(project, "link.png");
    try {
      symlinkSync(join(home, "outside.png"), link);
    } catch (err) {
      // Windows без прав на символические ссылки — проверить нечем
      if (process.platform === "win32") return;
      throw err;
    }
    expect(imagePaste(link, wd)).toEqual({ kind: "warn", text: IMAGE_OUTSIDE_TEXT });
    expect(imagePaste("link.png", wd)).toEqual({ kind: "warn", text: IMAGE_OUTSIDE_TEXT });
  });

  test("вне проекта — предупреждение", () => {
    expect(imagePaste(join(home, "outside.png"), wd)).toEqual({
      kind: "warn",
      text: "Картинка вне проекта — скопируйте её в папку проекта.",
    });
  });
});

describe("вид поля", () => {
  /** Цвет рамки поля: верхний левый угол рамки. */
  function borderColor(setup: Setup) {
    const frame = rows(setup);
    const row = frame.findIndex((r) => r.startsWith("╭"));
    const cell = cellsOf(setup.captureSpans())[row]?.[0];
    if (cell === undefined) throw new Error("нет рамки");
    return cell.fg;
  }

  test("рамка: фокус — primary, без фокуса — border, plan — accent", async () => {
    await withInput({}, async (setup) => {
      expect(borderColor(setup).equals(DARK.color.primary)).toBe(true);
    });
    await withInput({ focused: false }, async (setup) => {
      expect(borderColor(setup).equals(DARK.color.border)).toBe(true);
    });
    await withInput({ planMode: true }, async (setup) => {
      expect(borderColor(setup).equals(DARK.color.accent)).toBe(true);
    });
  });

  test("многострочный ввод растёт не выше 8 строк", async () => {
    await withInput(
      {},
      async (setup) => {
        await paste(setup, Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n"));
        const frame = rows(setup);
        const top = frame.findIndex((r) => r.startsWith("╭"));
        const bottom = frame.findIndex((r) => r.startsWith("╰"));
        expect(bottom - top - 1).toBe(8);
      },
      { height: 20 },
    );
  });
});

/** Строка статуса в теме (компонент теста — на уровне модуля). */
function Bar(): ReactNode {
  const [s] = useState({
    model: "sonnet-5",
    provider: "anthropic",
    costUsd: 0,
    usageSummary: "",
    contextFile: null,
    planMode: true,
    undoDepth: 1,
    pinned: 0,
  });
  return (
    <ThemeContext.Provider value={DARK}>
      <StatusBar {...s} />
    </ThemeContext.Provider>
  );
}

describe("StatusBar", () => {
  test("одна строка на фоне panel цветом muted, отступ 1", async () => {
    const setup = await testRender(<Bar />, { width: 60, height: 2 });
    try {
      await draw(setup);
      const [first] = rows(setup);
      expect(first).toBe(" sonnet-5 (anthropic) · $0.00 · plan: on · undo: 1".padEnd(60));
      const cells = cellsOf(setup.captureSpans())[0] ?? [];
      expect(cells[0]?.bg.equals(DARK.color.panel)).toBe(true);
      expect(cells[1]?.fg.equals(DARK.color.muted)).toBe(true);
      expect(cells[59]?.bg.equals(DARK.color.panel)).toBe(true);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

describe("подсказка пустого поля (решение пользователя B7)", () => {
  test("пустое поле — приглушённая подсказка; при вводе исчезает, после отправки — снова", async () => {
    await withInput({}, async (setup) => {
      const frame = setup.captureCharFrame();
      expect(frame).toContain(INPUT_PLACEHOLDER);
      const span = setup
        .captureSpans()
        .lines.flatMap((l) => l.spans)
        .find((s) => s.text.includes("Напишите"));
      expect(span?.fg.toInts()).toEqual(DARK.color.muted.toInts());
      await type(setup, "x");
      expect(setup.captureCharFrame()).not.toContain("Напишите");
      await press(setup, () => setup.mockInput.pressEnter());
      expect(setup.captureCharFrame()).toContain(INPUT_PLACEHOLDER);
    });
  });
});
