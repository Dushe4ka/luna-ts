/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { QuickPanel } from "../../src/renderer/src/orb/QuickPanel.tsx";
import { Sphere } from "../../src/renderer/src/orb/Sphere.tsx";
import { DEFAULT_ORB, type OrbAction, type QuickProps } from "../../src/shared/orb.ts";
import { withDom } from "./setup.ts";

withDom();

function panel(overrides: Partial<QuickProps> = {}) {
  const actions: OrbAction[] = [];
  const edits: string[] = [];
  const props: QuickProps = {
    prefs: { ...DEFAULT_ORB, mic: true },
    status: "idle",
    view: "input",
    text: "",
    files: [],
    answer: "",
    micAvailable: true,
    onText: (text) => edits.push(text),
    onAction: (action) => actions.push(action),
    ...overrides,
  };
  const ui = render(<QuickPanel {...props} />);
  return {
    ...ui,
    actions,
    edits,
    click: (name: string) => fireEvent.click(ui.getByRole("button", { name })),
    update: (next: Partial<QuickProps>) => ui.rerender(<QuickPanel {...props} {...next} />),
  };
}

test("сфера декоративная, меняет оформление и различает статусы без анимации", () => {
  const ui = render(<Sphere prefs={DEFAULT_ORB} status="idle" />);
  for (const style of ["aurora", "pearl", "eclipse", "original"] as const) {
    for (const status of ["idle", "working", "waiting", "done", "error", "paused"] as const) {
      const prefs = { ...DEFAULT_ORB, style, size: 112, motion: false, glow: 0 };
      ui.rerender(<Sphere prefs={prefs} status={status} />);
      const sphere = ui.container.querySelector<HTMLElement>(".orb-sphere");
      expect(sphere?.dataset).toMatchObject({ style, status, animate: "false" });
      expect(sphere?.style.width).toBe("112px");
      expect(sphere?.style.getPropertyValue("--halo")).toBe("0");
      expect(sphere?.getAttribute("aria-hidden")).toBe("true");
      expect(sphere?.querySelector(".orb-core")).toBeTruthy();
      expect(sphere?.querySelector(".orb-light, .orb-ring, svg")).toBeNull();
    }
  }
  ui.rerender(<Sphere prefs={{ ...DEFAULT_ORB, motion: true, intensity: 0 }} status="working" />);
  expect(ui.container.firstElementChild?.getAttribute("data-animate")).toBe("false");
});

test("ввод получает фокус и передаёт изменения, Enter учитывает IME и Shift", () => {
  const ui = panel();
  const field = ui.getByRole("textbox");
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.change(field, { target: { value: "Вопрос" } });
  fireEvent.keyUp(field, { key: "Unidentified" });
  expect(ui.edits).toEqual(["Вопрос"]);
  ui.update({ text: "Вопрос" });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(ui.actions).toEqual([]);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(ui.actions).toEqual(["send"]);
});

test("пример не забирает фокус, действия передаются симулятору", () => {
  const ui = panel({ preview: true, text: "Текст" });
  expect(document.activeElement).not.toBe(ui.getByRole("textbox"));
  ui.click("Быстрые действия");
  ui.click("Из буфера");
  ui.click("Перевести");
  expect(ui.edits).toEqual(["Переведи на английский:\nТекст"]);
  expect(document.activeElement).not.toBe(ui.getByRole("textbox"));
  ui.click("Начать диктовку");
  ui.click("Прикрепить файл");
  expect(ui.actions).toEqual(["paste", "mic", "attach"]);
});

test("отключение микрофона сохраняет поле и черновик", () => {
  const ui = panel({ text: "Черновик", listening: true });
  const field = ui.getByRole("textbox");
  ui.click("Остановить диктовку");
  ui.click("Отправить");
  expect(ui.actions).toEqual(["mic"]);
  for (const next of [{ micAvailable: false }, { prefs: { ...DEFAULT_ORB, mic: false } }]) {
    ui.update(next);
    expect(ui.queryByRole("button", { name: /диктовку/ })).toBeNull();
    expect(ui.getByRole("textbox")).toBe(field);
    expect((field as HTMLTextAreaElement).value).toBe("Черновик");
  }
});

test("панель растёт независимо от текущего окна и раскрывается с файлом и ответом", () => {
  const ui = panel({
    prefs: { ...DEFAULT_ORB, width: 620, height: 640, rows: 5 },
    files: [new File(["demo"], "Заметки.md")],
  });
  const root = ui.getByRole("region");
  expect(root.style.width).toBe("620px");
  expect(root.style.maxHeight).toBe("640px");
  expect(ui.getByRole("textbox").getAttribute("rows")).toBe("5");
  ui.click("Отправить");
  const toggle = ui.getByRole("button", { name: /^Вложения.*Заметки\.md/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(ui.queryByRole("list", { name: "Вложения" })).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const list = ui.getByRole("list", { name: "Вложения" });
  expect(list.querySelector(".material__file-icon")?.textContent).toBe("MD");
  expect(list.querySelector(".material__meta")?.textContent).toBe("4 Б");
  expect(ui.getByTitle("Убрать Заметки.md")).toBeTruthy();
  ui.click("Убрать файл Заметки.md");
  ui.update({ files: [], answer: "<b>Ответ</b>", status: "done" });
  expect(ui.getByText("<b>Ответ</b>")).toBeTruthy();
  ui.click("Копировать");
  ui.click("Новый запрос");
  ui.click("Меню Луны");
  ui.click("Свернуть панель");
  expect(ui.actions).toEqual(["send", "remove", "copy", "new", "menu", "close"]);
});

test("во время работы и ожидания можно остановить запрос, пауза запрещает отправку", () => {
  const ui = panel({ status: "working", text: "Черновик" });
  ui.click("Остановить запрос");
  ui.update({ status: "waiting" });
  ui.click("Открыть окно ↗");
  fireEvent.keyDown(ui.getByRole("textbox"), { key: "Enter" });
  ui.update({ status: "paused" });
  ui.click("Отправить");
  fireEvent.keyDown(ui.getByRole("textbox"), { key: "Enter" });
  ui.click("Возобновить быстрые запросы");
  expect(ui.actions).toEqual(["stop", "window", "pause"]);
});

test("меню открывается отдельно, без режима наблюдения", () => {
  const ui = panel({ view: "menu" });
  expect(ui.queryByRole("textbox")).toBeNull();
  expect(ui.queryByText(/наблюд/i)).toBeNull();
  for (const name of [
    "Память и задачи",
    "Написать текстом",
    "Настройки",
    "Приостановить быстрые запросы",
    "Открыть окно ↗",
    "Выйти из Луны",
  ])
    ui.click(name);
  ui.update({ status: "paused" });
  ui.click("Возобновить быстрые запросы");
  expect(ui.actions).toEqual(["history", "input", "settings", "pause", "window", "quit", "pause"]);
});

test("пустой ввод сохраняет шапку как в превью", () => {
  const ui = panel();
  expect(ui.getByText("В покое")).toBeTruthy();
  ui.click("Меню Луны");
  ui.click("Свернуть панель");
  expect(ui.actions).toEqual(["menu", "close"]);
});

test("поток и длинный ответ показывают безопасный Markdown, действия вне прокрутки", () => {
  const ui = panel({ status: "working", answer: "Сейчас **−5 °C**" });
  expect(ui.getByText("−5 °C").tagName).toBe("STRONG");
  const tail = "слово".repeat(1500);
  ui.update({
    status: "done",
    answer: `- **Ветер**\n- Влажность\n\n![Фото](https://example.org/a.png)\n\n<script>alert(1)</script>\n\n${tail}`,
  });
  const answer = ui.container.querySelector(".oq-answer");
  expect(answer?.querySelectorAll("li").length).toBe(2);
  expect(answer?.querySelector("img, script")).toBeNull();
  expect(answer?.textContent).toContain(tail);
  expect(answer?.contains(ui.getByRole("textbox"))).toBe(false);
  expect(ui.getByRole("button", { name: "Копировать" }).closest(".oq-head")).toBeTruthy();
});

test("ссылка показывает адрес без перехода, опасная схема не становится ссылкой", () => {
  const ui = panel({
    status: "done",
    answer: "[Справка](https://example.org/help) и [локальный](file:///private)",
  });
  expect(ui.getAllByRole("link")).toHaveLength(1);
  fireEvent.click(ui.getByRole("link", { name: "Справка" }));
  expect(ui.getByDisplayValue("https://example.org/help")).toBeTruthy();
  ui.click("Скрыть адрес");
  expect(ui.queryByLabelText("Адрес ссылки")).toBeNull();
});
