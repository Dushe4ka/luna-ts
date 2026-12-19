const paths = {
  paperclip:
    '<path d="M20 11 11 20a6 6 0 0 1-8-9l9-9a4.5 4.5 0 0 1 6 6l-9 9a2.3 2.3 0 0 1-3-3l8-8" />',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />',
  send: '<path d="M21 3 10.5 13.5" /><path d="M21 3 14.5 21l-4-7.5L3 9.5 21 3z" />',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" />',
  plus: '<path d="M12 5v14M5 12h14" />',
  search: '<circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.4-4.4" />',
  chat: '<path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5z" />',
  tasks:
    '<path d="M11 6.5h9M11 12h9M11 17.5h9" /><path d="m4 6.5 1.5 1.5L8 5.5M4 12l1.5 1.5L8 11M4 17.5 5.5 19 8 16.5" />',
  memory:
    '<path d="m12 3.5 8.5 4.5-8.5 4.5L3.5 8 12 3.5z" /><path d="m3.5 12.5 8.5 4.5 8.5-4.5" /><path d="m3.5 16.5 8.5 4.5 8.5-4.5" />',
  journal:
    '<rect x="5" y="3.5" width="14" height="17" rx="2" /><path d="M9 8.5h6M9 12h6M9 15.5h3.5" />',
  settings:
    '<path d="M9.7 3.8h4.6l.5 2.1c.5.2 1 .5 1.4.9l2.1-.4 2.3 4-1.5 1.5v1.7l1.5 1.5-2.3 4-2.1-.4c-.4.4-.9.7-1.4.9l-.5 2.1H9.7l-.5-2.1c-.5-.2-1-.5-1.4-.9l-2.1.4-2.3-4 1.5-1.5v-1.7l-1.5-1.5 2.3-4 2.1.4c.4-.4.9-.7 1.4-.9l.5-2.1z" /><circle cx="12" cy="12.5" r="3" />',
  miniWindow:
    '<path d="M9 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4" /><rect x="12" y="13" width="10" height="7" rx="1.5" /><path d="m6 8 4 4m-4 0h4V8" />',
  collapse: '<path d="M4 14h6v6M20 10h-6V4M14 10l6.5-6.5M3.5 20.5 10 14" />',
  expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5" />',
  trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 13h10l1-13M10 11v5.5M14 11v5.5" />',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z" /><path d="m13 7 4 4" />',
  close: '<path d="M6 6l12 12M18 6 6 18" />',
  back: '<path d="M15 5.5 8.5 12l6.5 6.5" />',
  pin: '<path d="M8 3h8v2l-1 1v5l4 4H5l4-4V6L8 5ZM12 15v7" />',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9.5 4.5v15" />',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 1 1 9.5 4.5a6 6 0 0 0 10 10z" />',
  sun: '<circle cx="12" cy="12" r="3.75" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5" />',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />',
  alert: '<circle cx="12" cy="12" r="8.5" /><path d="M12 7.75v5M12 16.25v.01" />',
  shield:
    '<path d="M12 3.5 19 6.5v5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9v-5l7-3z" /><path d="m9 12 2.2 2.2L15.5 10" />',
  personal:
    '<path d="M12 3.5c.5 4.4 4.1 8 8.5 8.5-4.4.5-8 4.1-8.5 8.5-.5-4.4-4.1-8-8.5-8.5 4.4-.5 8-4.1 8.5-8.5z" />',
  info: '<circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.25M12 7.75v.01" />',
};
const $ = (id) => document.getElementById(id);
const esc = (x) =>
  String(x)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
let overview = innerWidth >= 680 && innerWidth < 900;
const narrow = () => !overview && innerWidth <= 840,
  compact = () => !overview && innerWidth <= 1100;
const zoom = () => (overview ? Math.min(1, innerWidth / 1230) : 1);
function overviewBtn() {
  return innerWidth <= 1100
    ? btn(
        "overview",
        overview ? "collapse" : "desktop",
        overview ? "Обычный масштаб" : "Показать всё окно Luna",
        overview ? "Обычный масштаб" : "Всё окно",
      )
    : "";
}
const shape = {
  chart: "M3 3v18h18M6 15l5-6 4 3 6-8",
  table: "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
  page: "M5 2h9l5 5v15H5zM14 2v6h5M8 12h8m-8 4h6",
  next: "M9 6l6 6-6 6",
  undo: "M9 5l-6 6 6 6M4 11h10q6 0 6 6v2",
  point: "M3 8V3h5m8 0h5v5M3 16v5h5M10 10l11 4-5 2-2 5z",
  arrow: "M4 17l6-6 4 4 6-9m-6 0h6v6",
  sort: "M7 20V4L3 8m14-4v16l4-4",
  mobile: "M6 2h12v20H6zM11 18h2",
  desktop: "M2 3h20v14H2zM12 17v4m-5 0h10",
  more: "M5 12h.2M12 12h.2M19 12h.2",
  box: "M4 5h16v14H4zM15 5v14",
  fold: "M3 6h18M3 12h18M3 18h18",
  down: "M6 9l6 6 6-6",
  mount: "M2 19l8-15 5 9 3-5 5 11zM7 10l3 2 3-2",
};
paths.web =
  '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>';
paths.reload = '<path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6"/>';
paths.history = '<path d="M4 10a8 8 0 1 1 0 5M4 5v5h5M12 8v5l3 1.5"/>';
function ic(k) {
  return k
    ? `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${paths[k] || '<path d="' + shape[k] + '"/>'}</svg>`
    : "";
}
function btn(a, i, t, txt = "", cls = "") {
  return `<button type="button" data-a="${a}" aria-label="${esc(t)}" title="${esc(t)}" class="${txt ? "" : "ib "}${cls}">${ic(i)}${txt}</button>`;
}
const icon = "../../../apps/desktop/build/icon.svg";
const grow = '<span class="grow"></span>';
let nt;
function toast(t) {
  clearTimeout(nt);
  $("notice").textContent = t;
  nt = setTimeout(() => ($("notice").textContent = ""), 3300);
}
function pop(b, html) {
  const m = $("menu"),
    r = b.getBoundingClientRect();
  m.innerHTML = html;
  m.hidden = false;
  m.style.left = Math.max(6, Math.min(innerWidth - m.offsetWidth - 7, r.left)) + "px";
  m.style.top =
    Math.max(
      6,
      Math.min(
        innerHeight - m.offsetHeight - 6,
        r.bottom + m.offsetHeight < innerHeight ? r.bottom + 4 : r.top - m.offsetHeight - 4,
      ),
    ) + "px";
  m.querySelector("button")?.focus({ preventScroll: true });
}
const fmt = (x) => Math.round(x).toLocaleString("ru-RU");
const cities = ["Карелия", "Алтай", "Камчатка", "Байкал"],
  colors = ["#655ada", "#29b2a5", "#f0a045", "#aa88df"],
  sources = ["Сайт", "Агенты", "Офис"];
const series = [
  19, 22, 18, 27, 25, 31, 29, 24, 27, 34, 31, 38, 36, 41, 35, 32, 36, 42, 40, 47, 45, 52, 48, 44,
  49, 54, 48, 59, 55, 63,
];
const data = [];
series.forEach((n, j) =>
  cities.forEach((c, i) => {
    for (const m of [11, 10]) {
      const count = Math.round(
        (m === 11 ? n : series[Math.min(j + 2, 29)] * 0.69 + 3 - 4 * Math.sin(j * 1.26)) *
          [0.37, 0.285, 0.2, 0.145][i] *
          (0.98 + 0.16 * Math.sin(i * 17 + j * 2 + m)),
      );
      data.push({
        day: j + 1,
        m,
        c,
        count,
        sum: count * [14500, 26500, 47200, 21200][i],
        channel: sources[[0, 0, 1, 0, 2, 1, 0][(i + j) % 7]],
      });
    }
  }),
);
const totals = (m = 11, c = "", metric = "sum") =>
  data.reduce((a, v) => a + (v.m === m && (!c || c === v.c) ? v[metric] : 0), 0);
const percent = (a, b) => ((a / b - 1) * 100).toFixed(1).replace(".", ",") + " %";
const delta = percent(totals(), totals(10));
const files = {
  dash: ["Продажи туров", "Интерактивный отчёт", "chart", "var(--ink)", "Обзор"],
  csv: ["Продажи.csv", "240 строк · CSV", "table", "var(--success)", "Продажи.csv"],
  pdf: ["Итоги ноября.pdf", "Отчёт для команды · 2 страницы", "page", "var(--danger)", "Итоги.pdf"],
  site: ["Сайт «Север»", "Локальный сайт · Браузер", "web", "var(--accent)", "Север"],
  log: ["Загрузка.log", "Журнал импорта · LOG", "journal", "var(--ai)", "Загрузка.log"],
  note: ["Заметки", "Текстовый холст · Черновик", "edit", "var(--ai)", "Заметки"],
};
const initial = {
  type: "line",
  color: "indigo",
  compare: true,
  title: "Продажи туров",
  hero: "Пора на Север",
  cta: "Выбрать тур",
  sub: "Путешествия в малых группах от Карелии до Камчатки.",
};
function task(name, active, tabs, items) {
  return {
    name,
    active,
    tabs,
    items,
    city: "",
    metric: "sum",
    versions: [{ ...initial }],
    v: 0,
    history: [0],
    h: 0,
    scroll: {},
    note: "",
    attached: null,
    pdf: 1,
    imports: [],
    q: {},
    order: {},
    offset: {},
    draft: "",
    context: true,
    logs: false,
    select: null,
  };
}
const tasks = [
  task(
    "Продажи за ноябрь",
    "dash",
    ["dash", "csv", "pdf"],
    [
      {
        me: true,
        t: "Сравни продажи туров за ноябрь с октябрём. Покажи выручку по направлениям и подготовь отчёт для команды.",
        files: ["csv"],
      },
      { step: "Проверила 240 строк и сверила суммы" },
      {
        t: `В ноябре выручка выросла на ${delta}. Больше всего бронирований в Карелии. На графике можно выбрать направление и сравнить месяцы.`,
      },
      { files: ["dash", "pdf", "site"] },
    ],
  ),
  task(
    "Обновить сайт туров",
    "site",
    ["site"],
    [
      { me: true, t: "Покажи главную страницу сайта «Север»." },
      { t: "Открыла сайт. Нажмите «Выбрать элемент», чтобы изменить заголовок или кнопку." },
      { files: ["site"] },
    ],
  ),
  task(
    "Проверить журнал",
    "log",
    ["log"],
    [
      { me: true, t: "Проверь, все ли строки загружены." },
      { t: "Повторная загрузка прошла успешно. В журнале можно оставить только ошибки." },
      { files: ["log", "csv"] },
    ],
  ),
];
let s = tasks[0],
  filter = 0,
  picking = false,
  taskHidden = false,
  fly = false,
  focusMode = false,
  chatMode = false,
  split = 0,
  info = "О задаче",
  phone = false,
  viewer;
let pending = null;
const config = () => pending?.config || s.versions[s.v];
function file(id) {
  const [name, desc, k, col] = files[id],
    on = s.active === id;
  return `<button data-a="open:${id}" class="file ${on ? "on" : ""}" title="${esc(name)}"><span class="badge" style="--file:${col}">${ic(k)}</span><span class="grow"><b class="clip">${esc(name)}</b><small>${desc}</small></span>${ic(on ? "box" : "next")}</button>`;
}
function filesMenu() {
  return (
    ["dash", "csv", "pdf", "site", "log", "note", ...s.imports].map(file).join("") +
    btn("load", "paperclip", "Открыть локальный файл", "Открыть свой файл…")
  );
}
function message(x) {
  if (x.step)
    return `<div><button class="step" data-a="steps">${ic("check")}${x.step}${ic("down")}</button></div>`;
  const f = (x.files || []).map(file).join("");
  return `<div class="${x.me ? "me" : ""}">${x.t ? `<div class="bubble">${esc(x.t)}${x.me ? f : ""}</div>` : ""}${f && !x.me ? '<div class="files">' + f + "</div>" : ""}</div>`;
}
function feed(bottom = false) {
  const f = $("feed"),
    top = f.scrollTop;
  f.innerHTML = s.items.map(message).join("");
  f.scrollTop = bottom ? f.scrollHeight : top;
}
function layout() {
  const a = $("app");
  document.body.classList.toggle("overview", overview);
  document.body.style.setProperty("--zoom", zoom());
  a.className = [
    taskHidden ? "noTasks" : "",
    focusMode ? "focus" : "",
    !s.active ? "closed" : "",
    chatMode ? "chatMode" : "",
    fly ? "fly" : "",
  ].join(" ");
  const free = innerWidth / zoom() - (compact() ? (narrow() ? 0 : 56) : taskHidden ? 56 : 284);
  a.style.setProperty("--split", (split || Math.round(free * (free > 1320 ? 0.56 : 0.595))) + "px");
  $("resize").setAttribute("aria-valuenow", Math.round(($("side").offsetWidth / free) * 100));
}
function frame() {
  layout();
  $("rail").innerHTML =
    `<button class="brand" data-a="help" title="Как попробовать Luna" aria-label="Как попробовать Luna"><img alt="" src="${icon}"></button>` +
    btn("projects", "personal", "Выбрать пространство") +
    btn("projects", "", "Проект Север", "СЕ", "prj primary") +
    btn("new", "plus", "Создать задачу") +
    grow +
    btn(
      "theme",
      document.documentElement.dataset.theme === "dark" ? "sun" : "moon",
      "Сменить тему",
    ) +
    btn("mini", "miniWindow", "Быстрый запрос") +
    btn("settings", "settings", "Настройки прототипа");
  $("tasks").innerHTML =
    `<div class="spread"><h2>Север</h2>${btn("toggle", "sidebar", "Скрыть список задач")}</div>${btn("new", "plus", "Новая задача", "Новая задача", "primary")}${btn("isolated", "", "Изолированная задача", "Изолированная задача", "ghost")}<div class="filters">${["Все", "В работе", "Ждут тебя"].map((f, i) => btn("filter:" + i, "", f, f, i === filter ? "on" : "")).join("")}</div><div class="grow" style="overflow:auto">${tasks.map((t, i) => (filter && !(filter === 2 && t === s && pending) ? "" : `<button class="task ${t === s ? "current" : ""}" data-a="task:${i}"><div class="row"><i class="dot"></i><span class="clip">${esc(t.name)}</span></div><div class="row"><small>${pending && s === t ? "Ждёт тебя" : t.items.length ? "Готово" : "Черновик"}</small><time>${i === 0 ? "14:26" : i === 1 ? "Вчера" : "12 дек."}</time></div></button>`)).join("") || "<small>Здесь пока нет задач</small>"}</div>${btn("help", "info", "Сценарии прототипа", "Как попробовать")}`;
  $("chathead").innerHTML =
    (compact() || taskHidden ? btn("toggle", "fold", "Список задач") : "") +
    `<strong class="grow clip">${esc(s.name)}</strong>` +
    (narrow() && s.active
      ? btn("return", "box", "К материалу", "К материалу", "soft")
      : btn("open:info", "info", "О задаче", s.active ? "" : "О задаче")) +
    (narrow() && !s.active ? overviewBtn() : "") +
    btn("add", "plus", "Открыть материалы");
  target();
}
function target() {
  const id = s.active;
  $("target").innerHTML =
    `<div class="row">${s.attached ? btn("add", "paperclip", "Материал", esc(files[s.attached][0]), "grow") + btn("detach", "close", "Убрать вложение") : s.context && files[id] ? btn("add", s.select ? "point" : files[id][2], "Выбрать материал", `<span class="clip">${esc(s.select || files[id][0])}</span>`, "grow") + btn("detach", "close", "Снять контекст") : btn("add", "paperclip", "Добавить файл", "Материалы", "grow")}${btn("help", "personal", "Как работает демо", "Демо")}</div>`;
  $("prompt").placeholder = s.select
    ? "Что изменить?"
    : s.context && files[id]
      ? "Уточните задачу…"
      : "Напишите задачу…";
  $("send").disabled = !$("prompt").value.trim();
}
$("send").innerHTML = ic("send");
document.querySelector("#ask button").innerHTML = ic("plus");
function remember() {
  if (s.active) s.scroll[s.active] = [$("page").scrollTop, $("page").scrollLeft];
}
function openTab(id) {
  remember();
  picking = false;
  fly = false;
  chatMode = false;
  if (id !== "info" && !s.tabs.includes(id)) s.tabs.push(id);
  s.active = id;
  s.select = null;
  s.context = true;
  frame();
  feed();
  view();
}
function closeTab(id) {
  const ix = s.tabs.indexOf(id);
  if (ix >= 0) s.tabs.splice(ix, 1);
  if (id === s.active) {
    if (id === "info" && !s.tabs.length) {
      s.active = null;
      focusMode = false;
      frame();
      feed();
      return;
    }
    openTab(s.tabs[Math.max(0, ix - 1)] || "info");
  } else bars();
}
function bars() {
  const id = s.active;
  const tabs = s.tabs
    .map(
      (k) =>
        `<div class="tab ${k === id ? "active" : ""}"><button data-a="open:${k}" aria-pressed="${k === id}" title="${esc(files[k][0])}"><span class="row" style="color:${files[k][3]}">${ic(files[k][2])}</span><span class="clip">${esc(files[k][4])}</span></button>${btn("close:" + k, "close", "Закрыть " + files[k][4])}</div>`,
    )
    .join("");
  $("top").innerHTML =
    (narrow() ? btn("back", "chat", "К чату", "Чат") : "") +
    `<div id="tabs">${tabs || '<button data-a="open:info">О задаче</button>'}</div>` +
    overviewBtn() +
    btn("add", "plus", "Добавить вкладку") +
    (narrow()
      ? ""
      : btn("focus", focusMode ? "collapse" : "expand", focusMode ? "Вернуться к чату" : "Фокус")) +
    btn("hide", "close", "Скрыть панель");
  const current = document.querySelector(".tab.active");
  if (current) current.scrollIntoView({ block: "nearest", inline: "nearest" });
  let tools = "";
  const edit = btn(
    "pick",
    "point",
    "Выбрать элемент для правки",
    picking ? "Отмена" : "Выбрать элемент",
    "soft",
  );
  const hist = btn("history", "history", "История версий");
  if (id === "dash")
    tools =
      edit +
      grow +
      btn(
        "compare",
        "chart",
        "Сравнить с октябрём",
        `<span>Октябрь</span>`,
        config().compare ? "on" : "",
      ) +
      hist +
      btn("export", "download", "Скачать данные CSV");
  else if (id === "csv" || s.imports.includes(id))
    tools =
      ic(files[id][2]) +
      `<span class="grow clip">${esc(files[id][0])}</span>` +
      btn("export", "download", "Скачать файл");
  else if (id === "pdf")
    tools =
      btn("prev", "back", "Предыдущая страница") +
      s.pdf +
      " / 2" +
      btn("next", "next", "Следующая страница") +
      grow +
      btn("note", "edit", "Открыть текст на холсте", "В холст") +
      btn("print", "download", "Печать или сохранить PDF");
  else if (id === "site")
    tools =
      btn("webback", "back", "Назад") +
      btn("forward", "next", "Вперёд") +
      btn("refresh", "reload", "Обновить страницу", "", "wide") +
      `<form id="url" class="row">${ic("shield")}<input aria-label="Локальный адрес" value="sever.local/${s.history[s.h] ? "tour/" + s.history[s.h] : ""}"></form>` +
      btn("device", phone ? "desktop" : "mobile", "Переключить вид устройства") +
      btn(
        "pick",
        "point",
        "Выбрать элемент для правки",
        '<span class="wide">Выбрать элемент</span>',
        "soft " + (picking ? "on" : ""),
      ) +
      hist;
  else if (id === "note")
    tools = "Черновик в этой вкладке" + grow + btn("export", "download", "Скачать текст");
  else if (id === "log")
    tools =
      "Загрузка.log" +
      grow +
      btn("errors", "alert", "Показать только ошибки", "Ошибки", s.logs ? "on" : "");
  $("tools").hidden = !tools;
  $("tools").innerHTML = tools;
  if (id === "site") {
    document.querySelector("[data-a=webback]").disabled = !s.h;
    document.querySelector("[data-a=forward]").disabled = s.h === s.history.length - 1;
  }
  $("review").innerHTML = pending
    ? `<span class="grow">${esc(pending.label)}</span>${btn("reject", "", "Отклонить", "Отменить")}${btn("accept", "check", "Принять", "Принять", "primary")}`
    : picking
      ? "Нажмите на часть страницы, которую хотите изменить."
      : s.select
        ? `<span class="grow">${esc(s.select)}</span>${btn("change", "edit", "Изменить", "Изменить", "soft")}${btn("detach", "close", "Снять выделение")}`
        : "";
}
function chart() {
  const host = $("plot");
  if (!host || !host.clientWidth) return;
  const W = host.clientWidth,
    H = Math.min(280, Math.max(176, W * 0.335)),
    L = 45,
    R = W - 15,
    T = 17,
    B = H - 28;
  const seq = (m) =>
    series.map((_, j) =>
      data
        .filter((x) => x.day === j + 1 && x.m === m && (!s.city || x.c === s.city))
        .reduce((a, v) => a + v[s.metric], 0),
    );
  const a = seq(11),
    b = seq(10),
    cmp = config().compare,
    bars = config().type === "bar";
  const max = Math.max(...a, ...(cmp ? b : [])),
    unit = 10 ** Math.floor(Math.log10(max / 4)),
    step = Math.ceil(max / 4 / unit) * unit;
  const x = (i) => L + ((R - L) * (i + 0.5)) / 30,
    y = (v) => B - ((B - T) * v) / (4 * step),
    val = (v) => fmt(v) + (s.metric === "sum" ? " ₽" : " брон.");
  function line(arr) {
    return arr
      .map((v, i) =>
        i
          ? `C${x(i - 0.5)},${y(arr[i - 1])} ${x(i - 0.5)},${y(v)} ${x(i)},${y(v)}`
          : `M${x(0)},${y(v)}`,
      )
      .join(" ");
  }
  let svg = `<defs><linearGradient id="fill" x2="0" y2="1"><stop stop-color="var(--curve)" stop-opacity=".24"/><stop offset="1" stop-color="var(--curve)" stop-opacity="0"/></linearGradient></defs>`;
  for (let i = 0; i < 5; i++) {
    const v = i * step;
    svg += `<path d="M${L} ${y(v)}H${R}" stroke="var(--line)" stroke-dasharray="4 4"/><text x="${L - 8}" text-anchor="end" y="${y(v) + 4}">${v >= 1e6 ? String(+(v / 1e6).toFixed(2)).replace(".", ",") + "М" : v >= 1e3 ? v / 1000 + "к" : v}</text>`;
  }
  for (const i of W < 370 ? [0, 9, 19, 29] : [0, 4, 9, 14, 19, 24, 29])
    svg += `<text x="${x(i)}" y="${H - 5}" text-anchor="middle">${i + 1}${i === 0 ? " ноя" : ""}</text>`;
  if (cmp)
    svg += `<path d="${line(b)}" stroke="var(--text-3)" opacity=".73" stroke-dasharray="5 5" stroke-width="1.8" fill="none"/>`;
  svg += bars
    ? a
        .map(
          (v, i) =>
            `<rect x="${x(i) - (R - L) / 87}" y="${y(v)}" width="${(R - L) / 44}" height="${B - y(v)}" rx="2" fill="var(--curve)" opacity=".85"/>`,
        )
        .join("")
    : `<path d="${line(a)} L${x(29)},${B}H${x(0)}Z" fill="url(#fill)"/><path class="path" d="${line(a)}" stroke="var(--curve)" stroke-width="2.8" fill="none"/><circle cx="${x(29)}" cy="${y(a[29])}" r="5" fill="var(--curve)" stroke="var(--paper)" stroke-width="2"/>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Динамика за 30 дней. Стрелки для просмотра значений.">${svg}<g id="cursor"></g></svg><div id="hint" hidden></div>`;
  let i = 0;
  function show(j) {
    if (picking) return;
    i = Math.max(0, Math.min(29, j));
    $("cursor").innerHTML =
      `<path d="M${x(i)} ${T} V${B}" stroke="var(--curve)" stroke-dasharray="3 3"/><circle cx="${x(i)}" cy="${y(a[i])}" r="5" stroke="var(--paper)" stroke-width="2" fill="var(--curve)"/>`;
    const hint = $("hint");
    hint.hidden = false;
    hint.innerHTML = `<b>${i + 1} ноября</b><br>${val(a[i])}${cmp ? "<br>Октябрь · " + val(b[i]) : ""}`;
    hint.style.left =
      Math.max(0, Math.min(W - hint.offsetWidth, x(i) + (i < 15 ? 10 : -hint.offsetWidth - 10))) +
      "px";
  }
  host.onpointermove = (e) =>
    show(Math.floor((30 * (e.clientX - host.getBoundingClientRect().left - L)) / (R - L)));
  host.onpointerleave = host.onblur = () => {
    $("cursor").innerHTML = "";
    $("hint").hidden = true;
  };
  host.onfocus = () => show(0);
  host.onkeydown = (e) => {
    if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      show(i + (e.key === "ArrowRight" ? 1 : -1));
    }
  };
}
function dash() {
  const c = s.city,
    r = totals(11, c),
    n = totals(11, c, "count"),
    prev = totals(10, c),
    pn = totals(10, c, "count");
  const metric = (name, v, a, b) =>
    `<section class="metric"><div>${name}</div><b>${v}</b>${config().compare ? `<span class="up ${a < b ? "down" : ""}">${a === b ? "" : a < b ? "−" : ic("arrow")}${percent(a, b).replace("-", "")}</span>` : ""}</section>`;
  const share = sources.map(
    (k) =>
      data
        .filter((x) => x.channel === k && x.m === 11 && (!c || x.c === c))
        .reduce((a, x) => a + x.count, 0) / n,
  );
  const pct = share.map((p) => Math.round(100 * p));
  pct[0] = 100 - pct[1] - pct[2];
  let offset = 0;
  const stops = share
    .map((p, i) => {
      const range = `${colors[i]} ${offset}% ${offset + p * 100}%`;
      offset += p * 100;
      return range;
    })
    .join(",");
  const curve = { indigo: "var(--violet)", green: "var(--teal)", pink: "#d04c89", blue: "#3585db" }[
    config().color
  ];
  return `<article class="dashboard" style="--curve:${curve}">
 <div class="spread"><h1 data-region="Заголовок отчёта">${esc(config().title)}</h1><select aria-label="Направление" id="city"><option value="">Все направления</option>${cities.map((x) => `<option ${x === c ? "selected" : ""}>${x}</option>`).join("")}</select></div>
 <p class="sub">1–30 ноября 2026${config().compare ? " · в сравнении с октябрём" : ""}</p>
 <div class="metrics" data-region="Показатели">${metric("Выручка", fmt(r) + " ₽", r, prev)}${metric("Бронирования", fmt(n), n, pn)}${metric("Средний чек", fmt(r / n) + " ₽", r / n, prev / pn)}</div>
 <section data-region="График продаж"><div class="spread chart-title"><h2>Динамика продаж</h2><div class="segment">${btn("metric:sum", "", "Выручка", "Выручка", s.metric === "sum" ? "on" : "")}${btn("metric:count", "", "Брони", "Брони", s.metric === "count" ? "on" : "")}</div></div>
 <div class="row legend"><span><i></i>Ноябрь</span>${config().compare ? "<span><i></i>Октябрь</span>" : ""}</div><div id="plot" tabindex="0" class="plot"></div></section>
 <div class="breakdown"><section><h2>Выручка по турам</h2><div class="barlist">${[...cities]
   .sort((a, b) => totals(11, b) - totals(11, a))
   .map(
     (k, i) =>
       `<button data-a="city:${k}" class="barline ${c === k ? "on" : ""}"><span class="spread"><span>${k}</span><b>${(totals(11, k) / 1e6).toFixed(2).replace(".", ",")} млн ₽</b></span><em><i style="width:${(totals(11, k) / Math.max(...cities.map((k) => totals(11, k)))) * 100}%;background:var(--curve);opacity:${1 - i * 0.16}"></i></em></button>`,
   )
   .join("")}</div></section>
 <section><h2>Каналы бронирования</h2><div class="donut"><div class="ring" style="background:conic-gradient(${stops})"><span>${fmt(n)}</span></div><div class="grow">${share.map((p, i) => `<div class="row"><i class="dot" style="background:${colors[i]}"></i><span class="grow">${sources[i]}</span><b>${pct[i]}%</b></div>`).join("")}</div></div></section></div></article>`;
}
const headers = ["Дата", "Тур", "Канал", "Брони", "Выручка, ₽"];
const rows = data.map((x) => [
  String(x.day).padStart(2, "0") + "." + x.m + ".2026",
  x.c,
  x.channel,
  x.count,
  x.sum,
]);
function csvParse(text, sep) {
  const all = [];
  let row = [],
    v = "",
    quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        i++;
        v += '"';
      } else quoted = !quoted;
    } else if (i === text.length || (!quoted && (c === sep || c === "\n"))) {
      row.push(v);
      v = "";
      if (c !== sep) {
        if (row.some((x) => x)) all.push(row);
        row = [];
      }
    } else if (c !== "\r") v += c;
    if (row.length > 200 || all.length > 10000)
      throw Error("Максимум 200 столбцов и 10 000 строк в демо.");
  }
  return all;
}
function table() {
  const id = s.active,
    f = files[id],
    custom = f.meta;
  return `<div class="tablebar"><input id="filter" aria-label="Поиск в таблице" value="${esc(s.q[id] || "")}" placeholder="Найти в таблице…">${custom ? `<select id="separator" aria-label="Разделитель">${[";", ",", "\t", "|"].map((c, i) => `<option value="${i}" ${c === custom.sep ? "selected" : ""}>${c === "\t" ? "Табуляция" : c}</option>`).join("")}</select>` : ""}<small id="matches"></small></div><div id="grid"></div>`;
}
function grid() {
  const id = s.active,
    custom = files[id].meta;
  let head = headers,
    rs = rows;
  if (custom) {
    try {
      [head, ...rs] = csvParse(custom.text, custom.sep);
      head = head || ["Нет данных"];
    } catch (e) {
      $("grid").textContent = e.message;
      return;
    }
  }
  let data = rs.filter((r) =>
    r
      .join(" ")
      .toLowerCase()
      .includes((s.q[id] || "").toLowerCase()),
  );
  const [col, dir] = s.order[id] || [-1, 1];
  if (col >= 0)
    data.sort(
      (a, b) => dir * String(a[col]).localeCompare(String(b[col]), "ru", { numeric: true }),
    );
  const start = Math.min(s.offset[id] || 0, Math.max(0, Math.floor((data.length - 1) / 300) * 300));
  $("matches").innerHTML =
    data.length > 300
      ? (start > 0 ? btn("pageprev", "back", "Назад по таблице") : "") +
        (start + 1) +
        "–" +
        Math.min(start + 300, data.length) +
        " из " +
        data.length +
        (start + 300 < data.length ? btn("pagenext", "next", "Вперёд по таблице") : "")
      : `${Math.min(300, data.length)} из ${rs.length} строк`;
  $("grid").innerHTML =
    `<table><thead><tr><th>№</th>${head.map((x, i) => `<th>${btn("sort:" + i, "", String(x), esc(x) + (col === i ? (dir === 1 ? " ↑" : " ↓") : ""))}</th>`).join("")}</tr></thead><tbody>${data
      .slice(start, start + 300)
      .map(
        (r, i) =>
          `<tr><td>${start + i + 1}</td>${r.map((x) => `<td title="${esc(x)}">${typeof x === "number" ? fmt(x) : esc(x)}</td>`).join("")}</tr>`,
      )
      .join("")}</tbody></table>${data.length ? "" : '<p class="info">Нет совпадений</p>'}`;
}
const summary = `За ноябрь команда «Севера» оформила ${fmt(totals(11, "", "count"))} бронирований. Выручка составила ${fmt(totals())} ₽. Это на ${delta} больше, чем за аналогичный период октября.`;
function pdf() {
  return `<article class="brief"><div class="spread seal"><span class="row">${ic("mount")}Север</span>Ноябрь 2026</div>${s.pdf === 1 ? `<h1>Итоги продаж</h1><p>${summary}</p><h2>Куда едут чаще</h2><p>По числу бронирований лидирует Карелия. Самый высокий средний чек у Камчатки. При планировании выездов в декабре стоит учесть оба показателя.</p><table><thead><tr><th>Направление</th><th>Брони</th><th>Выручка</th></tr></thead><tbody>${cities.map((k) => `<tr><td>${k}</td><td>${totals(11, k, "count")}</td><td>${fmt(totals(11, k))} ₽</td></tr>`).join("")}</tbody></table>` : `<h1>План на декабрь</h1><p>Чтобы не терять заявки в сезон, заранее подготовим дополнительные места на самых востребованных маршрутах.</p><ol><li>Уточнить наличие номеров в Карелии в последние две недели декабря.</li><li>Проверить стоимость перелётов на Камчатку и обновить предложения для групп.</li><li>Разделить прямые заявки и продажи через партнёров в следующем отчёте.</li></ol>`}<br><div class="spread"><small>Север · Отдел продаж</small>${btn("next", "", "Листать страницы", s.pdf === 1 ? "Далее →" : "К началу", "soft")}</div></article>`;
}
function landscape(index) {
  let seed = 141 + index;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const hills = ["#97a9c5", "#768eb3", "#496f94", "#285476", "#133950", "#092639"]
    .map((color, i) => {
      let path = "",
        y = 160 + i * 57;
      for (let x = -10; x < 1215; x += 10) {
        y =
          y * 0.87 +
          0.13 * (175 + i * 56 - 90 * Math.sin(x / 106 + i * 1.3) - Math.cos(x / 80) * 35) +
          (rnd() - 0.51) * (i < 3 ? 35 : 17);
        path += "L" + x + " " + y.toFixed(0);
        if (i > 2 && rnd() > 0.35) {
          const h = rnd() * 32;
          path += `l4 -${h} 4 ${h}`;
        }
      }
      return `<path d="M-10 620${path}V620Z" fill="${color}"/>`;
    })
    .join("");
  return `<svg viewBox="0 0 1200 600" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#6386aa"/><stop offset=".35" stop-color="#ffcdac"/><stop offset="1" stop-color="#c88082"/></linearGradient><linearGradient id="fade" x2=".6" y2=".7"><stop stop-color="#0d2536" stop-opacity="0"/><stop offset="1" stop-color="#0d2536" stop-opacity=".68"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h1200v600H0z"/><circle cx="772" cy="125" r="69" fill="#ffebc6"/>${hills}<path d="M0 0h1200v600H0z" fill="url(#fade)"/></svg>`;
}
function site() {
  const i = s.history[s.h],
    cfg = config();
  return `<article class="site ${phone ? "mobile" : ""}"><header>${btn("go:0", "mount", "Главная", "СЕВЕР")}${btn("tours", "", "Маршруты", "Маршруты")}</header>
 <div class="hero">${landscape(i)}<div><h1 ${i ? "" : 'data-region="Заголовок сайта"'}>${i ? cities[i - 1] : esc(cfg.hero)}</h1>
 <p>${i ? "Группа до 8 человек. Включены проживание, трансфер и сопровождение гида." : esc(cfg.sub)}</p><div data-region="Кнопка сайта" style="width:fit-content">${btn(i ? "book" : "tours", "", i ? "Узнать даты" : cfg.cta, i ? "Узнать даты" : esc(cfg.cta), "cta")}</div></div></div>
 <section id="trips"><h2>${i ? "Другие маршруты" : "Ближайшие поездки"}</h2>${cities.map((x, j) => (j + 1 === i ? "" : `<button data-a="go:${j + 1}" class="spread">${x}<span class="row">${fmt([14500, 26500, 47200, 21200][j])} ₽${ic("next")}</span></button>`)).join("")}<p class="smallprint">Демонстрационный сайт. Бронирование отключено.</p></section></article>`;
}
function details() {
  return `<article class="info"><div class="segment">${["О задаче", "Агенты", "Изменения"].map((x, i) => btn("info:" + i, "", x, x, info === x ? "on" : "")).join("")}</div>${info === "О задаче" ? `<h2>${esc(s.name)}</h2><p>Проект «Север» · Демо без подключения к модели</p><h2>Материалы</h2>${filesMenu()}` : info === "Агенты" ? "<p>В этой задаче субагенты не запускались.</p>" : `<p>Файлы проекта не изменяются. Сохранено версий холста — ${s.versions.length}.</p>${btn("history", "history", "История", "История версий")}`}</article>`;
}
const logs = Array.from(
  { length: 40 },
  (_, i) =>
    `14:25:${String(i).padStart(2, "0")}  ${i === 17 ? "ERROR  Время ожидания истекло" : i === 18 ? "WARN   Повторный запрос" : i === 39 ? "INFO   Готово. Загружено 240 строк" : "INFO   Прочитано строк — " + Math.min(i * 7, 240)}`,
);
function view(reset = false) {
  viewer?.disconnect();
  const id = s.active;
  if (!id) return;
  bars();
  const p = $("page"),
    f = files[id];
  p.classList.toggle("picking", picking);
  p.innerHTML =
    id === "dash"
      ? dash()
      : id === "site"
        ? site()
        : id === "pdf"
          ? pdf()
          : id === "info"
            ? details()
            : id === "note"
              ? `<article class="brief"><h1>Заметки</h1><p>Черновик доступен до перезагрузки страницы.</p><textarea class="note" aria-label="Содержимое заметки" id="draft">${esc(s.note)}</textarea></article>`
              : id === "log"
                ? `<article class="log">${logs
                    .filter((l) => !s.logs || l.includes("ERROR"))
                    .map((l) =>
                      l.includes("ERROR")
                        ? '<strong style="color:var(--danger)">' + l + "</strong>"
                        : l,
                    )
                    .join("\n")}</article>`
                : f.meta?.kind === "text"
                  ? `<article class="log">${esc(f.meta.text)}</article>`
                  : table();
  if ($("plot")) {
    chart();
    viewer = new ResizeObserver(chart);
    viewer.observe($("plot"));
  }
  if ($("grid")) grid();
  if ($("url"))
    $("url").onsubmit = (e) => {
      e.preventDefault();
      const address = e.target
        .querySelector("input")
        .value.match(/^(?:https?:\/\/)?sever\.local(?:\/tour\/([1-4])|\/?)$/i);
      if (address) visit(+(address[1] || 0));
      else toast("В демо доступен только локальный сайт sever.local");
    };
  p.querySelectorAll("[data-region]").forEach((el) => {
    if (picking) {
      el.tabIndex = 0;
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", "Выбрать " + el.dataset.region);
    }
    if (el.dataset.region === s.select) el.classList.add("chosen");
  });
  p.scrollTo(...(reset ? [0, 0] : (s.scroll[id] || [0, 0]).slice().reverse()));
}
function repaint() {
  remember();
  view();
  target();
}
function visit(n) {
  s.history.splice(++s.h, Infinity, n);
  s.select = null;
  picking = false;
  view(true);
  target();
}
function dialog(title, content) {
  const d = $("dialog");
  d.innerHTML = `<div class="spread"><h2>${esc(title)}</h2>${btn("dismiss", "close", "Закрыть диалог")}</div>${content}`;
  if (!d.open) d.showModal();
}
function promptDialog(title, value, save) {
  dialog(
    title,
    `<form id="save"><p><input id="value" aria-label="${title}" maxlength="68" required value="${esc(value)}"></p><button class="primary">Сохранить</button></form>`,
  );
  $("value").select();
  $("save").onsubmit = (e) => {
    e.preventDefault();
    let v = $("value").value.trim();
    if (!v) return;
    $("dialog").close();
    save(v);
  };
}
function help() {
  dialog(
    "Попробуйте рабочую область",
    `<p>Это автономный прототип. Ответы Luna заданы сценариями, все изменения живут до перезагрузки.</p>
 <p><b>1.</b> В отчёте выберите направление. Проведите мышью по графику и переключитесь с выручки на бронирования.</p>
 <p><b>2.</b> Нажмите «Выбрать элемент», затем график. Попробуйте столбцы или другой цвет. Примите правку и вернитесь к прошлой версии через часы.</p>
 <p><b>3.</b> Откройте таблицу, документ и сайт из чата или через «+». Попробуйте изменить заголовок сайта и посмотреть мобильный вид.</p>
 <p><b>4.</b> Через «+» откройте свой CSV, TSV, TXT, MD или LOG до 1 МБ. Данные остаются в браузере.</p>
 <div class="row">${btn("open:dash", "chart", "К отчёту", "Открыть отчёт", "primary")}${btn("reset", "reload", "Сбросить демо", "Начать заново")}</div>`,
  );
}
function saveVersion(cfg, label) {
  s.versions.push({ ...cfg, label });
  s.v = s.versions.length - 1;
}
function propose(cfg, label) {
  pending = { config: cfg, label, id: s.active };
  s.select = null;
  picking = false;
  frame();
  repaint();
}
function editor() {
  const k = s.select;
  if (!k) return;
  if (k === "График продаж" || k === "Показатели") {
    dialog(
      k,
      `<p>Выберите пример запроса для Luna или напишите свой в чате.</p><div style="display:grid;gap:8px">${(k === "Показатели" ? ["Сравни с октябрём", "Убери сравнение"] : ["Сделай график столбчатым", "Покажи линией", "Сделай график зелёным", "Сделай график розовым", config().compare ? "Убери сравнение" : "Сравни с октябрём"]).map((x, i) => btn("suggest:" + i, "personal", x, x, "soft")).join("")}${btn("custom", "chat", "Свой запрос", "Написать в чат")}</div>`,
    );
  } else {
    const key = keyByName[k];
    promptDialog(k, config()[key], (v) => send("Замени текст на «" + v + "»"));
  }
}
const keyByName = { "Заголовок сайта": "hero", "Кнопка сайта": "cta", "Заголовок отчёта": "title" };
function pick(el) {
  s.select = el.dataset.region;
  s.context = true;
  picking = false;
  repaint();
  editor();
}
function send(raw) {
  const text = raw.trim();
  if (!text) return;
  if (pending) {
    toast("Сначала примите или отмените текущую правку.");
    return;
  }
  const ctx = s.context ? s.active : null;
  const t = text.toLowerCase(),
    cfg = { ...config() },
    sel = s.select;
  const me = { me: true, t: text };
  if (s.attached) {
    me.files = [s.attached];
    s.attached = null;
  }
  if (!s.items.length) s.name = text.slice(0, 40);
  s.items.push(me);
  $("prompt").value = "";
  $("prompt").style.height = "";
  s.draft = "";
  let reply, links, editLabel;
  const key =
    keyByName[sel] ||
    (ctx === "site" && /заголов/.test(t)
      ? "hero"
      : ctx === "site" && /кноп/.test(t)
        ? "cta"
        : ctx === "dash" && /заголов/.test(t)
          ? "title"
          : "");
  if (key) {
    const match = text.match(/[«“"](.+)[»”"]/) || text.match(/(?:на |^)([^«]+)$/);
    if (match) {
      cfg[key] = match[1].slice(0, 68);
      editLabel = "Новый текст · " + cfg[key];
    }
  } else if (
    ctx === "dash" &&
    /столб|лини|цвет|зелен|зелён|розов|син[иья]|фиолет|сравни|сравнен|октябр/.test(t)
  ) {
    if (/столб/.test(t)) cfg.type = "bar";
    if (/лини/.test(t)) cfg.type = "line";
    if (/зел[её]н/.test(t)) cfg.color = "green";
    if (/розов/.test(t)) cfg.color = "pink";
    if (/син[иья]/.test(t)) cfg.color = "blue";
    if (/фиолет/.test(t)) cfg.color = "indigo";
    if (/сравни|сравнен|октябр/.test(t)) cfg.compare = !/убери|скрой|без |отключ/.test(t);
    editLabel = "Предпросмотр · " + text.slice(0, 46);
  } else if (me.files) {
    reply = "Открыла файл локально. В демо содержимое не отправляется модели.";
    links = me.files;
  } else if (/сайт|витрин/.test(t)) {
    reply = "Сайт «Север» доступен в локальном просмотре.";
    links = ["site"];
  } else if (/таблиц|csv/.test(t)) {
    reply = "Открываю исходную выгрузку.";
    links = ["csv"];
  } else if (/отч[её]т|продаж|график|выручк|дашборд/.test(t)) {
    reply = summary;
    links = ["dash", "pdf"];
  } else if (/лог|журнал/.test(t)) {
    reply = "Открываю журнал импорта.";
    links = ["log"];
  }
  if (editLabel) {
    propose(cfg, editLabel);
    reply = "Показываю новую версию. Примите изменение или вернитесь к предыдущему виду.";
  } else if (links) openTab(links[0]);
  else
    reply =
      "В демо можно попросить «Покажи продажи», «Открой сайт» или выбрать график и написать «Сделай его зелёным».";
  s.items.push({ t: reply, files: links });
  focusMode = false;
  chatMode = narrow() && !editLabel && !links;
  frame();
  feed(true);
}
function activate(t) {
  s.draft = $("prompt").value;
  remember();
  s = t;
  pending = null;
  picking = false;
  focusMode = false;
  fly = false;
  filter = 0;
  chatMode = narrow();
  $("prompt").value = s.draft;
  frame();
  feed(true);
  view();
}
function historyMenu(b) {
  pop(
    b,
    s.versions
      .map((v, i) =>
        btn(
          "version:" + i,
          i === s.v ? "check" : "history",
          "Версия " + (i + 1),
          `<span class="clip">${i + 1}. ${esc(v.label || "Исходная версия")}</span>`,
        ),
      )
      .reverse()
      .join(""),
  );
}
async function upload(file) {
  if (!file) return;
  if (file.size > 1024 * 1024 || !file.name.match(/\.(csv|tsv|log|md|txt)$/i)) {
    toast("Выберите CSV, TSV, TXT, MD или LOG до 1 МБ.");
    return;
  }
  const owner = s;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    try {
      text = new TextDecoder(
        bytes[0] === 255 && bytes[1] === 254
          ? "utf-16le"
          : bytes[0] === 254 && bytes[1] === 255
            ? "utf-16be"
            : "utf-8",
        { fatal: true },
      ).decode(bytes);
    } catch {
      text = new TextDecoder("windows-1251").decode(bytes);
    }
    if (text.includes("\0")) throw Error();
    if (owner !== s) return;
    const id = "own" + Object.keys(files).length,
      isCSV = /\.(csv|tsv)$/i.test(file.name);
    files[id] = [file.name, "Локальный файл", isCSV ? "table" : "page", "var(--accent)", file.name];
    files[id].meta = {
      text,
      kind: isCSV ? "csv" : "text",
      sep: /\.tsv$/i.test(file.name)
        ? "\t"
        : [";", "\t", "|", ","].find((c) => text.split("\n", 1)[0].includes(c)) || ",",
    };
    s.imports.unshift(id);
    s.attached = id;
    openTab(id);
    toast("Открыто локально. Файл не отправлен.");
  } catch {
    toast("Не удалось прочитать текстовый файл.");
  }
}
function download() {
  const f = files[s.active];
  const str =
    f.meta?.text ??
    (s.active === "note"
      ? s.note
      : "\uFEFF" + [headers, ...rows].map((r) => r.join(";")).join("\r\n"));
  const url = URL.createObjectURL(new Blob([str], { type: "text/plain;charset=utf-8" })),
    a = document.createElement("a");
  a.href = url;
  a.download = f.meta ? f[0] : s.active === "note" ? "Заметки.txt" : "Продажи.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-a]"),
    region = e.target.closest("[data-region]");
  $("menu").hidden = true;
  if (fly && !e.target.closest("#tasks,#rail,#menu,dialog")) {
    fly = false;
    layout();
    return;
  }
  if (picking && region) {
    pick(region);
    return;
  }
  if (!b) return;
  const [a, k] = b.dataset.a.split(":");
  if (b.closest("dialog")) $("dialog").close();
  switch (a) {
    case "overview":
      overview = !overview;
      focusMode = false;
      chatMode = false;
      taskHidden = false;
      fly = false;
      split = 0;
      frame();
      if (s.active) bars();
      break;
    case "open":
      openTab(k);
      break;
    case "close":
      closeTab(k);
      break;
    case "focus":
      focusMode = !focusMode;
      layout();
      bars();
      break;
    case "hide":
      remember();
      s.active = null;
      focusMode = false;
      picking = false;
      s.select = null;
      frame();
      feed();
      break;
    case "toggle":
      if (compact()) fly = !fly;
      else taskHidden = !taskHidden;
      frame();
      break;
    case "return":
    case "back":
      chatMode = !chatMode;
      frame();
      break;
    case "filter":
      filter = +k;
      frame();
      break;
    case "task":
      if (tasks[k] !== s && pending) {
        toast("Завершите текущую правку.");
        break;
      }
      if (tasks[k] === s) {
        chatMode = narrow();
        fly = false;
        frame();
      } else activate(tasks[k]);
      break;
    case "projects":
      pop(
        b,
        btn("task:0", "check", "Север", "Север") +
          btn("new", "plus", "Новая задача", "Создать задачу"),
      );
      break;
    case "new":
    case "isolated":
      if (pending) {
        toast("Завершите текущую правку.");
        break;
      }
      tasks.unshift(task(a === "new" ? "Новая задача" : "Изолированная задача", null, [], []));
      activate(tasks[0]);
      $("prompt").focus();
      toast("Попробуйте «Покажи продажи»");
      break;
    case "theme":
      document.documentElement.dataset.theme =
        document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      frame();
      break;
    case "help":
      help();
      break;
    case "reset":
      location.reload();
      break;
    case "settings":
      pop(
        b,
        btn("theme", "moon", "Сменить тему", "Сменить тему") +
          btn("stars", "personal", "Фон", "Фон «Созвездия»") +
          btn("width", "sidebar", "Размеры", "Ширина панелей") +
          btn("reset", "reload", "Начать заново", "Сбросить прототип"),
      );
      break;
    case "stars":
      $("chat").classList.toggle("plain");
      break;
    case "mini":
      promptDialog("Быстрый запрос в чат", "Покажи отчёт", send);
      $("save").querySelector("button").textContent = "Отправить";
      break;
    case "info":
      info = ["О задаче", "Агенты", "Изменения"][k];
      view();
      break;
    case "load":
      $("upload").click();
      break;
    case "add":
      pop(b, filesMenu());
      break;
    case "steps":
      dialog(
        "Как подготовлен отчёт",
        "<p>Проверила даты и суммы в выгрузке. Взяла первые 30 дней октября и ноября для сравнения. Сгруппировала данные по турам и каналам продаж.</p>" +
          file("log"),
      );
      break;
    case "detach":
      s.attached = null;
      s.select = null;
      s.context = false;
      repaint();
      break;
    case "city":
      s.city = s.city === k ? "" : k;
      repaint();
      break;
    case "metric":
      s.metric = k;
      repaint();
      break;
    case "compare":
      if (pending) {
        toast("Сначала завершите правку");
        return;
      }
      saveVersion(
        { ...config(), compare: !config().compare },
        config().compare ? "Без сравнения" : "Сравнение с октябрём",
      );
      repaint();
      break;
    case "pick":
      if (pending) {
        toast("Сначала завершите правку");
        return;
      }
      picking = !picking;
      s.select = null;
      repaint();
      break;
    case "change":
      editor();
      break;
    case "suggest":
      send(b.textContent);
      break;
    case "custom":
      focusMode = false;
      chatMode = narrow();
      frame();
      $("prompt").focus();
      break;
    case "accept":
      if (!pending) break;
      saveVersion(pending.config, pending.label.replace("Предпросмотр · ", ""));
      pending = null;
      frame();
      repaint();
      toast("Сохранено · Версия " + (s.v + 1));
      break;
    case "reject":
      pending = null;
      frame();
      repaint();
      toast("Правка отменена");
      break;
    case "history":
      if (pending) {
        toast("Сначала завершите правку");
        return;
      }
      historyMenu(b);
      break;
    case "version":
      s.v = +k;
      repaint();
      toast("Восстановлена версия " + (s.v + 1));
      break;
    case "prev":
    case "next":
      s.pdf = 3 - s.pdf;
      view(true);
      break;
    case "note":
      if (!s.note) s.note = $("page").innerText.replace("Далее →", "").replace("К началу", "");
      openTab("note");
      break;
    case "print": {
      const current = s.pdf;
      s.pdf = 1;
      let out = pdf();
      s.pdf = 2;
      out += pdf();
      s.pdf = current;
      $("page").innerHTML = out;
      window.print();
      view();
      break;
    }
    case "export":
      download();
      break;
    case "pageprev":
    case "pagenext":
      s.offset[s.active] = Math.max(0, (s.offset[s.active] || 0) + (a === "pagenext" ? 300 : -300));
      grid();
      $("page").scrollTop = 0;
      break;
    case "sort": {
      s.offset[s.active] = 0;
      const ord = s.order[s.active];
      s.order[s.active] = [+k, ord && ord[0] === +k ? -ord[1] : 1];
      grid();
      break;
    }
    case "errors":
      s.logs = !s.logs;
      view(true);
      break;
    case "device":
      phone = !phone;
      repaint();
      break;
    case "go":
      visit(+k);
      break;
    case "tours":
      $("trips").scrollIntoView({
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
      break;
    case "book":
      dialog(
        "Даты выезда",
        "<p>12–16 и 19–23 декабря. В каждой группе осталось по 3 места.</p><small>Демонстрация без реального бронирования.</small>",
      );
      break;
    case "webback":
      s.h--;
      s.select = null;
      picking = false;
      view(true);
      target();
      break;
    case "forward":
      s.h++;
      s.select = null;
      picking = false;
      view(true);
      target();
      break;
    case "refresh":
      view(true);
      break;
    case "width":
      pop(
        b,
        [40, 50, 60, 70]
          .map((n) => btn("size:" + n, "sidebar", "Ширина холста " + n + "%", n + "%"))
          .join("") + btn("size:0", "reload", "Сбросить ширину", "По умолчанию"),
      );
      break;
    case "size":
      split = (($("chat").offsetWidth + $("side").offsetWidth) * Number(k)) / 100;
      layout();
      break;
  }
});
$("ask").onsubmit = (e) => {
  e.preventDefault();
  send($("prompt").value);
};
$("prompt").oninput = (e) => {
  e.target.style.height = "auto";
  e.target.style.height = e.target.scrollHeight + "px";
  $("send").disabled = !e.target.value.trim();
};
document.addEventListener("input", (e) => {
  if (e.target.id === "draft") s.note = e.target.value;
  if (e.target.id === "filter") {
    s.offset[s.active] = 0;
    s.q[s.active] = e.target.value;
    grid();
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id === "city") {
    s.city = e.target.value;
    repaint();
  }
  if (e.target.id === "upload") {
    upload(e.target.files[0]);
    e.target.value = "";
  }
  if (e.target.id === "separator") {
    files[s.active].meta.sep = [";", ",", "\t", "|"][+e.target.value];
    grid();
  }
});
function resize(width) {
  split = Math.max(410, Math.min(width, innerWidth / zoom() - $("chat").offsetLeft - 338));
  layout();
}
const handle = $("resize");
handle.onpointerdown = (e) => {
  handle.setPointerCapture(e.pointerId);
  document.body.style.userSelect = "none";
};
handle.onpointermove = (e) => {
  if (handle.hasPointerCapture(e.pointerId)) resize((innerWidth - e.clientX) / zoom());
};
handle.onlostpointercapture = () => (document.body.style.userSelect = "");
handle.ondblclick = () => {
  split = 0;
  layout();
};
handle.oncontextmenu = (e) => {
  e.preventDefault();
  pop(handle, btn("width", "sidebar", "Ширина панелей", "Ширина панелей"));
};
document.addEventListener("keydown", (e) => {
  if (e.target.id === "prompt" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(e.target.value);
    return;
  }
  if ($("dialog").open) return;
  if (e.key === "Escape") {
    if (!$("menu").hidden) $("menu").hidden = true;
    else if (fly) {
      fly = false;
      layout();
    } else if (picking || s.select) {
      picking = false;
      s.select = null;
      repaint();
    } else if (focusMode) {
      focusMode = false;
      layout();
      bars();
    } else if (narrow()) {
      chatMode = true;
      frame();
    }
    return;
  }
  if (picking && e.target.dataset.region && ["Enter", " "].includes(e.key)) {
    e.preventDefault();
    pick(e.target);
  }
  if (["ArrowRight", "ArrowLeft"].includes(e.key)) {
    const dir = e.key === "ArrowRight" ? 1 : -1;
    if (e.target === handle) {
      e.preventDefault();
      resize($("side").offsetWidth - dir * 32);
    }
    if (e.target.closest("#tabs")) {
      const id = s.tabs[(s.tabs.indexOf(s.active) + s.tabs.length + dir) % s.tabs.length];
      if (id) {
        openTab(id);
        document.querySelector(".tab.active button")?.focus();
      }
    }
  }
});
window.onresize = () => {
  if (innerWidth > 1100) overview = false;
  if (!compact()) fly = false;
  layout();
  frame();
  if (s.active) bars();
};
frame();
feed();
view();
