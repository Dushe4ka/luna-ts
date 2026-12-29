/**
 * Лента чата TUI (перенос `PY/luna/tui/chat.py` `_LiveReply`/`render_history`, `tool_row.py`):
 * сообщения, строки инструментов с длительностью, уведомления, «Luna думает», прилипание
 * прокрутки к низу (Review Focus 2) и литеральный вывод данных (Review Focus 4).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Item, SessionStore, type SessionView } from "@luna/react";
import type { CapturedSpan } from "@opentui/core";
import { MockTreeSitterClient } from "@opentui/core/testing";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useState } from "react";
import { TreeSitterContext } from "../src/tui/messages.tsx";
import { PulseProvider } from "../src/tui/pulse.tsx";
import { THUMB_CHAR, thumbRange } from "../src/tui/scroll.tsx";
import { literal } from "../src/tui/text.ts";
import {
  buildTuiTheme,
  SyntaxStyleProvider,
  ThemeContext,
  type TuiTheme,
} from "../src/tui/theme.ts";
import { ToolRow } from "../src/tui/tool-row.tsx";
import { ItemRenderProbe, Transcript } from "../src/tui/transcript.tsx";
import { wrapWords } from "../src/tui/wrap.tsx";
import { loadThemes, type ThemeSpec } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-transcript-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const THEMES: ThemeSpec[] = loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes;

function themeById(id: string): TuiTheme {
  const spec = THEMES.find((t) => t.id === id);
  if (spec === undefined) throw new Error(`нет темы ${id}`);
  return buildTuiTheme(spec);
}

const DARK = themeById("moonlight");

/** Снимок сессии с заданными элементами; остальное — пустое. */
function viewOf(items: Item[], extra: Partial<SessionView> = {}): SessionView {
  return {
    items,
    busy: false,
    thought: "",
    approvals: [],
    usage: null,
    cost: null,
    todos: [],
    error: null,
    ...extra,
  };
}

let seq = 0;
const nextId = () => `i${++seq}`;
const user = (text: string): Item => ({ kind: "user", id: nextId(), text });
const luna = (text: string, done = true): Item => ({ kind: "assistant", id: nextId(), text, done });
const system = (text: string): Item => ({ kind: "system", id: nextId(), text });
const notice = (level: "dim" | "info" | "ok" | "warn" | "error", text: string): Item => ({
  kind: "notice",
  id: nextId(),
  level,
  text,
});
function tool(
  name: string,
  preview: string,
  status: "running" | "ok" | "failed",
  detail = "",
  id = nextId(),
): Extract<Item, { kind: "tool" }> {
  return { kind: "tool", id, callId: `c-${id}`, name, preview, status, detail };
}

/** Мгновенный tree-sitter: настоящий не успевает подняться до `destroy` (см. заметки спайка). */
const mockTreeSitter = new MockTreeSitterClient({ autoResolveTimeout: 0 });

/** Обёртка приложения: тема, пульс без анимации, общий `SyntaxStyle`, мок tree-sitter. */
function Shell(props: { theme?: TuiTheme; children: ReactNode }): ReactNode {
  return (
    <ThemeContext.Provider value={props.theme ?? DARK}>
      <PulseProvider enabled={false}>
        <TreeSitterContext.Provider value={mockTreeSitter}>
          <SyntaxStyleProvider>{props.children}</SyntaxStyleProvider>
        </TreeSitterContext.Provider>
      </PulseProvider>
    </ThemeContext.Provider>
  );
}

/** Ручка теста: компонент кладёт сюда сеттер снимка. */
interface Handle {
  set: (view: SessionView) => void;
}

/** Лента с подменяемым снимком (стриминг, новые элементы). */
function LiveTranscript(props: { initial: SessionView; handle: Handle }): ReactNode {
  const [view, setView] = useState(props.initial);
  props.handle.set = setView;
  return <Transcript view={view} />;
}

/** Дождаться эффектов (создание `SyntaxStyle`) и отрисовать кадр. */
async function settle(setup: Awaited<ReturnType<typeof testRender>>): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await Bun.sleep(5);
    });
    await setup.renderOnce();
  }
}

/** Отрисовать узел в оболочке, вернуть кадр; рендерер уничтожается всегда. */
async function frameOf(
  node: ReactNode,
  opts: { theme?: TuiTheme; width?: number; height?: number } = {},
) {
  const setup = await testRender(
    <Shell {...(opts.theme ? { theme: opts.theme } : {})}>{node}</Shell>,
    {
      width: opts.width ?? 80,
      height: opts.height ?? 24,
    },
  );
  try {
    await settle(setup);
    return { frame: setup.captureCharFrame(), spans: setup.captureSpans() };
  } finally {
    act(() => setup.renderer.destroy());
  }
}

/** Строки кадра без хвостовых пробелов. */
const linesOf = (frame: string) => frame.split("\n").map((l) => l.trimEnd());

/** Индекс первой строки, содержащей `needle`; −1 — нет. */
const lineIndex = (frame: string, needle: string) =>
  linesOf(frame).findIndex((l) => l.includes(needle));

/** Клетки кадра: символ и цвета каждой ячейки. */
function cells(spans: { lines: { spans: CapturedSpan[] }[] }) {
  return spans.lines.map((line) =>
    line.spans.flatMap((span) => [...span.text].map((ch) => ({ ch, fg: span.fg, bg: span.bg }))),
  );
}

/** Клетка строки `row` в колонке `col` (по ячейкам). */
function cellAt(spans: { lines: { spans: CapturedSpan[] }[] }, row: number, col: number) {
  const cell = cells(spans)[row]?.[col];
  if (cell === undefined) throw new Error(`нет клетки ${row}:${col}`);
  return cell;
}

describe("literal", () => {
  test("убирает ESC-последовательности и управляющие символы, кроме \\n и \\t", () => {
    expect(literal("\x1b[31mкрасный\x1b[0m")).toBe("красный");
    expect(literal("a\x1b]0;title\x07b")).toBe("ab");
    expect(literal("a\x1b]8;;http://x\x1b\\ссылка\x1b]8;;\x1b\\b")).toBe("aссылкаb");
    expect(literal("x\x07y\x00z\x7f\x9b")).toBe("xyz");
    expect(literal("строка 1\r\nстрока 2\tтаб")).toBe("строка 1\nстрока 2\tтаб");
    expect(literal("одинокий \x1b")).toBe("одинокий ");
  });

  test("C1 CSI/OSC с параметрами и оборванные в конце последовательности", () => {
    expect(literal("\x9b31mкрасный\x9b0m")).toBe("красный");
    expect(literal("a\x9d0;заголовок\x9cb")).toBe("ab");
    expect(literal("текст\x1b[31")).toBe("текст");
    expect(literal("текст\x1b[")).toBe("текст");
    expect(literal("текст\x9b1;2")).toBe("текст");
    expect(literal("текст\x1b]0;оборванный заголовок")).toBe("текст");
  });

  test("эмодзи и кириллица сохраняются", () => {
    const text = "Привет 😀 мир 👩‍💻 ёЁ 日本語\n\tотступ";
    expect(literal(text)).toBe(text);
    expect(literal("\x1b[1mПривет 😀\x1b[0m")).toBe("Привет 😀");
  });

  test("разметку не трогает", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: команда bash, а не шаблон
    const text = 'echo "[/]" ${arr[$i]} **x** [bold]y[/bold]';
    expect(literal(text)).toBe(text);
  });
});

describe("сообщения", () => {
  test("сообщение пользователя: полоса primary, маркер «› », литеральный текст", async () => {
    const { frame, spans } = await frameOf(
      <Transcript view={viewOf([user("привет, __init__ # x")])} />,
    );
    const row = lineIndex(frame, "› привет");
    expect(row).toBeGreaterThanOrEqual(0);
    const line = linesOf(frame)[row] ?? "";
    // margin 1 слева, затем полоса и padding 1
    expect(line).toBe(" ▌ › привет, __init__ # x");
    expect(cellAt(spans, row, 1).fg.equals(DARK.color.primary)).toBe(true);
    expect(cellAt(spans, row, 3).fg.equals(DARK.color.primary)).toBe(true);
    expect(cellAt(spans, row, 5).fg.equals(DARK.color.text)).toBe(true);
    expect(cellAt(spans, row, 5).bg.equals(DARK.color.panel)).toBe(true);
    expect(frame).toMatchSnapshot();
  });

  test("ответ Luna — markdown с отступом 3", async () => {
    const md = "# Заголовок\n\nтекст **жирный** и `код`\n\n- пункт один\n- пункт два";
    const { frame } = await frameOf(<Transcript view={viewOf([user("вопрос"), luna(md)])} />);
    const lines = linesOf(frame);
    const head = lineIndex(frame, "Заголовок");
    expect(lines[head]?.startsWith("   Заголовок")).toBe(true);
    expect(frame).not.toContain("# Заголовок");
    expect(frame).not.toContain("**");
    expect(lineIndex(frame, "текст жирный и")).toBeGreaterThan(head);
    expect(lineIndex(frame, "пункт два")).toBeGreaterThan(lineIndex(frame, "пункт один"));
    expect(frame).toMatchSnapshot();
  });

  test("текст → инструмент → текст: два блока, инструмент между ними", async () => {
    const items = [
      user("сделай"),
      luna("Сначала посмотрю."),
      tool("bash", "ls", "ok", "3 файла"),
      luna("Готово."),
    ];
    const { frame } = await frameOf(<Transcript view={viewOf(items)} />);
    const before = lineIndex(frame, "Сначала посмотрю.");
    const row = lineIndex(frame, "✓ bash");
    const after = lineIndex(frame, "Готово.");
    expect(before).toBeGreaterThanOrEqual(0);
    expect(row).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(row);
    expect(frame).toMatchSnapshot();
  });

  test("системное сообщение — приглушённый markdown", async () => {
    const { frame, spans } = await frameOf(
      <Transcript view={viewOf([system("**Справка**: команды")])} />,
    );
    const row = lineIndex(frame, "Справка: команды");
    expect(row).toBeGreaterThanOrEqual(0);
    expect(cellAt(spans, row, 3).fg.equals(DARK.color.muted)).toBe(true);
  });

  test("уведомления всех уровней: цвета, полоса у warn и error", async () => {
    const items = [
      notice("dim", "тихо"),
      notice("ok", "хорошо"),
      notice("info", "к сведению"),
      notice("warn", "осторожно"),
      notice("error", "сломалось"),
    ];
    const { frame, spans } = await frameOf(<Transcript view={viewOf(items)} />);
    const lines = linesOf(frame);
    const expectRow = (
      text: string,
      prefix: string,
      token: "muted" | "primary" | "warn" | "err",
    ) => {
      const row = lineIndex(frame, text);
      expect(lines[row]).toBe(`${prefix}${text}`);
      const col = Bun.stringWidth(prefix);
      expect(cellAt(spans, row, col).fg.equals(DARK.color[token])).toBe(true);
      return row;
    };
    expectRow("тихо", "   ", "muted");
    expectRow("хорошо", "   ", "muted");
    expectRow("к сведению", "   ", "primary");
    const warn = expectRow("осторожно", "   ▌ ", "warn");
    expect(cellAt(spans, warn, 3).fg.equals(DARK.color.warn)).toBe(true);
    const err = expectRow("сломалось", "   ▌ ", "err");
    expect(cellAt(spans, err, 3).fg.equals(DARK.color.err)).toBe(true);
    expect(frame).toMatchSnapshot();
  });

  test("история (render_history): пользователь, инструмент без длительности, уведомление, ответ", async () => {
    const items = [
      user("что в папке?"),
      tool("list_dir", ".", "ok", "5 записей"),
      tool("read_file", "README.md", "ok", ""),
      tool("bash", "false", "failed", "код 1"),
      notice("info", "фоновая задача завершилась"),
      luna("Пять файлов."),
    ];
    const { frame } = await frameOf(<Transcript view={viewOf(items)} />);
    const lines = linesOf(frame);
    expect(lines[lineIndex(frame, "✓ list_dir")]).toBe("   ▌ ✓ list_dir  «.»");
    expect(lines[lineIndex(frame, "5 записей")]).toBe("   ▌   └ 5 записей");
    // без detail и без длительности строки └ нет
    const quiet = lineIndex(frame, "✓ read_file");
    expect(lines[quiet + 1]).toBe("");
    expect(lines[lineIndex(frame, "код 1")]).toBe("   ▌   └ код 1");
    expect(frame).not.toMatch(/\d\.\ds/);
    expect(lineIndex(frame, "Пять файлов.")).toBeGreaterThan(lineIndex(frame, "фоновая задача"));
    expect(frame).toMatchSnapshot();
  });
});

describe("строка инструмента", () => {
  test("бегущая — статичный пульс с подписью, полоса muted", async () => {
    const { frame, spans } = await frameOf(<ToolRow item={tool("bash", "ls -la", "running")} />);
    const row = lineIndex(frame, "bash");
    expect(linesOf(frame)[row]).toBe("   ▌ ⏺ bash  «ls -la»");
    expect(cellAt(spans, row, 3).fg.equals(DARK.color.muted)).toBe(true);
    expect(cellAt(spans, row, 5).fg.equals(DARK.color.primary)).toBe(true);
    expect(frame).toMatchSnapshot();
  });

  test("ok и ошибка: метка цвета ok/err, имя, превью muted, полоса по статусу", async () => {
    const item = tool("bash", "ls", "ok", "3 файла");
    const { frame, spans } = await frameOf(
      <box flexDirection="column">
        <ToolRow item={{ ...item, startedAt: 1000, finishedAt: 2200 }} />
        <ToolRow
          item={{ ...tool("bash", "rm x", "failed", "boom"), startedAt: 5000, finishedAt: 5000 }}
        />
      </box>,
    );
    const lines = linesOf(frame);
    const ok = lineIndex(frame, "✓ bash");
    expect(lines[ok]).toBe("   ▌ ✓ bash  «ls»");
    expect(lines[ok + 1]).toBe("   ▌   └ 3 файла · 1.2s");
    expect(cellAt(spans, ok, 3).fg.equals(DARK.color.ok)).toBe(true);
    expect(cellAt(spans, ok, 5).fg.equals(DARK.color.ok)).toBe(true);
    expect(cellAt(spans, ok, 7).fg.equals(DARK.color.text)).toBe(true);
    expect(cellAt(spans, ok, 12).fg.equals(DARK.color.muted)).toBe(true);
    const err = lineIndex(frame, "✗ bash");
    expect(lines[err]).toBe("   ▌ ✗ bash  «rm x»");
    expect(lines[err + 1]).toBe("   ▌   └ boom · 0.0s");
    expect(cellAt(spans, err, 3).fg.equals(DARK.color.err)).toBe(true);
    expect(cellAt(spans, err, 5).fg.equals(DARK.color.err)).toBe(true);
    expect(frame).toMatchSnapshot();
  });

  test("без превью — только имя; тихий успех живьём — только длительность", async () => {
    const { frame } = await frameOf(
      <ToolRow item={{ ...tool("todo", "", "ok", ""), startedAt: 0, finishedAt: 300 }} />,
    );
    const lines = linesOf(frame);
    const row = lineIndex(frame, "✓ todo");
    expect(lines[row]).toBe("   ▌ ✓ todo");
    expect(lines[row + 1]).toBe("   ▌   └ 0.3s");
  });

  test("время из SessionStore: быстрый инструмент (старт и финиш в одном кадре) — · 0.0s", async () => {
    const unused = async () => {
      throw new Error("не нужен");
    };
    const store = new SessionStore({
      client: {
        send: unused as never,
        attach: unused as never,
        decide: unused,
        cancel: unused,
        history: unused,
        runCommand: unused,
      },
      sessionId: "s",
      workdir: "/w",
      scheduler: { schedule: () => () => {} },
      now: () => 42_000,
    });
    store.apply({
      event: "tool_started",
      call_id: "c1",
      name: "bash",
      args: {},
      args_preview: "true",
    });
    store.apply({
      event: "tool_finished",
      call_id: "c1",
      name: "bash",
      ok: true,
      detail: "",
      duration: 0,
    });
    const { frame } = await frameOf(<Transcript view={store.getSnapshot()} />);
    const lines = linesOf(frame);
    expect(lines[lineIndex(frame, "✓ bash") + 1]).toBe("   ▌   └ 0.0s");
    store.dispose();
  });
});

describe("memo: стриминг не перерисовывает готовые блоки", () => {
  test("дельта ответа перерисовывает только растущий блок", async () => {
    const renders = new Map<string, number>();
    const probe = (id: string) => renders.set(id, (renders.get(id) ?? 0) + 1);
    const handle: Handle = { set: () => {} };
    const done = [
      user("вопрос"),
      luna("Готовый ответ **жирный**."),
      tool("bash", "ls", "ok", "3 файла"),
      notice("info", "к сведению"),
    ];
    const streaming = (text: string): Item => ({
      kind: "assistant",
      id: "live",
      text,
      done: false,
    });
    const setup = await testRender(
      <Shell>
        <ItemRenderProbe.Provider value={probe}>
          <LiveTranscript
            initial={viewOf([...done, streaming("пишу")], { busy: true })}
            handle={handle}
          />
        </ItemRenderProbe.Provider>
      </Shell>,
      { width: 80, height: 24 },
    );
    try {
      await settle(setup);
      renders.clear();
      for (const text of ["пишу дальше", "пишу дальше и ещё"]) {
        act(() => handle.set(viewOf([...done, streaming(text)], { busy: true })));
        await settle(setup);
      }
      expect(setup.captureCharFrame()).toContain("пишу дальше и ещё");
      expect(renders.get("live")).toBe(2);
      for (const item of done) expect(renders.get(item.id)).toBeUndefined();
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

describe("индикатор работы", () => {
  test("busy без текста — «Luna думает», под ним мысль", async () => {
    const view = viewOf([user("думай"), tool("bash", "ls", "running")], {
      busy: true,
      thought: "читаю файлы",
    });
    const { frame, spans } = await frameOf(<Transcript view={view} />);
    const lines = linesOf(frame);
    const think = lineIndex(frame, "Luna думает");
    expect(lines[think]).toBe("  ⏺ Luna думает");
    expect(think).toBeGreaterThan(lineIndex(frame, "bash"));
    expect(lines[think + 1]).toBe("    читаю файлы");
    expect(cellAt(spans, think + 1, 4).fg.equals(DARK.color.muted)).toBe(true);
    expect(frame).toMatchSnapshot();
  });

  test("как только пришёл текст хода — индикатора нет", async () => {
    const view = viewOf([user("раз"), luna("ответ"), user("два"), luna("пишу", false)], {
      busy: true,
    });
    const { frame } = await frameOf(<Transcript view={view} />);
    expect(frame).not.toContain("Luna думает");
  });

  test("новый ход после ответа — индикатор снова есть", async () => {
    const view = viewOf([user("раз"), luna("ответ"), user("два")], { busy: true });
    const { frame } = await frameOf(<Transcript view={view} />);
    expect(lineIndex(frame, "Luna думает")).toBeGreaterThan(lineIndex(frame, "› два"));
  });

  test("не busy — индикатора нет", async () => {
    const { frame } = await frameOf(<Transcript view={viewOf([user("раз")])} />);
    expect(frame).not.toContain("Luna думает");
  });
});

describe("Review Focus 4: разметка и ESC в данных", () => {
  test("команда с разметкой, кириллица и ANSI-вывод — литерально, без ESC в кадре", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: команда bash, а не шаблон
    const cmd = 'echo "[/]" ${arr[$i]} **x**';
    const items = [
      user(cmd),
      tool("bash", cmd, "ok", "\x1b[31mкрасный\x1b[0m вывод"),
      tool("read_file", "папка/файл с пробелом.txt", "failed", "нет файла\x1b]0;взлом\x07"),
      notice("warn", "\x1b[2Jпредупреждение [b]x[/b]"),
    ];
    const { frame } = await frameOf(<Transcript view={viewOf(items)} />);
    const lines = linesOf(frame);
    expect(frame).not.toContain("\x1b");
    expect(lines).toContain(` ▌ › ${cmd}`);
    expect(lines).toContain(`   ▌ ✓ bash  «${cmd}»`);
    expect(lines).toContain("   ▌   └ красный вывод");
    expect(lines).toContain("   ▌ ✗ read_file  «папка/файл с пробелом.txt»");
    expect(lines).toContain("   ▌   └ нет файла");
    expect(lines).toContain("   ▌ предупреждение [b]x[/b]");
  });

  test("бегущий инструмент с разметкой в превью — литерально", async () => {
    const { frame } = await frameOf(
      <ToolRow item={tool("bash", "printf '\x1b[1m[red]x[/red]'", "running")} />,
    );
    expect(frame).not.toContain("\x1b");
    expect(linesOf(frame)).toContain("   ▌ ⏺ bash  «printf '[red]x[/red]'»");
  });
});

describe("Review Focus 2: прилипание к низу", () => {
  /** Ответ на `n` абзацев «строка k». */
  const longAnswer = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, k) => `строка ${from + k}`).join("\n\n");

  test("длинный ответ прилипает к низу; прокрутка вверх отлипает; новый ход прилипает снова", async () => {
    const handle: Handle = { set: () => {} };
    const answerId = "a-long";
    const streamed = (to: number) =>
      viewOf(
        [
          user("напиши много"),
          { kind: "assistant", id: answerId, text: longAnswer(1, to), done: false },
        ],
        {
          busy: true,
        },
      );
    const setup = await testRender(
      <Shell>
        <LiveTranscript initial={streamed(1000)} handle={handle} />
      </Shell>,
      { width: 80, height: 24 },
    );
    try {
      await settle(setup);
      expect(setup.captureCharFrame()).toContain("строка 1000");
      act(() => handle.set(streamed(2000)));
      await settle(setup);
      const bottom = setup.captureCharFrame();
      expect(bottom).toContain("строка 2000");
      expect(bottom).not.toContain("строка 1000\n");

      // пользователь прокручивает вверх — лента больше не следует за текстом
      for (let i = 0; i < 10; i++) await setup.mockMouse.scroll(10, 10, "up");
      await settle(setup);
      // последняя колонка — полоса прокрутки: её бегунок сдвигается, когда текст растёт
      const content = () =>
        setup
          .captureCharFrame()
          .split("\n")
          .map((l) => l.slice(0, 79))
          .join("\n");
      const scrolled = content();
      expect(scrolled).not.toContain("строка 2000");
      act(() => handle.set(streamed(2100)));
      await settle(setup);
      const still = content();
      expect(still).not.toContain("строка 2100");
      expect(still).toBe(scrolled);

      // новый ход — снова внизу
      act(() =>
        handle.set(
          viewOf(
            [
              user("напиши много"),
              { kind: "assistant", id: answerId, text: longAnswer(1, 2100), done: true },
              user("ещё"),
            ],
            { busy: true },
          ),
        ),
      );
      await settle(setup);
      const again = setup.captureCharFrame();
      expect(again).toContain("› ещё");
      expect(again).toContain("Luna думает");
      act(() =>
        handle.set(
          viewOf(
            [
              user("напиши много"),
              { kind: "assistant", id: answerId, text: longAnswer(1, 2100), done: true },
              user("ещё"),
              luna(longAnswer(3000, 3100), false),
            ],
            { busy: true },
          ),
        ),
      );
      await settle(setup);
      expect(setup.captureCharFrame()).toContain("строка 3100");
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

describe("баннер в ленте", () => {
  test("banner — луна и вордмарк над сообщениями", async () => {
    const { frame } = await frameOf(<Transcript view={viewOf([])} banner />, { height: 40 });
    expect(frame).toContain("YOUR AI AGENT COMPANION");
    expect(frame).toContain("AI AGENT HARNESS");
  });
});

describe("тихая полоса прокрутки (критика B3)", () => {
  test("thumbRange: доля видимого и доля прокрутки; без переполнения — нет полосы", () => {
    expect(thumbRange(10, 10, 10, 0)).toBeNull();
    expect(thumbRange(10, 10, 5, 0)).toBeNull();
    expect(thumbRange(10, 10, 100, 0)).toEqual([0, 1]);
    expect(thumbRange(10, 10, 100, 90)).toEqual([9, 1]);
    expect(thumbRange(20, 20, 40, 10)).toEqual([5, 10]);
    expect(thumbRange(0, 10, 100, 0)).toBeNull();
  });

  test("ползунок — тонкий «▐» цвета muted, дорожка — фон ленты; сплошного «█» нет", async () => {
    const answer = Array.from({ length: 200 }, (_, k) => `строка ${k}`).join("\n\n");
    const { frame, spans } = await frameOf(
      <Transcript view={viewOf([user("много"), luna(answer)])} />,
      { width: 80, height: 24 },
    );
    const column = linesOf(frame).map((l) => [...l.padEnd(80)][79]);
    expect(column).toContain(THUMB_CHAR);
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("▄");
    const row = column.indexOf(THUMB_CHAR);
    const thumb = cellAt(spans, row, 79);
    expect(thumb.fg.toInts()).toEqual(DARK.color.muted.toInts());
    expect(thumb.bg.toInts()).toEqual(DARK.color.bg.toInts());
    const track = column.findIndex((ch) => ch !== THUMB_CHAR);
    expect(cellAt(spans, track, 79).bg.toInts()).toEqual(DARK.color.bg.toInts());
  });

  test("ползунок следует за прокруткой", async () => {
    const answer = Array.from({ length: 200 }, (_, k) => `строка ${k}`).join("\n\n");
    const setup = await testRender(
      <Shell>
        <Transcript view={viewOf([user("много"), luna(answer)])} />
      </Shell>,
      { width: 80, height: 24 },
    );
    try {
      await settle(setup);
      const thumbRows = () =>
        linesOf(setup.captureCharFrame())
          .map((l, i) => ([...l.padEnd(80)][79] === THUMB_CHAR ? i : -1))
          .filter((i) => i >= 0);
      const bottom = thumbRows();
      expect(bottom.at(-1)).toBe(23);
      for (let i = 0; i < 40; i++) await setup.mockMouse.scroll(10, 10, "up");
      await settle(setup);
      const up = thumbRows();
      expect(up.length).toBe(bottom.length);
      expect(up[0] ?? 99).toBeLessThan(bottom[0] ?? 0);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

describe("перенос уведомлений по пробелам (критика B5)", () => {
  const TEXT = "нужен ключ для openai — введите его в окне (или: luna config set-key openai)";

  for (const level of ["info", "error"] as const) {
    test(`${level}: «set-key» и «(или:» не рвутся на узком экране`, async () => {
      const { frame } = await frameOf(<Transcript view={viewOf([notice(level, TEXT)])} />, {
        width: 50,
      });
      const lines = linesOf(frame);
      expect(lines.some((l) => l.includes("luna config set-key openai)"))).toBe(true);
      expect(lines.some((l) => l.endsWith("(") || l.endsWith("set-"))).toBe(false);
      // перенос был: текст не влез в одну строку
      expect(lines.filter((l) => l.trim() !== "").length).toBeGreaterThan(1);
    });
  }

  test("wrapWords: по пробелам; слово длиннее строки режется по ширине", () => {
    expect(wrapWords("a bb ccc dddd", 6)).toBe("a bb\nccc\ndddd");
    expect(wrapWords("~/.config/luna/credentials.toml, права", 16)).toBe(
      "~/.config/luna/c\nredentials.toml,\nправа",
    );
    expect(wrapWords("строка\nвторая строка", 8)).toBe("строка\nвторая\nстрока");
    expect(wrapWords("ключ", 0)).toBe("ключ");
  });
});

describe("ритм ленты", () => {
  test("между блоками — ровно одна пустая строка, как margin-bottom: 1 в Python", async () => {
    const items: Item[] = [
      user("первый вопрос"),
      tool("read_file", "README.md", "ok", "README.md 1-3"),
      luna("Ответ Luna."),
      notice("warn", "предупреждение"),
      system("системное сообщение"),
      user("второй вопрос"),
      luna("Второй ответ."),
    ];
    const { frame } = await frameOf(<Transcript view={viewOf(items)} />, { height: 40 });
    const rows = frame.split("\n").map((r) => r.replace(/▐\s*$/, "").trimEnd());
    const first = rows.findIndex((r) => r.includes("первый вопрос"));
    const last = rows.findIndex((r) => r.includes("Второй ответ."));
    expect(first).toBe(1); // отступ сверху у первого сообщения
    const body = rows.slice(first, last + 1);
    // блоки — непустые серии строк; между сериями ровно одна пустая строка
    const gaps: number[] = [];
    let blank = 0;
    for (const row of body) {
      if (row.trim() === "") blank += 1;
      else {
        if (blank > 0) gaps.push(blank);
        blank = 0;
      }
    }
    expect(gaps).toHaveLength(items.length - 1);
    expect(new Set(gaps)).toEqual(new Set([1]));
  });

  test("пустая лента (после /clear) — без случайных символов и полосы", async () => {
    const { frame } = await frameOf(<Transcript view={viewOf([])} />);
    expect(frame.trim()).toBe("");
  });
});

test("ask_user · история различает ответ и пропуск, не выводит управляющие коды", async () => {
  const item = tool("ask_user", "Как сохранить?", "ok");
  const { frame } = await frameOf(
    <>
      <ToolRow item={{ ...item, answers: ["CSV", "\x1b[31mJSON"] }} />
      <ToolRow item={{ ...item, answers: [] }} />
    </>,
  );
  expect(frame).toContain("Вопрос");
  expect(frame).toContain("Ответ — CSV, JSON");
  expect(frame).toContain("Вопрос пропущен");
  expect(frame).not.toContain("ask_user");
});
