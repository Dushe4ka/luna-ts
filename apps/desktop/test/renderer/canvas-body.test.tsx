/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { CanvasDoc } from "@luna/protocol";
import { fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { CanvasBody, type Props } from "../../src/renderer/src/canvas/CanvasBody.tsx";
import { withDom } from "./setup.ts";

withDom();

function fixture(content: string, overrides: Partial<CanvasDoc> = {}) {
  const doc: CanvasDoc = {
    id: "a",
    title: "Заголовок панели",
    format: "markdown",
    content,
    version: 1,
    changes: [],
    ...overrides,
  };
  return {
    doc,
    value: content,
    view: "document" as const,
    busy: false,
    onAsk: mock(() => {}),
    onChange: mock(() => {}),
    onReview: mock<Props["onReview"]>(() => {}),
    onLink: mock(() => {}),
  };
}

function Controlled(props: Props) {
  const [value, setValue] = useState(props.value);
  return (
    <CanvasBody
      {...props}
      value={value}
      onChange={(next) => {
        setValue(next);
        props.onChange(next);
      }}
    />
  );
}

test("Разметка, таблица и адреса заголовков в document и preview считают UTF-16 и CRLF", () => {
  const props = fixture(
    "# Орёл 🌙\r\n\r\n**Важно**\r\n## Сравнение\r\n\r\n| Дом | Цена |\r\n|---|---:|\r\n| А | 5 |",
  );
  const ui = render(<CanvasBody {...props} />);
  for (const view of ["document", "preview"] as const) {
    ui.rerender(<CanvasBody {...props} view={view} />);
    expect(ui.getByRole("heading", { name: "Орёл 🌙" }).id).toBe("canvas-line-0");
    expect(ui.getByRole("heading", { name: "Сравнение" }).id).toBe(
      `canvas-line-${props.value.indexOf("##")}`,
    );
    expect(ui.getByText("Важно").tagName).toBe("STRONG");
    expect(ui.getByRole("table").textContent).toContain("Цена");
    expect(ui.queryByText(props.doc.title)).toBeNull();
  }
});

test("Выделение повторяющейся фразы в оформленном тексте и своя инструкция", () => {
  const props = fixture("🌙\n\nтот же **тот же** конец");
  const ui = render(<CanvasBody {...props} />);
  const target = ui.container.querySelector("strong");
  if (!target?.firstChild) throw Error("Нет жирного текста");
  const range = document.createRange();
  range.setStart(target.firstChild, 0);
  range.setEnd(target.firstChild, 6);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.mouseUp(target);
  fireEvent.click(ui.getByText("С Luna"));
  const input = ui.getByLabelText("Инструкция для Luna");
  expect(document.activeElement).toBe(input);
  fireEvent.input(input, { target: { value: " Замени " } });
  fireEvent.submit(input.closest("form") as HTMLFormElement);
  const start = props.value.lastIndexOf("тот же");
  expect(props.onAsk).toHaveBeenCalledWith("Замени", start, start + 6);
  expect(props.onChange).not.toHaveBeenCalled();
  window.getSelection()?.removeAllRanges();
});

test("Изменение абзаца сохраняет соседей и фокус при разделении абзаца, команда работает на черновике", () => {
  const props = fixture("# 🌙\r\n\r\nДо\r\n\r\n## Конец");
  const ui = render(<Controlled {...props} />);
  fireEvent.click(ui.getByLabelText(`Редактировать абзац с позиции ${props.value.indexOf("До")}`));
  const field = ui.getByLabelText("Редактировать абзац") as HTMLTextAreaElement;
  expect(field.value).toBe("До");
  fireEvent.input(field, { target: { value: "🌙\n\nПосле" } });
  const next = props.value.replace("До", "🌙\r\n\r\nПосле");
  expect(props.onChange).toHaveBeenCalledWith(next);
  expect(document.activeElement).toBe(field);
  field.setSelectionRange(4, 9);
  fireEvent.mouseUp(field);
  fireEvent.click(ui.getByText("Сократить"));
  const start = next.indexOf("После");
  expect(props.onAsk).toHaveBeenCalledWith("Сократи фрагмент", start, start + 5);
  expect(ui.getByText("Конец").id).toBe(`canvas-line-${next.indexOf("##")}`);
});

test("Пустой документ доступен с клавиатуры, Escape завершает редактирование", () => {
  const props = fixture("");
  const ui = render(<Controlled {...props} />);
  fireEvent.click(ui.getByRole("button", { name: /Редактировать абзац/ }));
  const field = ui.getByRole("textbox");
  fireEvent.input(field, { target: { value: "## Тема" } });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(ui.getByRole("heading").textContent).toBe("Тема");
});

test("Исходник HTML и кода редактируется как текст, команды учитывают UTF-16", () => {
  const props = fixture("🌙\r\n<em>да</em>", { format: "html" });
  const ui = render(<CanvasBody {...props} view="source" />);
  const field = ui.getByRole("textbox") as HTMLTextAreaElement;
  field.focus();
  field.setSelectionRange(7, 9);
  fireEvent.keyUp(field, { key: "Shift" });
  fireEvent.click(ui.getByText("Упростить"));
  expect(props.onAsk).toHaveBeenCalledWith("Упрости фрагмент", 8, 10);
  fireEvent.input(field, { target: { value: "нет" } });
  expect(props.onChange).toHaveBeenCalledWith("нет");
  const code = fixture("<em>код</em>", { format: "code" });
  ui.rerender(<CanvasBody {...code} view="source" />);
  expect((ui.getByRole("textbox") as HTMLTextAreaElement).value).toEqual(code.value);
  ui.rerender(<CanvasBody {...code} view="preview" />);
  expect(ui.container.querySelector("pre")?.textContent).toBe(code.value);
  expect(ui.container.querySelector("em")).toBeNull();
});

test("HTML состоит только из статических элементов, без загрузок, атрибутов и интерактивных узлов", () => {
  const props = fixture(
    `<!doctype html><head><style>bad</style></head><h2 id="bad">Тема</h2>
    <p onclick="bad()" style="background:url(x)">До &amp; <b>после</b></p>
    <form><input><button>bad</button></form><iframe src="x"></iframe><script>bad()</script>
    <img src="x"><link href="x"><svg onload="bad()"></svg><a href="javascript:bad()">ссылка</a>
    <object data="x"></object><video src="x"></video>&lt;script&gt;`,
    { format: "html" },
  );
  const ui = render(<CanvasBody {...props} view="preview" />);
  const html = ui.container.querySelector(".cvb-html");
  expect(html?.textContent).toContain("До & после");
  expect(html?.textContent).toContain("<script>");
  expect(html?.textContent).not.toContain("bad");
  expect(
    Array.from(html?.querySelectorAll("*") ?? []).map((e) => [e.tagName, e.attributes.length]),
  ).toEqual([
    ["H2", 0],
    ["P", 0],
    ["B", 0],
    ["SPAN", 0],
  ]);
});

test("Markdown не выполняет HTML и передаёт внешние ссылки через onLink", () => {
  const props = fixture("[пример](https://example.org)\n\n<img src='x'>");
  const ui = render(<CanvasBody {...props} view="preview" />);
  fireEvent.click(ui.getByRole("link"));
  expect(props.onLink).toHaveBeenCalledWith("https://example.org");
  expect(ui.container.querySelector("img")).toBeNull();
});

test("Рецензия показывает замену, вставку и удаление, передаёт ID и ручной текст", () => {
  const props = fixture("🌙 Тест\n\nХвост", {
    changes: [
      { id: "a", start: 3, end: 7, text: "Новое" },
      { id: "b", start: 9, end: 9, text: "Перед" },
      { id: "c", start: 9, end: 14, text: "" },
    ],
  });
  const ui = render(<CanvasBody {...props} />);
  const first = within(ui.getByRole("region", { name: "Правка 1" }));
  expect(first.getByText("Тест").tagName).toBe("DEL");
  expect(first.getByText("Новое").tagName).toBe("INS");
  expect(ui.getByText("Перед").tagName).toBe("INS");
  expect(ui.getByText("Хвост").tagName).toBe("DEL");
  fireEvent.click(first.getByText("Принять"));
  fireEvent.click(first.getByText("Отклонить"));
  fireEvent.click(first.getByLabelText("Изменить"));
  const field = first.getByRole("textbox");
  expect(document.activeElement).toBe(field);
  fireEvent.input(field, { target: { value: "Свой текст" } });
  fireEvent.click(first.getByText("Принять"));
  fireEvent.click(ui.getByText("Принять все"));
  fireEvent.click(ui.getByText("Отклонить все"));
  expect(props.onReview.mock.calls).toEqual([
    [["a"], true],
    [["a"], false],
    [["a"], true, "Свой текст"],
    [["a", "b", "c"], true],
    [["a", "b", "c"], false],
  ]);
  ui.rerender(<CanvasBody {...props} busy />);
  expect(ui.getAllByRole("button").every((b) => b.hasAttribute("disabled"))).toBe(true);
  ui.rerender(<CanvasBody {...props} value="Свежий текст" />);
  expect(ui.queryByText("Принять все")).toBeNull();
  expect(ui.getByText("Свежий текст")).toBeTruthy();
});

test("Заголовки по строкам пропускают код и учитывают подчёркнутый заголовок", () => {
  const props = fixture("~~~md\n\n# код\n~~~\n\n🌙 Тема\n===\n\n### План");
  const ui = render(<CanvasBody {...props} />);
  for (const view of ["document", "preview"] as const) {
    ui.rerender(<CanvasBody {...props} view={view} />);
    expect(ui.getAllByRole("heading").map((h) => h.id)).toEqual([
      `canvas-line-${props.value.indexOf("🌙")}`,
      `canvas-line-${props.value.indexOf("###")}`,
    ]);
  }
});

test("Выделение ячейки таблицы использует позиции Markdown, смена черновика сбрасывает диапазон", () => {
  const props = fixture("🌙\n\n| А | Б |\n|---|---|\n| слово | **слово** |");
  const ui = render(<CanvasBody {...props} />);
  const target = ui.container.querySelector("td strong");
  if (!target) throw Error("Нет ячейки");
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(target);
  fireEvent.click(ui.getByLabelText("Сделать списком"));
  const start = props.value.lastIndexOf("слово");
  expect(props.onAsk).toHaveBeenCalledWith("Оформи фрагмент списком", start, start + 5);
  fireEvent.mouseUp(target);
  expect(ui.getByText("С Luna")).toBeTruthy();
  ui.rerender(<CanvasBody {...props} value={props.value.replace("слово", "фраза")} />);
  expect(ui.queryByText("С Luna")).toBeNull();
  selection?.removeAllRanges();
});

test("Превью при рецензии содержит только исходный документ, смена версии сбрасывает правку", () => {
  const props = fixture("Текст", { changes: [{ id: "1", start: 0, end: 5, text: "Версия" }] });
  const ui = render(<CanvasBody {...props} />);
  fireEvent.click(ui.getByLabelText("Изменить"));
  fireEvent.input(ui.getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(ui.getByText("Принять"));
  expect(props.onReview).toHaveBeenCalledWith(["1"], true, "");
  ui.rerender(<CanvasBody {...props} doc={{ ...props.doc, version: 2 }} />);
  expect(ui.queryByRole("textbox")).toBeNull();
  ui.rerender(<CanvasBody {...props} view="preview" />);
  expect(ui.container.textContent).toEqual(props.value);
});

test("HTML применяет локальные стили по тегу, классу и id, inline важнее и атрибуты не переносятся", () => {
  const props = fixture(
    `<html><head><title>Скрыто</title><style>
    /* макет */ body { background: #fafafa; padding: 1rem 24px }
    #intro { color: navy; font-weight: 700 }
    p.lead { color: red; padding: 4px 8px 12px }
    .lead { padding: 0; font-size: 1.5em; font-weight: normal }
    p, h2 { text-align: center; font-style: italic }
    </style></head><body><h2>Тема</h2>
    <p id="intro" class="other lead" style="padding-left: 6px; font-style:normal; line-height:1.5">Введение</p>
    <p style="color:teal">Дальше</p></body></html>
    <style>p {color:orange} h2 {font-family:Georgia, serif; letter-spacing: .5px}</style>`,
    { format: "html" },
  );
  const ui = render(<CanvasBody {...props} view="preview" />);
  const intro = ui.getByText("Введение");
  expect(intro.style.color).toBe("navy");
  expect(intro.style.fontWeight).toBe("700");
  expect(intro.style.fontStyle).toBe("normal");
  expect(intro.style.fontSize).toBe("24px");
  expect(intro.style.lineHeight).toBe("1.5");
  expect(intro.style.paddingTop).toBe("4px");
  expect(intro.style.paddingRight).toBe("8px");
  expect(intro.style.paddingBottom).toBe("12px");
  expect(intro.style.paddingLeft).toBe("6px");
  expect(intro.style.textAlign).toBe("center");
  expect(intro.parentElement?.style.paddingTop).toBe("16px");
  expect(intro.parentElement?.style.backgroundColor).toBeTruthy();
  expect(intro.getAttributeNames()).toEqual(["style"]);
  expect(ui.getByText("Тема").style.fontFamily).toContain("georgia");
  expect(ui.getByText("Тема").style.letterSpacing).toBe("0.5px");
  expect(ui.getByText("Дальше").style.color).toBe("teal");
  expect(ui.queryByText("Скрыто")).toBeNull();
  expect(ui.container.querySelector("style,link")).toBeNull();
});

test("HTML сохраняет nav и инертный текст ссылок, не вызывает onLink", () => {
  const props = fixture(
    `<nav><a href="https://example.org/" target="_blank" download onclick="bad()">Главная</a>
    <a href="#local"><b>Проекты</b></a></nav><aside>Архив</aside>
    <style>a {color:rgb(20, 40, 60); text-decoration:underline} nav {background:rgba(1,2,3,.5)}</style>`,
    { format: "html" },
  );
  const ui = render(<CanvasBody {...props} view="preview" />);
  const nav = ui.getByRole("navigation");
  expect(nav.style.backgroundColor).toBeTruthy();
  const label = within(nav).getByText("Главная");
  expect(label.tagName).toBe("SPAN");
  expect(label.style.color).toBeTruthy();
  expect(label.style.textDecoration).toBe("underline");
  expect(ui.getByRole("complementary").textContent).toBe("Архив");
  expect(nav.querySelector("a, [href], [tabindex], [onclick], [download]")).toBeNull();
  fireEvent.click(label);
  expect(props.onLink).not.toHaveBeenCalled();
});

test("HTML отбрасывает загрузки CSS, выражения, псевдоселекторы, размеры за пределами диапазона", () => {
  const props = fixture(
    `<style>
    @import url(https://example.org/file);
    @font-face {font-family:site; src:url(bad)}
    @media screen { p {color:red} }
    * {font-weight:bold} .cvb p {color:blue} p:hover {color:green}
    p {position:fixed;z-index:100;display:none; color:var(--text); background:url(bad);
      --text:orange; font-family:site; padding:900px; line-height:0; margin:-1px;
      text-decoration:url(x); cursor:url(x); background-color:rgb(999,0,0)}
    </style><script>if (a<b) bad()</script>
    <p title=" style='color:red'" style="color:expression(x); background:u\\72l(x);font-size:0px;
      margin:calc(10px);padding:2px -1px;transform:scale(2);filter:url(#x);behavior:url(bad)">Текст</p>
    <p style="background-image:image-set('bad');color:red!important;font-style:italic">Разрешённое</p>`,
    { format: "html" },
  );
  const ui = render(<CanvasBody {...props} view="preview" />);
  expect(ui.getByText("Текст").getAttributeNames()).toEqual([]);
  const safe = ui.getByText("Разрешённое");
  expect(safe.style.length).toBe(1);
  expect(safe.style.fontStyle).toBe("italic");
  expect(ui.container.querySelector("style,link,script,iframe,img,form,object,svg")).toBeNull();
});

test("HTML ограничивает глубину, число правил и объём стилей, включая повреждённую разметку", () => {
  const props = fixture(
    `<style>p {color:red}${" ".repeat(17000)}</style>
    <style>${"p{color:navy}".repeat(128)}p{color:red}</style>
    ${"<div>".repeat(200)}<b>Внутри</b>${"</div>".repeat(200)}
    <p style="${" ".repeat(2100)}color:green">Конец</p><div title="не закрыто`,
    { format: "html" },
  );
  const ui = render(<CanvasBody {...props} view="preview" />);
  expect(ui.container.querySelectorAll(".cvb-html div").length).toBeLessThanOrEqual(32);
  expect(ui.getByText("Конец").style.color).toBe("navy");
  expect(ui.container.textContent).toContain("Внутри");
});
