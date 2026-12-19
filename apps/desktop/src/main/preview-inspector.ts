import type { WebContents } from "electron";
import { validScroll } from "../shared/preview.ts";

const WORLD = "luna-preview-inspector";
const labels = new Map([
  ["a", "Ссылка"],
  ["button", "Кнопка"],
  ["input", "Поле ввода"],
  ["select", "Список"],
  ["textarea", "Текстовое поле"],
  ["img", "Изображение"],
  ["canvas", "Холст"],
  ["svg", "Графика"],
  ["table", "Таблица"],
  ["tr", "Строка"],
  ["td", "Ячейка"],
  ["th", "Заголовок столбца"],
  ["h1", "Заголовок"],
  ["h2", "Заголовок"],
  ["h3", "Заголовок"],
  ["p", "Абзац"],
  ["li", "Пункт списка"],
  ["label", "Подпись"],
  ["video", "Видео"],
]);

export function selection(value: unknown) {
  if (!value || typeof value !== "object" || !("path" in value) || !("tag" in value)) return null;
  const { path, tag } = value;
  if (
    !Array.isArray(path) ||
    path.length > 64 ||
    typeof tag !== "string" ||
    !path.every((i) => Number.isSafeInteger(i) && i >= 1 && i <= 1_000_000)
  )
    return null;
  // Даже имя пользовательского тега может быть секретом. Только индексы и закрытый словарь.
  const parts = path.map((i) => `:nth-child(${i})`);
  if (labels.has(tag) && parts.length) parts[parts.length - 1] = tag + parts.at(-1);
  return { selector: [":root", ...parts].join(" > "), label: labels.get(tag) ?? "Элемент" };
}

/** Читаем токены поставки в main. Недоверенный документ не определяет цвета выделения. */
export function indicatorColors(tokens: string) {
  const colors = [...tokens.matchAll(/--focus:\s*(#[\da-f]{6});/gi)].map((match) => match[1]);
  if (!colors[0] || !colors[1]) throw new Error("Отсутствуют цвета фокуса Luna");
  return { dark: colors[0], light: colors[1] };
}

export type Indicator = ReturnType<typeof indicatorColors>;

// Один ожидающий Promise вместо polling. Гость не получает ни IPC, ни ссылки на это окружение.
// Ограничиваем размер очереди последним положением и одним доверенным нажатием.
const INSTALL = `({dark,light,allowQuote}) => {
  if (window !== window.top) return;
  let enabled = false, pending, chosen, moved, marker, last, link, quote, hadQuote = false;
  const publish = () => {
    if (!pending || (!chosen && !link && moved === undefined && quote === undefined)) return;
    const answer = pending;
    pending = undefined;
    answer({chosen, moved, link, quote});
    chosen = moved = link = quote = undefined;
  };
  const clear = () => { marker?.remove(); marker = last = undefined; };
  const highlight = target => {
    if (!enabled || !(target instanceof Element)) return;
    const box = Element.prototype.getBoundingClientRect.call(target);
    const {left,top,width,height} = box;
    if (marker?.isConnected && last && left === last.left && top === last.top &&
        width === last.width && height === last.height) return;
    last = box;
    if (!marker?.isConnected) {
      marker = document.createElement("div");
      marker.setAttribute("aria-hidden", "true");
      document.documentElement.append(marker);
    }
    marker.style.cssText = "all:initial!important;position:fixed!important;pointer-events:none!important;" +
      "z-index:2147483647!important;box-sizing:border-box!important;border:2px solid " + light +
      "!important;box-shadow:inset 0 0 0 2px " + dark + "!important;" +
      "left:" + box.left + "px!important;top:" + box.top + "px!important;" +
      "width:" + box.width + "px!important;height:" + box.height + "px!important";
  };
  const previous = Object.getOwnPropertyDescriptor(Element.prototype, "previousElementSibling").get;
  const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get;
  const tagOf = Object.getOwnPropertyDescriptor(Element.prototype, "localName").get;
  const choose = e => {
    if (!enabled || !e.isTrusted || !(e.target instanceof Element)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    clear();
    let node = e.target;
    const path = [];
    while (node !== document.documentElement && path.length < 64) {
      let index = 1;
      for (let prev = previous.call(node); prev; prev = previous.call(prev)) index++;
      path.unshift(index);
      node = parentOf.call(node);
      if (!node) return;
    }
    if (node !== document.documentElement) return;
    enabled = false;
    chosen = {path, tag: tagOf.call(e.target).slice(0, 16)};
    publish();
  };
  for (const type of ["pointermove","focusin"]) addEventListener(type, e => {
    if (e.isTrusted) highlight(e.target);
  }, true);
  for (const type of ["pointerdown","mousedown","pointerup","mouseup"]) addEventListener(type, e => {
    if (enabled && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  addEventListener("pointerout", e => { if (!e.relatedTarget) clear(); }, true);
  addEventListener("blur", clear, true);
  addEventListener("click", choose, true);
  // Перехватываем только настоящее нажатие на ссылку. В main ещё раз проверяем
  // адрес и origin. Скрипты гостя не могут инициировать загрузку через этот канал.
  addEventListener("click", e => {
    if (enabled || !e.isTrusted || e.button !== 0 || e.defaultPrevented) return;
    const anchor = e.composedPath().find(node => node instanceof HTMLAnchorElement);
    if (!anchor || anchor.hasAttribute("download")) return;
    const href = Element.prototype.getAttribute.call(anchor, "href");
    if (!href || href.startsWith("#") || href.length > 4096) return;
    e.preventDefault();
    link = href;
    publish();
  }, true);
  addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") choose(e);
  }, true);
  // Только автономный HTML. Не читаем поля ввода и ничего не отправляем модели.
  // Выделение получает панель Luna после реального жеста мышью или клавиатурой.
  if (allowQuote) {
    const read = e => {
      if (!e.isTrusted || enabled) return;
      const sel = getSelection();
      const editable = el => el instanceof Element &&
        Element.prototype.closest.call(el, "input,textarea,select,[contenteditable]");
      const value = !sel?.rangeCount || sel.isCollapsed || editable(e.target) ||
        editable(document.activeElement) || editable(sel.anchorNode?.parentElement) ||
        editable(sel.focusNode?.parentElement) ? "" : sel.toString().slice(0,4000).trim();
      if (!value && !hadQuote) return;
      hadQuote = Boolean(value);
      quote = value;
      publish();
    };
    addEventListener("mouseup", read, true);
    addEventListener("keyup", read, true);
  }
  let timer;
  addEventListener("scroll", () => {
    clear();
    if (!timer) timer = setTimeout(() => {
      timer = undefined;
      moved = Math.max(0, Math.round(scrollY));
      publish();
    }, 100);
  }, true);
  globalThis.previewInspector = {
    restore(top) { if (top > 0) scrollTo({top, behavior: "instant"}); },
    enable(active) { enabled = active; clear(); },
    next() { return new Promise(resolve => { pending = resolve; publish(); }); }
  };
}`;

export function inspector(guest: WebContents) {
  const cdp = guest.debugger;
  let contextId: number;
  async function run(expression: string): Promise<unknown> {
    if (!Number.isSafeInteger(contextId)) throw new Error("Нет изолированного контекста");
    const { result, exceptionDetails } = await cdp.sendCommand("Runtime.evaluate", {
      contextId,
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error("Просмотр прерван");
    return result.value;
  }
  return {
    // Слушатели capture должны опередить даже первый inline-скрипт в head.
    install(colors: Indicator, allowQuote = false) {
      return cdp.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
        worldName: WORLD,
        source: `(${INSTALL})(${JSON.stringify({ ...colors, allowQuote })})`,
      });
    },
    async connect(top: number) {
      if (!validScroll(top)) throw new Error("Недопустимая позиция");
      const { frameTree } = await cdp.sendCommand("Page.getFrameTree");
      // Chromium возвращает уже созданный именованный мир главного кадра.
      const world = await cdp.sendCommand("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: WORLD,
      });
      contextId = world.executionContextId;
      await run(`previewInspector.restore(${top})`);
    },
    enable(active: boolean) {
      return run(active ? "previewInspector.enable(true)" : "previewInspector.enable(false)");
    },
    async next() {
      const value = await run("previewInspector.next()");
      if (!value || typeof value !== "object") throw new Error("Просмотр прерван");
      return {
        scrollY: "moved" in value && validScroll(value.moved) ? value.moved : undefined,
        quote:
          "quote" in value && typeof value.quote === "string" && value.quote.length <= 4000
            ? value.quote
            : undefined,
        link:
          "link" in value && typeof value.link === "string" && value.link.length <= 4096
            ? value.link
            : undefined,
        selected: "chosen" in value ? selection(value.chosen) : null,
      };
    },
  };
}
