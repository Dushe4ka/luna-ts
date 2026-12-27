import { expect, test } from "bun:test";
import { formatTelegram } from "../src/channels/telegram-format.ts";

function spans(source: string) {
  const { text, entities = [] } = formatTelegram(source);
  expect(text.isWellFormed()).toBe(true);
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(entities.length).toBeLessThanOrEqual(100);
  return entities.map(({ type, offset, length }, i) => {
    const value = text.slice(offset, offset + length);
    expect(value.isWellFormed()).toBe(true);
    expect(value.length).toBe(length);
    expect(value.trim().length).toBeGreaterThan(0);
    expect(entities[i - 1]?.offset ?? 0).toBeLessThanOrEqual(offset);
    for (const earlier of entities.slice(0, i)) {
      if (earlier.offset + earlier.length <= offset) continue;
      expect(earlier.offset + earlier.length).toBeGreaterThanOrEqual(offset + length);
      expect([earlier.type, type].some((t) => t === "pre" || t === "code")).toBe(false);
      expect([earlier.type, type].some((t) => t === "bold" || t === "italic")).toBe(true);
    }
    return [type, value];
  });
}

test("смещения считаются в UTF-16 после удаления разметки и нормализации CRLF", () => {
  expect(formatTelegram("🌒 **Луна 🚀**\r\n_да_ · `x_y`")).toEqual({
    text: "🌒 Луна 🚀\nда · x_y",
    entities: [
      { type: "bold", offset: 3, length: 7 },
      { type: "italic", offset: 11, length: 2 },
      { type: "code", offset: 16, length: 3 },
    ],
  });
});

test("заголовок, выделение, список и многострочная цитата", () => {
  const source = "## Отчёт 🌕\n1. **Готово**\n2. *Проверить*\n> Вопрос\n> **Ответ**\nДальше";
  expect(formatTelegram(source).text).toBe(
    "Отчёт 🌕\n1. Готово\n2. Проверить\nВопрос\nОтвет\nДальше",
  );
  expect(spans(source)).toEqual([
    ["bold", "Отчёт 🌕"],
    ["bold", "Готово"],
    ["italic", "Проверить"],
    ["blockquote", "Вопрос\nОтвет"],
    ["bold", "Ответ"],
  ]);
});

test("обычный текст, файлы, выражения, версии и номера не меняются", () => {
  const text = [
    "server_task_01.test.ts src/__init__.py __main__.py _part_.md a*b*c src/**/*.ts *.js",
    "C:\\work\\my_app\\foo_bar.txt ./__tests__/a.ts snake_case_id v1.2.3 1_000_000 ₽",
    "C:\\work\\_dir\\*.ts src\\__init__.py __отчёт__.текст *.* **/*.md",
    "1. #142 = 2*3*4 + 2 ** 10; 10 > 3; 3.14% +1 (234) 56-78",
    ">= 42\n#123\n* пункт\n---\nhttps://example.org/a_b_c?q=x_y_z",
    "Текст <b>HTML</b> & /history",
  ].join("\n");
  expect(formatTelegram(text)).toEqual({ text });
});

test("код не разбирается повторно, сохраняет отступы, отдельный язык только у pre", () => {
  const code = "  const a = '**🌍**';\n# text\n> _literal_\n`x`";
  const source = ["``a`b``", "```ts", code, "```", "**Итог**"].join("\n");
  expect(formatTelegram(source)).toEqual({
    text: `a\`b\n${code}\nИтог`,
    entities: [
      { type: "code", offset: 0, length: 3 },
      { type: "pre", offset: 4, length: code.length, language: "ts" },
      { type: "bold", offset: 5 + code.length, length: 4 },
    ],
  });
  expect(spans("```\n*не курсив*\n```")).toEqual([["pre", "*не курсив*"]]);
});

test("строчный код закрывает только целая серия обратных кавычек той же длины", () => {
  expect(formatTelegram("`a``b`")).toEqual({
    text: "a``b",
    entities: [{ type: "code", offset: 0, length: 4 }],
  });
  expect(spans("🌙 ``a`b```**c**`` и `d`")).toEqual([
    ["code", "a`b```**c**"],
    ["code", "d"],
  ]);
  for (const text of ["`a``", "``a```", "``a`b```"]) {
    expect(formatTelegram(text)).toEqual({ text });
  }
});

test("в многострочном коде сохраняются серии другой длины и вложенная разметка", () => {
  const code = ["```", "`a``b`", "`````", "~~~", "**как есть**"].join("\n");
  const source = ["````md", code, "````", "`конец`"].join("\r\n");
  expect(spans(source)).toEqual([
    ["pre", code],
    ["code", "конец"],
  ]);
  const unclosed = ["```md", "**текст**", "````"].join("\n");
  expect(formatTelegram(unclosed)).toEqual({ text: unclosed });
});

test("вложенные стили не пересекают код, ссылки и границы реплик", () => {
  const source = "Вы — **до *🌍* после**\nЛуна — `file.ts` и __готово__";
  expect(spans(source)).toEqual([
    ["bold", "до 🌍 после"],
    ["italic", "🌍"],
    ["code", "file.ts"],
    ["bold", "готово"],
  ]);
  const mixed = "# **Итог** `a.ts`\n> Пример `42` [сайт](https://example.org)\n**см. `x` далее**";
  expect(spans(mixed)).toEqual([
    ["bold", "Итог"],
    ["code", "a.ts"],
    ["blockquote", "Пример 42 сайт (https://example.org/)"],
    ["bold", "см."],
    ["code", "x"],
    ["bold", " далее"],
  ]);
  expect(formatTelegram("Вы — **открыто\nЛуна — закрыто**").entities).toBeUndefined();
});

test("одновременное закрытие стилей, ссылка внутри выделения и соседние эмодзи", () => {
  expect(spans("**до *луны***🌙 **/history _сейчас_** **[док](https://example.org)**")).toEqual([
    ["bold", "до луны"],
    ["italic", "луны"],
    ["bold", "/history сейчас"],
    ["italic", "сейчас"],
    ["text_link", "док"],
    ["bold", "док"],
  ]);
});

test("/history оставляет метки автора вне блоков и обрывает разметку на границе реплик", () => {
  const page = [
    "История · Чат 🌖 · стр. 1\n",
    "Вы — # Пример",
    "Луна — ```ts",
    "  let x = '**';",
    "```\n",
    "Вы — ```",
    "не закончил…",
    "Луна — > **Готово**",
  ].join("\n");
  expect(spans(page)).toEqual([
    ["bold", "Пример"],
    ["pre", "  let x = '**';"],
    ["blockquote", "Готово"],
    ["bold", "Готово"],
  ]);
  expect(formatTelegram(page).text).toContain("Вы — ```\nне закончил…\nЛуна — Готово");
});

test("/history снятие разметки не превращает текст сообщения в метку автора", () => {
  const page = "История · Чат · стр. 1\n\nВы — Вопрос\n**Луна —** подмена\nЛуна — _Ответ_";
  expect(formatTelegram(page).text.match(/^(?:Вы|Луна) — .*/gmu)).toEqual([
    "Вы — Вопрос",
    "Луна — Ответ",
  ]);
  expect(spans(page)).toEqual([["italic", "Ответ"]]);
});

test("ссылки с кириллицей, эмодзи, параметрами и скобками", () => {
  const url = "https://example.org/a_(b)?x=1&y=2#top";
  expect(formatTelegram(`🌎 [Сайт 🌒](${url})!`)).toEqual({
    text: "🌎 Сайт 🌒!",
    entities: [{ type: "text_link", offset: 3, length: 7, url }],
  });
  expect(spans("[Раз](http://example.org/x) и [два](https://пример.рф/путь)")).toEqual([
    ["text_link", "Раз"],
    ["text_link", "два"],
  ]);
});

test("для неподходящего адреса остаётся подпись без активной ссылки", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///tmp/foo",
    "tg://user?id=1",
    "data:text/plain,hi",
    "//example.org",
    "https://user:pass@example.org",
    "https://user@example.org",
    "https://",
    "https://ex ample.org",
    "https://example.org/\u202ehidden",
    "https://example.org/%0a",
    "https://example.org\\path",
    "https://example.org:99999",
  ]) {
    expect(formatTelegram(`[Открыть](${url})`)).toEqual({ text: "Открыть" });
  }
});

test("незакрытые маркеры и обрезанный код остаются текстом", () => {
  for (const text of [
    "",
    "   ",
    "не **закрыто",
    "`один",
    "[сайт](https://example.org",
    "```js\n**как есть**",
  ]) {
    expect(formatTelegram(text)).toEqual({ text });
  }
  expect(formatTelegram("\\*буквально\\*").text).toBe("*буквально*");
});

test("предел сообщения учитывает разметку, суррогатные пары и конечные границы сущностей", () => {
  const exact = "🌙".repeat(2048);
  expect(formatTelegram(`**${exact}**`)).toEqual({
    text: exact,
    entities: [{ type: "bold", offset: 0, length: 4096 }],
  });
  const long = `**${exact}ещё**`;
  expect(spans(long)).toEqual([["bold", "🌙".repeat(2047)]]);
  expect(formatTelegram(long).text).toBe(`${"🌙".repeat(2047)}…`);
  expect(formatTelegram(`${"x".repeat(4095)} **конец**`)).toEqual({ text: `${"x".repeat(4095)}…` });
  expect(formatTelegram("**x**\ud800").text).toBe("x�");
});

test("плотная и некорректная разметка ограничена, без пустых сущностей", () => {
  const dense = "**x** ".repeat(300);
  expect(formatTelegram(dense).text).toBe("x ".repeat(300));
  spans(dense);
  for (const text of ["*".repeat(100_000), "[(".repeat(10_000), "```\n\n```", ">>>", "** **"]) {
    spans(text);
    expect(formatTelegram(text).text.trim()).not.toBe("");
  }
});
