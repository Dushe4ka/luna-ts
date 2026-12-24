const $ = (s) => document.querySelector(s),
  I = icon;
const html = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const b = (act, label, cls = "", hint = "", attr = "") =>
  `<button type="button" data-do="${act}" class="${cls}" ${hint ? `title="${hint}" aria-label="${hint}"` : ""} ${attr}>${label}</button>`;
const tool = (act, id, title, cls = "") => b(act, I(id), "tool " + cls, title);
const avatar = (i, n = 28) =>
  `<img width="${n}" height="${n}" alt="" src="../../../apps/desktop/src/renderer/src/components/profile-avatars/${i}.svg">`;
const modes = ["В тексте", "Библиотека", "Сверка"];
const routes = ["chat", "library", "review"];
const tabs = ["sheet", "pdf", "log", "note"];
const chats = ["Продажи в марте", "Промокод «Зима»", "Ошибки оплаты"];
const asks = [
  "Почему в марте упали продажи? Покажи цифры и проверь возможные причины.",
  "Когда закончилась зимняя акция?",
  "Сколько времени не работала оплата?",
];
const months = ["Окт", "Ноя", "Дек", "Янв", "Фев", "Мар"];
const state = () => ({
  mode: 0,
  pane: "doc",
  file: 1,
  month: 5,
  quoteMonth: 5,
  pg: 2,
  zoom: 1,
  expanded: false,
  selected: [0, 1, 2],
  folder: false,
  query: "",
  version: 0,
  calc: 0,
  checked: [],
  filter: false,
  chat: 0,
  extra: [[], [], []],
  draft: "",
  quote: null,
  sidebar: innerWidth >= 1060,
  profile: 1,
});
let s = state(),
  timer;
const narrow = () => innerWidth <= 820;
const old = () => s.version !== s.calc;
const fmt = (n) => n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const values = (v) => [7.4, 8.4, 7.9, 9.1, 10, v ? 8.8 : 8.2];
const names = ["Продажи.xlsx", "Акции.pdf", "checkout.log", "План.txt"];
const loc = (i, m = 5) => [`Сводка · D${m + 2}`, "Страница 2", "Строки 142–143", "Строка 3"][i];
const info = (i) =>
  ["Таблица · 6 месяцев", "PDF · 3 страницы", "Журнал · 12 марта", "Заметка · 1 апреля"][i];
const facts = (v) => [
  `Выручка снизилась на ${v ? 12 : 18}%`,
  "Зимняя акция закончилась 28 февраля",
  "Оплата была недоступна 42 минуты",
  "План на апрель — 9 млн ₽",
];
const quotes = (v) => [
  `Февраль — 10 млн ₽. Март — ${v ? "8,8" : "8,2"} млн ₽.`,
  "Скидка 15% по коду «Зима» действовала с 1 по 28 февраля. В марте продления не было.",
  "12 марта · 10:14 — ошибка оплаты, 10:56 — сервис восстановлен.",
  "План выручки на апрель — 9 млн ₽.",
];
const sourceIcon = (i) =>
  `<span class="file f${i}">${I(["table", "journal", "code", "edit"][i])}</span>`;
const idx = () => (s.folder ? [0, 1, 2, 3] : [0, 1, 2]);
function toast(msg) {
  clearTimeout(timer);
  $("#toast").textContent = msg;
  timer = setTimeout(() => ($("#toast").textContent = ""), 3100);
}
function showMode(m) {
  s.mode = m;
  s.origin = m === 2 ? "review" : "library";
  s.expanded = false;
  s.pane = ["doc", "library", "review"][m];
  s.file = 1;
  s.pg = 2;
  s.query = "";
  s.zoom = 1;
  if (narrow() && !m) s.pane = "";
  history.replaceState(null, "", "#" + routes[m]);
  draw();
}
function shell() {
  $("#demo").innerHTML =
    `<div class="brand"><img src="../../../apps/desktop/build/icon.svg" alt="" width="28"> Luna <span>D8 · Прототип</span></div>
 <nav>${modes.map((m, i) => b("mode:" + i, I(["chat", "book", "tasks"][i]) + m, "", `Вариант ${i + 1} · ${m}`, `aria-pressed="${s.mode === i}"`)).join("")}</nav>
 <div class="line">${b("replace", I(s.version ? "check" : "history") + `<span>${s.version ? "Таблица заменена" : "Заменить таблицу"}</span>`, "swap", "Заменить Продажи.xlsx в демопримере")}${tool("reset", "reset", "Сбросить пример")}${tool("help", "help", "Что попробовать")}</div>`;
  $("#nav").innerHTML =
    `<div class="rail">${tool("help", "personal", "О прототипе")}${b("chats", "СВ", "project", "Север")}${tool("folder", "plus", "Подключить папку")}<div class="grow"></div>${tool("theme", document.documentElement.dataset.theme === "dark" ? "sun" : "moon", "Сменить тему")}${tool("settings", "settings", "Настройки примера")}</div>
 <div class="side"><header><strong>Север</strong>${tool("sidebar", "sidebar", "Скрыть панель")}</header>
 ${b("new", I("plus") + "Новая задача", "primary")}
 ${b("library", I("book") + "База знаний", "flat")}${b("search", I("search") + "Найти в файлах", "flat")}
 <h4>Сегодня</h4>${chats.map((c, i) => b("chat:" + i, `<i></i><span>${c}</span>`, "thread " + (s.chat === i ? "active" : ""))).join("")}
 <div class="grow"></div>${b("folder", I("folder") + "<span>Папки проекта</span>" + I("next"), "flat small")}</div>`;
  $("#title").innerHTML =
    `${tool("sidebar", "sidebar", "Список задач", "toggle")}<strong>${chats[s.chat] || "Новая задача"}</strong><div class="grow"></div>
 ${tool("theme", document.documentElement.dataset.theme === "dark" ? "sun" : "moon", "Сменить тему", "toggle")}${b("library", I("book") + `<span>Источники</span> ${s.selected.length}`, "textlink")}${tool("panel", "split", s.pane ? "Скрыть панель" : "Открыть панель")}`;
  $("#app").className = [
    s.sidebar ? "navOn" : "",
    s.pane ? "paneOn" : "",
    s.expanded ? "focus" : "",
  ].join(" ");
}
function cite(i, v = s.calc, m = 5) {
  const stale = i === 0 && v !== s.version;
  const label = [`D${m + 2}`, "с. 2", "142–143", "стр. 3"][i];
  return b(
    `cite:${i}:${m}`,
    `${sourceIcon(i)}${label}${stale ? I("alert") : ""}`,
    "cite " + (stale ? "warning" : s.file === i && s.pane === "doc" ? "picked" : ""),
    "",
    `aria-label="Открыть ${names[i]}, ${loc(i, m)}${stale ? ", источник изменён" : ""}" data-preview="${i}" data-v="${v}"`,
  );
}
function chart(v) {
  const a = values(v),
    pts = a.map((y, i) => `${i * 100},${(10.3 - y) * 25}`);
  return `<figure><figcaption>Выручка, млн ₽ ${cite(0, v)}</figcaption><div class="plot">
 <svg aria-hidden="true" preserveAspectRatio="none" viewBox="0 0 500 85"><defs><linearGradient id="fade" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".26"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
 <path d="M0 8H500M0 40H500M0 74H500" stroke="currentColor" opacity=".17" stroke-dasharray="4 5" fill="none"/>
 <path d="M${pts.join(" L")} V85H0Z" fill="url(#fade)"/><path d="M${pts.join(" L")}" fill="none" stroke="currentColor" stroke-width="2.4" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>
 ${a.map((y, i) => b("cite:0:" + i, `<span style="bottom:${100 - (((10.3 - y) * 25) / 85) * 100}%">${fmt(y)}</span><small>${months[i]}</small>`, "point", `Открыть ${loc(0, i)}`, `style="left:${i * 20}%"`)).join("")}</div></figure>`;
}
function response(i, v = s.calc) {
  return [
    `В марте выручка упала с 10 до <b>${v ? "8,8" : "8,2"} млн ₽</b>. Снижение составило ${v ? 12 : 18}%. ${cite(0, v)}`,
    `В феврале покупатели получали <b>скидку 15%</b> по промокоду «Зима». Акция закончилась 28 февраля. ${cite(1)}`,
    `12 марта оплата на сайте не работала <b>42 минуты</b>, с 10:14 до 10:56. ${cite(2)}`,
    `В апреле планируют получить <b>9 млн ₽</b> выручки. ${cite(3)}`,
  ][i];
}
function agent(content, p = 1) {
  return `<article><div class="author">${avatar(p, 26)} ${p ? "Аналитик" : "Luna"}</div><div class="answer">${content}</div></article>`;
}
const question = (t) => `<div class="user">${html(t)}</div>`;
function conversation(bottom = false) {
  const list = $("#stream"),
    scroll = list.scrollTop;
  let main = `<h2>${facts(s.calc)[0]}</h2>Вместо февральских 10 млн ₽ в марте получили <b>${s.calc ? "8,8" : "8,2"} млн ₽</b>. ${s.calc ? "В первой выгрузке было 8,2 млн ₽." : ""}
 ${chart(s.calc)}<h3>Что могло повлиять</h3><p>${response(1)}</p><p>${response(2)}</p><p>Чтобы оценить вклад каждого события, нужны продажи по дням и число отклонённых платежей.</p>`;
  if (s.mode === 2 && s.chat === 0) {
    main = `<h2>${facts(s.calc)[0]}</h2><p>За март получили ${s.calc ? "8,8" : "8,2"} млн ₽. Две возможные причины снижения — окончание скидок и сбой оплаты.</p>
  <div class="proofs">${[0, 1, 2]
    .map((i) => {
      const stale = !i && old(),
        ok = s.checked.includes(i);
      return b(
        stale ? "compare" : "inspect:" + i,
        sourceIcon(i) +
          `<span>${facts(s.calc)[i]}<small>${names[i]} · ${loc(i)}</small></span>` +
          I(stale ? "alert" : ok ? "check" : "next"),
        "row " + (stale ? "warning" : ok ? "success" : ""),
      );
    })
    .join("")}</div>
  <p>Эти события подтверждаются документами. Их вклад в снижение выручки пока неизвестен.</p>`;
  }
  if (s.chat === 1 || s.chat === 2) main = response(s.chat);
  const warning =
    old() && s.chat === 0
      ? `<div class="notice">${I("alert")}<span>Таблица изменилась. В ответе остались прежние цифры.</span>${b("compare", "Сравнить", "textlink")}</div>`
      : "";
  list.innerHTML = `<div class="feed">${asks[s.chat] ? question(asks[s.chat]) + agent(main + warning) + `<div class="after">${b("library", I("book") + (s.chat ? "Источники" : "3 источника"), "")}${s.chat ? "" : b("review", I("tasks") + "Проверить выводы")}</div>` : ""}
 ${s.extra[s.chat].map((t) => question(t.q) + agent(t.body, t.p)).join("")}
 ${s.chat === 3 && !s.extra[3].length ? `<div class="empty">${avatar(s.profile, 54)}<h2>Что проверить в материалах?</h2>${asks.map((q, i) => b("ask:" + i, q, "option")).join("")}</div>` : ""}</div>`;
  list.scrollTop = bottom ? list.scrollHeight : scroll;
}
function compose() {
  $("#composer").innerHTML = `<div class="composeInner">
 ${s.mode === 1 && s.quote === null ? `<div class="chips">${s.selected.map((i) => b("remove:" + i, sourceIcon(i) + names[i] + I("close"), "", "Исключить " + names[i])).join("") || b("library", "Выберите файлы для ответа", "textlink")}</div>` : ""}
 <div class="line">${b("profile", avatar(s.profile, 21) + (s.profile ? "Аналитик" : "Luna") + I("down"), "profile")}${b("library", I("folder") + `Выбрано файлов · ${s.selected.length}`, "scope")}</div>
 ${s.quote !== null ? `<div class="line pinned">${I("pin")}${names[s.quote]} · ${loc(s.quote, s.quoteMonth)}${tool("unquote", "close", "Убрать цитату")}</div>` : ""}
 <div class="input">${tool("folder", "plus", "Добавить материалы")}<textarea id="prompt" rows="1" aria-label="Задать вопрос" placeholder="Спросите по материалам…">${html(s.draft)}</textarea>${tool("send", "send", "Отправить", "send")}</div></div>`;
}

function library() {
  return `<div class="paneBody"><div class="line"><h2>База знаний</h2><span class="grow"></span>${tool("folder", "plus", "Подключить папку")}</div>
 <label class="search">${I("search")}<input type="search" placeholder="Название или текст внутри…" id="search" aria-label="Поиск в материалах" value="${html(s.query)}"></label>
 <div id="results">${results()}</div></div>
 <div class="bottom">${I("lock")}<span>Только выбранные файлы</span>${b("use", "В чат " + I("arrow"), "primary")}</div>`;
}
const logLines = [
  "10:09  OK    checkout ready",
  "10:11  OK    payment accepted",
  "10:13  OK    payment accepted",
  "10:14  ERROR payment unavailable",
  "10:56  OK    payment restored",
  "10:57  OK    payment accepted",
  "10:59  OK    payment accepted",
];
const pages = [
  [
    "Зимняя коллекция",
    "Сезонная кампания",
    "Кампания охватывает интернет-магазин и розничные точки сети «Север».",
    "Цель кампании",
    "Увеличить число повторных покупок в феврале.",
  ],
  [
    "Итоги акции",
    "Сроки и условия",
    quotes()[1],
    "Каналы продаж",
    "Промокод принимали на сайте и в магазинах сети. Скидки по разным акциям не суммировались.",
  ],
  [
    "Следующий период",
    "Апрель",
    "Новые промокоды согласуем после сверки данных за март.",
    "Отчётность",
    "Для оценки эффекта сравним продажи по дням, долю заказов со скидкой и средний чек.",
  ],
];
const monthLong = ["Октябрь", "Ноябрь", "Декабрь", "Январь", "Февраль", "Март"];
function rows(v) {
  return values(v).map((y, i) => [monthLong[i], fmt(y - 3), 3, fmt(y)]);
}
function searchLines(i) {
  return [
    rows(s.version).map((r) => r[0] + " · " + r[3] + " млн ₽"),
    pages.map((p) => p.join(" ")),
    logLines,
    ["План продаж", "Апрель", quotes()[3]],
  ][i];
}
function results() {
  const q = s.query.trim().toLowerCase();
  const found = idx().map((i) => {
    const snippet = searchLines(i)
      .map((l, j) => {
        const at = l.toLowerCase().indexOf(q);
        if (!q || at < 0) return "";
        return b(
          `match:${i}:${j}`,
          `<span>${at > 28 ? "…" : ""}${html(l.slice(Math.max(0, at - 28), at))}<mark>${html(l.slice(at, at + q.length))}</mark>${html(l.slice(at + q.length, at + q.length + 52))}${l.length > at + q.length + 52 ? "…" : ""}</span>`,
          "match",
        );
      })
      .join("");
    if (
      q &&
      !names[i].toLowerCase().includes(q) &&
      !snippet &&
      !quotes(s.version)[i].toLowerCase().includes(q)
    )
      return "";
    return `<div class="source"><div class="line"><input aria-label="Использовать ${names[i]}" type="checkbox" value="${i}" ${s.selected.includes(i) ? "checked" : ""}>
  ${b("cite:" + i, sourceIcon(i) + `<span>${names[i]}<small>${old() && i === 0 ? "Новая версия · проверить ответ" : info(i)}</small></span>` + I("next"), "row")}</div>${snippet}</div>`;
  });
  return `<div class="group">${I("folder")} Продажи / I квартал ${b("all", idx().every((i) => s.selected.includes(i)) ? "Снять выбор" : "Выбрать всё", "textlink")}</div>
 ${found.slice(0, 3).join("")}${found[3] ? `<div class="group">${I("folder")} Планы / Апрель</div>${found[3]}` : ""}
 ${found.some(Boolean) ? "" : `<p>Совпадений нет. Попробуйте «скидка» или «payment».</p>`}
 ${q ? "" : `<p class="muted">Отметьте файлы для следующего вопроса. Предыдущие ответы сохранят свои ссылки.</p>${s.folder ? "" : b("folder", I("plus") + "Подключить папку", "secondary")}`}`;
}
function review() {
  const count = s.checked.length;
  return `<div class="paneBody"><h2>Проверка выводов</h2>
 <div class="line muted">Проверено ${count} из 3 <span class="grow"></span>${b("filter", s.filter ? "Показать все" : "Только непроверенные", "textlink")}</div>
 <progress value="${count}" max="3"></progress>
 ${[0, 1, 2]
   .map((i) => {
     const ok = s.checked.includes(i);
     if (ok && s.filter) return "";
     return `<section class="claim" id="claim${i}"><div class="line">${sourceIcon(i)}${b("cite:" + i, names[i] + " · " + loc(i), "textlink")}</div>
  <h3>${facts(s.calc)[i]}</h3><blockquote>${quotes(s.calc)[i]}</blockquote>
  ${!i && old() ? `<div class="warning">Источник изменился</div><p>Теперь в D7 указано 8,8 млн ₽. В расчёте осталось 8,2 млн ₽.</p>${b("compare", "Сравнить версии " + I("arrow"), "primary")}` : `<div class="line">${b("check:" + i, I("check") + (ok ? "Проверено" : "Подтвердить"), ok ? "success" : "secondary", "", 'aria-pressed="' + ok + '"')}${b("cite:" + i, "Оригинал " + I("arrow"), "textlink")}</div>`}</section>`;
   })
   .join("")}${count === 3 && s.filter ? "<p>Все три вывода проверены.</p>" : ""}</div>
 <div class="bottom">${count === 3 ? b("copy", "Скопировать со ссылками " + I("copy"), "primary") : b("next", "К следующему источнику " + I("arrow"), "primary")}</div>`;
}
function pdf() {
  const p = pages[s.pg - 1];
  return `<div class="docControls">${tool("prev", "back", "Предыдущая страница")} ${s.pg} / 3 ${tool("forward", "next", "Следующая страница")}<span class="grow"></span>
 ${s.pg !== 2 ? b("target", "К цитате", "textlink") : ""}${b("zoom", Math.round(s.zoom * 100) + "% " + I("search"), "", "Увеличить страницу")}</div>
 <div class="paper" style="width:${s.zoom * 100}%"><div class="sky"><span>СЕВЕР</span><span>I квартал</span></div>
 <div class="print"><h1>${p[0]}</h1><h3>${p[1]}</h3><p>${s.pg === 2 ? `<mark>${p[2]}</mark>` : p[2]}</p><h3>${p[3]}</h3><p>${p[4]}</p><div class="folio">Маркетинг · 2026 <span>${s.pg}</span></div></div></div>`;
}
function sheet() {
  return `<div class="docControls">Сводка · млн ₽<span class="grow"></span>${s.version ? "Версия 2" : "Версия 1"}</div>
 <div class="sheet"><table><thead><tr><th></th><th>A</th><th>B</th><th>C</th><th>D</th></tr></thead>
 <tbody>${[["Месяц", "Сайт", "Сеть", "Итого"], ...rows(s.version)].map((r, j) => `<tr><th>${j + 1}</th>${r.map((val, k) => `<td class="${j === s.month + 1 && k === 3 ? "hit" : ""}">${k === 3 && j ? b("cell:" + (j - 1), val) : val}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
 <div class="formula"><b>D${s.month + 2}</b> = B${s.month + 2} + C${s.month + 2} <strong>${fmt(values(s.version)[s.month])} млн ₽</strong></div>
 ${s.version ? b("compare", I("history") + "Сравнить версии", "textlink") : b("replace", I("history") + "Заменить таблицу", "textlink")}`;
}
function verifyHere(i) {
  if (
    s.origin !== "review" ||
    i === 3 ||
    (!i && old()) ||
    (i === 1 && s.pg !== 2) ||
    (!i && s.month !== 5)
  )
    return "";
  const ok = s.checked.includes(i);
  return `<div class="verifyHere">${b("back", I("back") + "К выводам", "textlink")}${b("verified:" + i, I("check") + (ok ? "Проверено" : "Подтвердить вывод"), ok ? "success" : "primary")}</div>`;
}
function documentBody() {
  const i = s.file;
  return `<div class="files">${idx()
    .map((x) =>
      b(
        "cite:" + x,
        sourceIcon(x) + names[x],
        x === i ? "active" : "",
        names[x],
        `aria-pressed="${i === x}"`,
      ),
    )
    .join("")}</div>
 <div class="paperArea">${!i && old() ? `<div class="notice">${I("alert")}Ссылка в ответе устарела${b("compare", "Сравнить", "textlink")}</div>` : ""}
 ${
   i === 1
     ? pdf()
     : i === 0
       ? sheet()
       : `<h2>${names[i]}</h2><p class="muted">${info(i)}</p><div class="logs">${searchLines(i)
           .map(
             (l, j) =>
               `<div class="${i === 2 ? (j === 3 || j === 4 ? "marked" : "") : j === 2 ? "marked" : ""}"><small>${i === 2 ? 139 + j : j + 1}</small><code>${l}</code></div>`,
           )
           .join("")}</div><p>${quotes()[i]}</p>`
 }</div>
 ${verifyHere(i)}<div class="bottom">${b("target", I("pin") + loc(i, s.month), "textlink", "К месту в источнике")}${tool("copyQuote", "copy", "Скопировать фрагмент")}${b("quote", I("personal") + "В чат", "secondary", "Задать вопрос об этом фрагменте")}</div>`;
}
function compare() {
  return `<div class="paneBody"><h2>Что изменилось</h2><div class="line">${sourceIcon(0)}Продажи.xlsx · Март</div>
 <table class="diff"><thead><tr><th>Показатель</th><th>Было</th><th>Стало</th></tr></thead>
 <tbody><tr><td>Сайт · B7</td><td>5,2 млн</td><td>5,8 млн</td></tr><tr><td>Сеть · C7</td><td>3 млн</td><td>3 млн</td></tr><tr><td>Итого · D7</td><td>8,2 млн</td><td>8,8 млн</td></tr><tr><td>Динамика</td><td>−18%</td><td>−12%</td></tr></tbody></table>
 <h3>${old() ? "Вывод требует проверки" : "Расчёт обновлён"}</h3><p>В новой выгрузке учтены ещё 600 тыс. ₽ продаж на сайте. Февральская выручка осталась прежней.</p>
 <p class="muted">${old() ? "По запросу Luna обновит расчёт в первом ответе. Остальные сообщения сохранятся." : "В первом ответе и на графике уже используются новые данные."}</p>${b("cite:0", "Открыть таблицу " + I("arrow"), "textlink")}</div>
 <div class="bottom">${old() ? b("update", I("reset") + "Обновить расчёт", "primary") : b("review", "К проверке выводов", "secondary")}</div>`;
}
function pane() {
  const el = $("#pane");
  if (!s.pane) {
    el.innerHTML = "";
    return;
  }
  const from = s.pane === "doc" ? s.origin : s.pane === "compare" ? "review" : "";
  el.innerHTML = `<header>${from ? b("back", I("back") + (from === "review" ? "Сверка" : "Источники"), "textlink") : `<strong>${{ library: "Источники", review: "Сверка", compare: "Версии", doc: "Просмотр" }[s.pane]}</strong>`}<div class="grow"></div>
 ${tool("expand", s.expanded ? "collapse" : "expand", s.expanded ? "Вернуться к чату" : "Развернуть", "wide")}${tool("close", "close", "Закрыть панель")}</header>
 <div class="inside">${({ library, review, doc: documentBody, compare })[s.pane]()}</div>`;
}
function draw(bottom = false) {
  $("#tip").hidden = true;
  shell();
  conversation(bottom);
  compose();
  pane();
  if (s.draft) $("#prompt").style.height = $("#prompt").scrollHeight + "px";
}

function popup(title, body) {
  const d = $("#modal");
  d.innerHTML = `<header><h2 id="heading">${title}</h2>${tool("dismiss", "close", "Закрыть")}</header>${body}`;
  if (!d.open) d.showModal();
}
function openDoc(i, m = 5, pg = 2) {
  if (s.pane !== "doc")
    s.origin = s.pane === "review" || (s.pane === "compare" && s.mode === 2) ? "review" : "library";
  s.file = i;
  s.month = m;
  s.pg = pg;
  s.pane = "doc";
  s.zoom = 1;
  if (innerWidth < 1060) s.sidebar = false;
  draw();
}
function send(q) {
  if (!q.trim()) return $("#prompt").focus();
  const quote = s.quote;
  const ids = quote !== null ? [quote] : s.selected;
  const pick = /апрел|план/i.test(q)
    ? [3]
    : /почему|причин|итог|влиял|объясни/i.test(q)
      ? idx()
      : /промо|скид|зим|акци/i.test(q)
        ? [1]
        : /оплат|сбо|минут|ошиб|payment/i.test(q)
          ? [2]
          : /сколько|продаж|выруч|март|феврал|расч[её]т/i.test(q)
            ? [0]
            : [];
  const set = quote !== null ? ids : pick.length ? pick.filter((i) => ids.includes(i)) : ids;
  const manual =
    quote === 0
      ? `${monthLong[s.quoteMonth]} · ${fmt(values(s.version)[s.quoteMonth])} млн ₽ ${cite(0, s.version, s.quoteMonth)}`
      : "";
  const body =
    manual ||
    (!set.length
      ? "В выбранных материалах данных нет. " + b("library", "Изменить выбор", "textlink")
      : `${!pick.length && quote === null ? "<p>В демо доступна сводка по выбранным файлам.</p>" : ""}${set.map((i) => `<p>${response(i, s.version)}</p>`).join("")}`);
  s.extra[s.chat].push({
    q: quote === null ? q : `${names[quote]} · ${loc(quote, s.quoteMonth)}\n${q}`,
    body,
    p: s.profile,
  });
  s.quote = null;
  s.draft = "";
  s.expanded = false;
  if (narrow()) s.pane = "";
  draw(true);
}
async function copy(t) {
  try {
    await navigator.clipboard.writeText(t);
    toast("Скопировано");
  } catch {
    popup("Текст для копирования", `<textarea readonly rows="6">${html(t)}</textarea>`);
    $("#modal textarea").select();
  }
}
function checkSelect() {
  const saved = $("#search")?.selectionStart;
  shell();
  compose();
  if (s.pane === "library") $("#results").innerHTML = results();
  if (saved != null && document.activeElement === $("#search"))
    $("#search").setSelectionRange(saved, saved);
}
function go(act) {
  const [a, num, m] = act.split(":"),
    i = Number(num);
  $("#tip").hidden = true;
  if ($("#modal").open) $("#modal").close();
  switch (a) {
    case "dismiss":
      return;
    case "mode":
      return showMode(i);
    case "sidebar":
      s.sidebar = !s.sidebar;
      if (s.sidebar && innerWidth < 1060) s.pane = "";
      break;
    case "chats":
      s.sidebar = false;
      break;
    case "reset": {
      let mode = s.mode;
      s = state();
      showMode(mode);
      toast("Пример восстановлен");
      return;
    }
    case "theme":
      document.documentElement.dataset.theme =
        document.documentElement.dataset.theme === "light" ? "dark" : "light";
      shell();
      return;
    case "settings":
      return popup(
        "Настройки примера",
        b("theme", I("sun") + "Сменить тему", "option") +
          b("reset", I("reset") + "Сбросить пример", "option") +
          b("help", I("help") + "Что попробовать", "option"),
      );
    case "profile":
      return popup(
        "Кто ответит",
        ["Luna", "Аналитик"]
          .map((p, j) => b("select:" + j, avatar(j) + p + (s.profile === j ? I("check") : ""), "option"))
          .join(""),
      );
    case "select":
      s.profile = i;
      compose();
      return;
    case "help":
      return popup(
        "Три способа проверить ответ",
        modes
          .map((m, j) =>
            b(
              "mode:" + j,
              `<span><b>${m}</b><small>${["Наведите на ссылку или нажмите на точку графика. Откроется точное место в файле.", "Найдите «скидка» или «payment», выберите файлы и задайте вопрос по ним.", "Замените таблицу, сравните две версии и обновите расчёт. Отметьте проверенные выводы."][j]}</small></span>${I("next")}`,
              "option",
            ),
          )
          .join("") +
          '<p class="muted">Автономный прототип. Файлы, папки и ответы демонстрационные. Ничего не отправляется в сеть.</p>',
      );
    case "chat":
    case "new":
      s.chat = a === "new" ? 3 : i;
      if (a === "new") s.extra[3] = [];
      s.draft = "";
      s.quote = null;
      s.expanded = false;
      if (innerWidth < 1060) s.sidebar = false;
      if (narrow()) s.pane = "";
      draw(true);
      $("#prompt").focus();
      return;
    case "ask":
      return send(asks[i]);
    case "panel":
      return go(s.pane ? "close" : s.mode === 2 ? "review" : "library");
    case "back":
      return go(s.pane === "compare" ? "review" : s.origin || "library");
    case "close":
      s.pane = "";
      s.expanded = false;
      break;
    case "expand":
      s.expanded = !s.expanded;
      break;
    case "cite":
      return openDoc(i, m === undefined ? 5 : Number(m));
    case "match":
      return openDoc(i, i === 0 ? Number(m) : 5, i === 1 ? Number(m) + 1 : 2);
    case "prev":
    case "forward":
      s.pg = ((s.pg + (a === "prev" ? 1 : 3)) % 3) + 1;
      pane();
      return;
    case "zoom":
      s.zoom = s.zoom === 1 ? 1.25 : s.zoom === 1.25 ? 1.5 : 1;
      pane();
      return;
    case "cell":
      s.month = i;
      pane();
      return;
    case "target":
      s.pg = 2;
      s.zoom = 1;
      pane();
      return;
    case "unquote":
      s.quote = null;
      compose();
      return;
    case "quote":
      if (s.file === 1 && s.pg !== 2) {
        s.pg = 2;
        toast("К вопросу прикреплена цитата со страницы 2");
      }
      s.quote = s.file;
      s.quoteMonth = s.month;
      if (!s.draft) s.draft = "Объясни этот фрагмент";
      s.expanded = false;
      if (narrow()) s.pane = "";
      draw();
      $("#prompt").select();
      return;
    case "copyQuote":
      if (s.file === 1 && s.pg !== 2) {
        s.pg = 2;
        pane();
      }
      return copy(
        s.file === 0
          ? monthLong[s.month] + " · " + fmt(values(s.version)[s.month]) + " млн ₽"
          : quotes(s.version)[s.file],
      );
    case "copy":
      return copy(
        facts(s.calc)
          .map((f, j) => `${f} — ${names[j]}, ${loc(j)}`)
          .join("\n"),
      );
    case "send":
      return send(s.draft);
    case "library":
    case "review":
    case "compare":
      s.pane = a;
      if (a === "library") s.query = "";
      if (innerWidth < 1060) s.sidebar = false;
      break;
    case "search":
      go("library");
      $("#search").focus();
      return;
    case "remove":
      s.selected = s.selected.filter((n) => n !== i);
      checkSelect();
      return;
    case "all":
      s.selected = idx().every((n) => s.selected.includes(n)) ? [] : idx();
      checkSelect();
      return;
    case "folder":
      return popup(
        "Папки проекта",
        `<p class="muted">Выберите демопапку. Другие папки на компьютере останутся недоступны.</p>${b("library", I("folder") + "Продажи / I квартал " + I("check"), "option")}${b("add", I("folder") + `Планы / Апрель <small>${s.folder ? "Отключить" : "Подключить"}</small>`, "option")}`,
      );
    case "add":
      s.folder = !s.folder;
      s.selected = s.selected.filter((n) => n !== 3);
      if (s.folder) s.selected.push(3);
      if (s.quote === 3) s.quote = null;
      return go("library");
    case "use":
      if (!s.selected.length) return toast("Отметьте хотя бы один файл");
      s.quote = null;
      s.expanded = false;
      if (narrow()) s.pane = "";
      s.draft = s.draft || "Собери итоги по выбранным материалам";
      draw();
      $("#prompt").select();
      return;
    case "replace":
      if (s.version) return go("compare");
      return popup(
        "Заменить Продажи.xlsx?",
        `<p>В демопапке появится новая выгрузка. Проверим, что произойдёт со ссылкой на мартовскую выручку.</p><div class="line">${b("dismiss", "Отмена", "secondary")}${b("confirm", "Заменить таблицу", "primary")}</div>`,
      );
    case "confirm":
      s.version = 1;
      s.checked = s.checked.filter((n) => n !== 0);
      s.filter = false;
      s.chat = 0;
      s.pane = "review";
      s.expanded = false;
      s.sidebar = s.sidebar && innerWidth >= 1060;
      $("#stream").scrollTop = 0;
      break;
    case "update":
      s.calc = 1;
      s.pane = "review";
      s.expanded = false;
      s.chat = 0;
      $("#stream").scrollTop = 0;
      toast("Расчёт обновлён. Снижение составило 12%");
      break;
    case "inspect":
      s.filter = false;
      go("review");
      $("#claim" + i)?.scrollIntoView({ block: "nearest" });
      $("#claim" + i)?.classList.add("highlight");
      return;
    case "filter":
      s.filter = !s.filter;
      pane();
      return;
    case "next": {
      const n = [0, 1, 2].find((n) => !s.checked.includes(n));
      return n === 0 && old() ? go("compare") : openDoc(n);
    }
    case "verified":
      s.pane = "review";
      pane();
      go("check:" + i);
      return;
    case "check": {
      const y = $(".paneBody").scrollTop;
      s.checked = s.checked.includes(i) ? s.checked.filter((n) => n !== i) : [...s.checked, i];
      pane();
      conversation();
      $(".paneBody").scrollTop = y;
      if (s.checked.length === 3) toast("Все выводы проверены");
      return;
    }
  }
  draw();
}
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-do]");
  if (btn) go(btn.dataset.do);
  else if (e.target === $("#modal")) $("#modal").close();
  else if (s.sidebar && innerWidth < 1060 && !e.target.closest("#nav")) {
    s.sidebar = false;
    shell();
  }
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "search") {
    s.query = el.value;
    $("#results").innerHTML = results();
  }
  if (el.id === "prompt") {
    s.draft = el.value;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }
  if (el.type === "checkbox") {
    const i = +el.value;
    s.selected = el.checked ? [...s.selected, i].sort() : s.selected.filter((n) => n !== i);
    checkSelect();
    $(`input[value="${i}"]`)?.focus();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#modal").open) {
    if (!$("#tip").hidden) $("#tip").hidden = true;
    else if (innerWidth < 1060 && s.sidebar) go("sidebar");
    else if (s.expanded) go("expand");
    else go("close");
  }
  if (e.target.id === "prompt" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    go("send");
  }
});
function tooltip(e) {
  const el = e.target.closest("[data-preview]"),
    tip = $("#tip");
  if (!el) {
    tip.hidden = true;
    return;
  }
  const r = el.getBoundingClientRect(),
    i = +el.dataset.preview;
  tip.innerHTML = `<b>${names[i]} · ${loc(i)}</b><div>${quotes(+el.dataset.v)[i]}</div>`;
  tip.hidden = false;
  tip.style.left = Math.max(8, Math.min(r.left, innerWidth - tip.offsetWidth - 12)) + "px";
  tip.style.top = (r.top > tip.offsetHeight + 14 ? r.top - tip.offsetHeight - 8 : r.bottom + 6) + "px";
}
for (const event of ["mouseover", "focusin"]) document.addEventListener(event, tooltip);
for (const event of ["scroll", "focusout", "mouseout"])
  document.addEventListener(event, () => ($("#tip").hidden = true), true);
window.addEventListener("hashchange", () =>
  showMode(Math.max(0, routes.indexOf(location.hash.slice(1)))),
);
window.addEventListener("resize", () => {
  if (innerWidth < 1060) s.sidebar = false;
  if (narrow()) s.expanded = false;
  shell();
});
showMode(Math.max(0, routes.indexOf(location.hash.slice(1))));
