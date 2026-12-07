/**
 * Спайк OpenTUI + React (фаза 5a, задача 1): ширина символов в рамке, вставка, markdown,
 * дописывание markdown по частям, клавиши в `useKeyboard` и кадр `luna __tui-selfcheck`.
 * Ответы и выводы — в `docs/superpowers/notes/2026-12-06-opentui-spike.md`.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type InputRenderable,
  type KeyEvent,
  SyntaxStyle,
  type TextareaRenderable,
} from "@opentui/core";
import { MockTreeSitterClient } from "@opentui/core/testing";
import { useKeyboard, useRenderer } from "@opentui/react";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useMemo, useState } from "react";
import { runTuiSelfcheck, SelfcheckFrame } from "../src/tui/selfcheck.tsx";

/**
 * Рендерит узел, отдаёт кадр после `renderOnce` и всегда уничтожает рендерер. `destroy` — внутри
 * `act`: иначе React предупреждает об обновлении корня вне `act` при размонтировании.
 */
async function frameOf(node: ReactNode, width: number, height: number): Promise<string> {
  const setup = await testRender(node, { width, height });
  try {
    await setup.renderOnce();
    return setup.captureCharFrame();
  } finally {
    act(() => setup.renderer.destroy());
  }
}

/** Колонка (в ячейках терминала) последнего символа `ch` в строке; −1 — нет. */
function lastColumn(line: string, ch: string): number {
  const at = line.lastIndexOf(ch);
  return at < 0 ? -1 : Bun.stringWidth(line.slice(0, at));
}

/**
 * Markdown с минимальной темой токенов; `SyntaxStyle` принадлежит рендереру. `highlight` —
 * настоящий tree-sitter; без него подсветку отдаёт мгновенный мок: настоящий клиент не успевает
 * подняться до `destroy` и сыплет предупреждениями «Code highlighting failed».
 */
function Md({
  content,
  streaming = false,
  highlight = false,
}: {
  content: string;
  streaming?: boolean;
  highlight?: boolean;
}) {
  const renderer = useRenderer();
  const style = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          "markup.heading": { fg: "#58A6FF", bold: true },
          "markup.strong": { bold: true },
          "markup.list": { fg: "#FF7B72" },
          "markup.raw": { fg: "#A5D6FF" },
          keyword: { fg: "#FF0000" },
          default: { fg: "#E6EDF3" },
        },
        renderer.nativeScene,
      ),
    [renderer],
  );
  const mock = useMemo(() => new MockTreeSitterClient({ autoResolveTimeout: 0 }), []);
  return highlight ? (
    <markdown content={content} syntaxStyle={style} streaming={streaming} />
  ) : (
    <markdown content={content} syntaxStyle={style} streaming={streaming} treeSitterClient={mock} />
  );
}

/** Ручка теста: компонент кладёт сюда сеттер своего состояния. */
interface GrowingHandle {
  set: ((text: string, streaming: boolean) => void) | null;
}

/** Markdown, текст которого тест дописывает по частям через `handle.set`. */
function Growing({ handle }: { handle: GrowingHandle }) {
  const [state, setState] = useState({ text: "", streaming: true });
  handle.set = (text, streaming) => setState({ text, streaming });
  return <Md content={state.text} streaming={state.streaming} />;
}

/** Записывает имя и `ctrl` каждой нажатой клавиши в `keys`. */
function Keys({ keys }: { keys: Pick<KeyEvent, "name" | "ctrl">[] }) {
  useKeyboard((key) => {
    keys.push({ name: key.name, ctrl: key.ctrl });
  });
  return <text>клавиши</text>;
}

const DOC = [
  "# Заголовок спайка",
  "",
  "- первый пункт",
  "- второй **жирный** пункт",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
].join("\n");

describe("спайк OpenTUI", () => {
  test("кириллица, CJK и эмодзи не ломают рамку", async () => {
    const frame = await frameOf(
      <box border width={40} height={8}>
        <text>Привет, мир</text>
        <text>日本語</text>
        <text>😀 ок</text>
      </box>,
      40,
      8,
    );
    const rows = frame.split("\n");
    const texts = ["Привет, мир", "日本語", "😀 ок"];
    for (const text of texts) expect(rows.some((row) => row.includes(text))).toBe(true);
    const bordered = rows.filter((row) => row.includes("│"));
    expect(bordered.length).toBeGreaterThanOrEqual(texts.length);
    const columns = new Set(bordered.map((row) => lastColumn(row, "│")));
    expect([...columns]).toEqual([39]);
  });

  test("вставка многострочного текста в textarea приходит целиком", async () => {
    let area: TextareaRenderable | null = null;
    const setup = await testRender(
      <textarea
        ref={(node: TextareaRenderable | null) => {
          area = node;
        }}
        focused
        width={40}
        height={6}
      />,
      { width: 40, height: 6 },
    );
    try {
      await setup.renderOnce();
      await setup.mockInput.pasteBracketedText("строка 1\nстрока 2\r\nстрока 3");
      await setup.renderOnce();
      const text = (area as TextareaRenderable | null)?.plainText ?? "";
      expect(text).toContain("строка 1");
      expect(text).toContain("строка 2");
      expect(text).toContain("строка 3");
      // `\r\n` приводится к `\n`: три строки, без `\r`
      expect(text.split("\n")).toEqual(["строка 1", "строка 2", "строка 3"]);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("вставка многострочного текста в однострочный input", async () => {
    const ref: { current: InputRenderable | null } = { current: null };
    const seen: string[] = [];
    const setup = await testRender(
      <input
        ref={(node: InputRenderable | null) => {
          ref.current = node;
        }}
        focused
        width={40}
        onInput={(value: string) => seen.push(value)}
      />,
      { width: 40, height: 3 },
    );
    try {
      await setup.renderOnce();
      await setup.mockInput.pasteBracketedText("строка 1\nстрока 2");
      await setup.renderOnce();
      const value = ref.current?.value ?? "";
      // однострочное поле выбрасывает переводы строк без разделителя: строки склеиваются,
      // поэтому поле ввода чата — `<textarea>`, а не `<input>`
      expect(value).toBe("строка 1строка 2");
      expect(seen.at(-1)).toBe(value);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("markdown: заголовок, список, жирный, код", async () => {
    const frame = await frameOf(<Md content={DOC} />, 60, 12);
    expect(frame).toContain("Заголовок спайка");
    expect(frame).not.toContain("# Заголовок");
    expect(frame).toContain("первый пункт");
    expect(frame).toContain("второй жирный пункт");
    expect(frame).not.toContain("**");
    expect(frame).toContain("const answer = 42;");
    expect(frame).not.toContain("```");
  });

  test("markdown: блок кода подсвечивается цветами SyntaxStyle", async () => {
    const setup = await testRender(<Md content={DOC} highlight />, { width: 60, height: 12 });
    try {
      // подсветка асинхронная (tree-sitter в воркере): ждём реальное время, не проходы рендера
      const keywordColor = () =>
        setup
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.startsWith("const"))
          ?.fg.toString();
      const started = Date.now();
      while (Date.now() - started < 10_000) {
        await setup.renderOnce();
        if (keywordColor() === "rgba(1.00, 0.00, 0.00, 1.00)") break;
        await Bun.sleep(20);
      }
      expect(keywordColor()).toBe("rgba(1.00, 0.00, 0.00, 1.00)");
    } finally {
      act(() => setup.renderer.destroy());
    }
    // ожидание подсветки до 10 с — тесту нужен свой лимит больше 5 с по умолчанию
  }, 15_000);

  test("markdown дописывается по частям", async () => {
    const full = await frameOf(<Md content={DOC} />, 60, 12);
    const handle: GrowingHandle = { set: null };
    const setup = await testRender(<Growing handle={handle} />, { width: 60, height: 12 });
    try {
      const parts = [DOC.slice(0, 25), DOC.slice(0, 60), DOC];
      for (const [i, part] of parts.entries()) {
        const done = i === parts.length - 1;
        act(() => handle.set?.(part, !done));
        await setup.flush();
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).toBe(full);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("Ctrl+B, Ctrl+G и Esc доходят до useKeyboard", async () => {
    const keys: Pick<KeyEvent, "name" | "ctrl">[] = [];
    let escDelayMs = -1;
    const setup = await testRender(<Keys keys={keys} />, { width: 20, height: 3 });
    try {
      await setup.renderOnce();
      setup.mockInput.pressKey("b", { ctrl: true });
      setup.mockInput.pressKey("g", { ctrl: true });
      setup.mockInput.pressEscape();
      // одиночный ESC неоднозначен (начало escape-последовательности?): парсер stdin отдаёт его
      // по своему таймеру (реальное время), а не сразу
      const started = Date.now();
      while (keys.length < 3 && Date.now() - started < 1000) await Bun.sleep(5);
      escDelayMs = Date.now() - started;
      expect(keys).toEqual([
        { name: "b", ctrl: true },
        { name: "g", ctrl: true },
        { name: "escape", ctrl: false },
      ]);
      expect(escDelayMs).toBeLessThan(1000);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("SelfcheckFrame рисует маркеры", async () => {
    const frame = await frameOf(<SelfcheckFrame />, 60, 12);
    expect(frame).toContain("luna tui selfcheck");
    expect(frame).toContain("Привет");
    expect(frame).toContain("日本語");
  });

  test("runTuiSelfcheck печатает размер кадра и число встроенных тем и выходит с 0", async () => {
    const home = mkdtempSync(join(tmpdir(), "luna-selfcheck-"));
    let out = "";
    let err = "";
    try {
      const code = await runTuiSelfcheck([], {
        env: { HOME: home, XDG_CONFIG_HOME: join(home, "cfg") },
        cwd: ".",
        out: (text) => {
          out += text;
        },
        err: (text) => {
          err += text;
        },
      });
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(out).toBe("tui-selfcheck ok 60x12 app=80x24 themes=6\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
