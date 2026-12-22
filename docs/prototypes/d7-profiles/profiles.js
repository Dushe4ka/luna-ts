const $ = (id) => document.getElementById(id),
  esc = (v) =>
    String(v ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
const btn = (action, glyph, label = "", cls = "", title = label, value = "", more = "") =>
  `<button type="button" class="${cls}" data-do="${action}" data-v="${esc(value)}" ${title ? `aria-label="${esc(title)}" title="${esc(title)}"` : ""} ${more}>${glyph ? icon(glyph) : ""}${esc(label)}</button>`;
const ib = (a, i, t, v = "") => btn(a, i, "", "square", t, v);
const groups = [
  ["Инструменты", ["Чтение файлов", "Создание документов", "Холст", "Терминал"]],
  ["Скилы", ["Анализ таблиц", "Отчёты в PDF", "Редактура", "Проверка кода", "Сверка источников"]],
  ["Серверы MCP", ["Файлы проекта", "База SQLite", "База знаний"]],
];
// Keep numeric IDs stable for profiles exported by the original demo.
const capabilities = [
  ...groups[0][1],
  ...groups[1][1].slice(0, 4),
  ...groups[2][1],
  groups[1][1][4],
];
// Local demo packs. A profile stores its own component choices separately from bundles.
const packs = [
  { id: "office", name: "Документы", icon: "book", members: [5, 6] },
  { id: "data", name: "Аналитика", icon: "bars", members: [4, 9] },
  { id: "dev", name: "Разработка", icon: "code", members: [7, 8] },
  { id: "library", name: "Источники", icon: "search", members: [11, 10] },
];
const defaults = [["office"], ["data"], ["office"], ["dev"], ["library"]];
function attachDefaults(p) {
  if (p.plugins) return p;
  p.plugins = defaults[templates.findIndex((_, i) => p.id === "p" + i)]?.slice() || [];
  p.caps = p.caps.filter((n) => !fromPack(p, n).length);
  return p;
}
const activePacks = (p) => packs.filter((a) => p.plugins?.includes(a.id));
const fromPack = (p, n) => activePacks(p).filter((a) => a.members.includes(n));
const available = (p, n) =>
  p.caps.includes(n) || (fromPack(p, n).length > 0 && !p.excluded?.includes(n));
const names = (p, k) => groups[k][1].filter((n) => available(p, capabilities.indexOf(n)));
const ready = (n) => n !== "База знаний" || state.libraryReady;
function connections(p) {
  return (
    names(p, 2)
      .map(
        (n) =>
          `<span class="connection ${ready(n) ? "" : "pending"}" title="${ready(n) ? "Подключено" : "Нужно настроить"}">${n}${ready(n) ? "" : " · настроить"}</span>`,
      )
      .join(" · ") || "Нет"
  );
}
function overview(p) {
  const detail = (glyph, title, value) =>
    `<span class="specLine"><span>${icon(glyph)}${title}</span><span>${value || "Нет"}</span></span>`;
  return `<span class="specs">${detail("book", "Скилы", names(p, 1).join(" · "))}${detail("plug", "MCP", connections(p))}${detail(
    "package",
    "Плагины",
    activePacks(p)
      .map((a) => a.name)
      .join(" · "),
  )}</span>`;
}
function sources(p) {
  const item = (name, members, glyph) =>
    `<div class="source">${icon(glyph)}<div><b>${name}</b><small>${members.map((n) => (groups[2][1].includes(capabilities[n]) ? `MCP · ${capabilities[n]}${ready(capabilities[n]) ? "" : " (нужна настройка)"}` : capabilities[n])).join(" · ") || "Все компоненты отключены"}</small></div></div>`;
  const own = p.caps.filter((n) => n >= 4);
  return `<div class="sources">${activePacks(p)
    .map((a) =>
      item(
        a.name,
        a.members.filter((n) => available(p, n)),
        "package",
      ),
    )
    .join(
      "",
    )}${own.length ? item("Выбрано отдельно", own, "check") : ""}${own.length || p.plugins.length ? "" : "<small>Скилы и серверы MCP не выбраны</small>"}</div>`;
}
function packControls(p) {
  return `<details class="packGroup"><summary>${icon("package")}Плагины<span class="grow"></span><small>${activePacks(p).length} из ${packs.length}</small>${icon("down")}</summary>
 <p>Плагин объединяет скилы и подключения. Отдельные компоненты можно отключить ниже. При отключении плагина сохранятся скилы и MCP, выбранные вручную.</p>
 ${packs.map((a) => `<label class="toggle packToggle">${icon(a.icon)}<span>${a.name}<small>${a.members.map((n) => (n >= 8 && n <= 10 ? "MCP · " : "Скил · ") + capabilities[n]).join("<br>")}</small></span><input type="checkbox" role="switch" data-pack="${a.id}" ${p.plugins?.includes(a.id) ? "checked" : ""}></label>`).join("")}</details>`;
}
function capabilityInput(p, name) {
  const n = capabilities.indexOf(name),
    included = fromPack(p, n);
  return `<label class="toggle"><span>${name}${included.length ? `<small>Из плагина «${included.map((a) => a.name).join(", ")}»${p.caps.includes(n) ? " и отдельно" : ""}</small>` : ""}${ready(name) ? "" : "<small class='pending'>Нужна настройка</small>"}</span>
 <input type="checkbox" role="switch" data-cap="${n}" ${available(p, n) ? "checked" : ""}></label>`;
}
const models = ["GPT-5.6 Luna", "Qwen 3.8 27B", "Claude Sonnet", "Gemma 4"];
const access = ["Только чтение", "Спрашивать", "Полный доступ"];
const templates = [
  [
    "Luna",
    "Универсальный помощник",
    "Помогай в повседневных задачах. Пиши по делу, уточняй, если не хватает данных.",
    0,
    1,
    [0, 1, 2, 5, 6, 8],
  ],
  [
    "Аналитик",
    "Таблицы, расчёты и графики",
    "Сверяй показатели с исходной таблицей. Показывай формулы и единицы измерения. Начинай с главного вывода.",
    1,
    0,
    [0, 2, 4, 5, 8, 9],
  ],
  [
    "Автор",
    "Письма, отчёты и презентации",
    "Готовь тексты на русском языке. Уточняй аудиторию, сохраняй факты и предлагай понятный заголовок.",
    0,
    1,
    [0, 1, 2, 5, 6],
  ],
  [
    "Разработчик",
    "Код, тесты и ревью",
    "Сначала изучи код проекта. Предлагай небольшие изменения и проверяй их тестами.",
    2,
    1,
    [0, 1, 2, 3, 7, 8],
  ],
  [
    "Исследователь",
    "Источники и проверка фактов",
    "Проверяй выводы по доступным документам. Отдельно перечисли факты, гипотезы и пробелы в данных.",
    3,
    0,
    [0, 2, 4, 8, 10],
  ],
  [
    "Дизайнер",
    "Интерфейсы и визуализация",
    "Предлагай понятную структуру экрана. Учитывай тёмную тему и узкие окна.",
    0,
    1,
    [0, 2, 8],
  ],
  [
    "Тестировщик",
    "Сценарии и проверка результата",
    "Проверь расчёты и граничные случаи. Опиши, как воспроизвести расхождения.",
    1,
    0,
    [0, 7, 8],
  ],
];
function makeProfile([name, desc, prompt, model, level, caps], i) {
  return attachDefaults({ id: "p" + i, name, desc, prompt, model, level, caps, art: i, role: i });
}
const questions = [
  "Подведи итог встречи",
  "Сравни продажи по месяцам",
  "Напиши письмо команде",
  "Покажи расчёт на Python",
  "Что ещё нужно проверить?",
  "Как показать динамику?",
  "Что проверить перед запуском?",
];
const replies = [
  "В марте продажи достигли 1,56 млн ₽. Предлагаю обсудить с командой, какие каналы дали наибольший рост.",
  "С января по март продажи выросли на 360 тыс. ₽. Прирост составил 30% от январских 1,2 млн ₽.",
  "Коллеги, за квартал продажи выросли на 30%. Спасибо за результат! Давайте разберём, какие решения стоит повторить в следующем квартале.",
  'Для расчёта темпа роста достаточно начального и конечного значений.\n\nsales = [1200000, 1320000, 1560000]\ngrowth = (sales[-1] / sales[0] - 1) * 100\nprint(f"{growth:.0f}%")  # 30%',
  "Проверю данные по каналам, возвраты и сезонность. По одной сумме продаж нельзя установить причину роста.",
  "Покажу три столбца с подписями по месяцам и выделю март.",
  "Сверю суммы с таблицей и проверю, что фильтр сбрасывается.",
];
const key = "luna.profiles.d7.demo.1",
  clone = (v) => JSON.parse(JSON.stringify(v)),
  uid = () => crypto.randomUUID();
const projectNames = ["Север", "Личное", "Мастерская"];
const chats = [
  "Продажи за квартал",
  "План на апрель",
  "Обзор конкурентов",
  "Вопросы к встрече",
  "Договор с подрядчиком",
];
const initial = () => ({
  profiles: templates.map(makeProfile),
  project: 0,
  defaultIds: ["p0", "p0", "p0"],
  theme: "light",
  active: 0,
  chats: chats.concat("Планы на выходные", "Обновление сайта").map((title, i) => {
    const p = templates[[1, 2, 4, 0, 2, 0, 3][i]],
      profile = makeProfile(p, templates.indexOf(p));
    return {
      id: i,
      title,
      project: i < 5 ? 0 : i === 5 ? 1 : 2,
      profileId: profile.id,
      items:
        i === 0
          ? [
              { q: "Как изменились продажи в первом квартале?", file: "Продажи.xlsx" },
              {
                p: profile,
                text: "С января по март продажи выросли на 30%. Самый заметный рост пришёлся на март.",
                chart: true,
              },
            ]
          : [
              { q: title },
              {
                p: profile,
                text: [
                  "",
                  "План на апрель готов. Начнём с целей отдела и бюджета на рекламу.",
                  "Собрала список источников. Для сравнения нужны актуальные тарифы.",
                  "Предлагаю начать со сроков и бюджета.",
                  "Сверим сроки и условия приёмки работ.",
                  "Сначала выберем маршрут и время выезда.",
                  "Начнём с проверки сборки и адаптивности.",
                ][i],
              },
            ],
    };
  }),
});
let state = initial();
try {
  state = JSON.parse(localStorage.getItem(key)) || state;
} catch {}
state.profiles.forEach(attachDefaults);
for (const c of state.chats) if (c.temp && !c.temp.plugins) c.temp.plugins = [];
for (const i of [5, 6])
  if (!state.profiles.some((p) => p.id === "p" + i))
    state.profiles.push(makeProfile(templates[i], i));
const persist = () => {
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch {}
};
const chat = () => state.chats.find((c) => c.id === state.active);
const find = (id) => state.profiles.find((p) => p.id === id) || state.profiles[0];
const current = () => chat().temp || find(chat().profileId);
const modes = ["chat", "side", "studio", "team"];
let mode = Math.max(0, modes.indexOf(location.hash.slice(1))),
  studio = mode === 2,
  selected = current().id,
  testing = [],
  filter = 0,
  right = mode === 1 || innerWidth >= 1050,
  rightTab = 0,
  pop = "",
  editor,
  files = [],
  draft = "",
  mini = false,
  zoomed = false,
  left = innerWidth >= 900;
const light = () => state.theme === "light";
const badge = (name, cls = "") => `<span class="badge ${cls}">${esc(name)}</span>`;
const count = (p, k) => names(p, k).length;
const modeNames = ["В чате", "Рядом", "Студия", "Команда"];
let timeout;
function notice(text) {
  clearTimeout(timeout);
  $("toast").textContent = text;
  $("toast").classList.add("visible");
  timeout = setTimeout(() => $("toast").classList.remove("visible"), 3100);
}
function demo() {
  $("demo").classList.toggle("crewDemo", mode === 3);
  $("demo").innerHTML =
    `<div class="brand"><img src="../../../apps/desktop/build/icon.svg" alt="Luna" width="30" height="30"><span>Профили агентов</span><small>Демо</small></div>
  <nav aria-label="Варианты интерфейса" class="modes">${modeNames.map((m, i) => btn("mode", ["chat", "split", "grid", "people"][i], m, "", m, i, `aria-pressed="${mode === i}"`)).join("")}</nav>
  <div class="actions">${ib("zoom", zoomed ? "collapse" : "expand", mode === 3 && innerWidth < 700 ? (teamFit ? "Обычный масштаб" : "Показать всё окно Luna") : zoomed ? "Вписать в окно" : "Развернуть рабочую область")}${ib("reset", "reset", "Сбросить демо")}${btn("help", "help", "Как сравнить", "how")}</div>`;
}
function nav() {
  const list = state.chats.filter(
    (c) =>
      c.project === state.project && (!filter || (c.id === 1 ? 1 : c.id === 2 ? 2 : 0) === filter),
  );
  return `<aside id="left"><div class="mac"><i></i><i></i><i></i>${ib("left", "sidebar", "Скрыть задачи")}</div>
 <div class="leftBody"><nav id="rail" aria-label="Проекты">
 ${[1, 0, 2].map((i) => btn("project", i === 1 ? "personal" : "", ["СВ", "", "МС"][i], "project", projectNames[i], i, `aria-pressed="${i === state.project}"`)).join("")}
 ${btn("project-new", "plus", "", "project new", "Добавить проект")}
 <div class="grow"></div>
 ${ib("studio", "grid", "Профили агентов") + ib("mini", "miniWindow", "Свернуть в маленькую Луну") + ib("theme", light() ? "moon" : "sun", light() ? "Тёмная тема" : "Светлая тема") + ib("settings", "settings", "Настройки профилей")}
 </nav><section class="tasks"><div class="row"><b>${projectNames[state.project]}</b>${ib("defaults", "sliders", "Профиль для новых чатов проекта")}</div>
 ${btn("new", "plus", "Новая задача", "primary wide")}
 <div class="filters">${["Все", "В работе", "Ждут тебя"].map((name, i) => btn("filter", "", name, "", name, i, `aria-pressed="${filter === i}"`)).join("")}</div>
 <div class="tasklist">${teamNavItem()}${list.map((t, i) => `<button data-do="chat" data-v="${t.id}" aria-current="${mode !== 3 && t.id === state.active}" class="task"><i class="dot d${t.id}"></i><span class="truncate">${esc(t.title)}</span><small>${orb((t.temp || find(t.profileId)).art, 19)}${esc((t.temp || find(t.profileId)).name)}<time>${["11:42", "10:16", "Вчера", "Пн", "Пт"][i] || "Пт"}</time></small></button>`).join("") || "<p>Задач пока нет</p>"}</div>
 </section></div></aside>`;
}
function chart() {
  return `<div class="report"><div class="row"><strong>Продажи за квартал</strong><span>млн ₽</span></div>
 <div class="bars">${["Январь", "Февраль", "Март"].map((month, i) => `<div><span>${month}</span><div class="track"><div style="width:${[76.92, 84.61, 100][i]}%"></div></div><b>${["1,20", "1,32", "1,56"][i]}</b></div>`).join("")}</div></div>`;
}
function fileChip(name, remove = "", index = "") {
  return btn(
    remove || "file",
    "table",
    name,
    "file",
    remove ? "Убрать " + name : "Открыть " + name,
    remove ? index : name,
  );
}
function message(m) {
  if (m.change)
    return `<div class="change">${orb(m.p.art, 21)}${esc(m.p.name)} · ${esc(models[m.p.model])}</div>`;
  if (!m.p)
    return `<div class="user">${esc(m.q)}${m.file ? `<div class="files">${fileChip(m.file)}</div>` : ""}</div>`;
  return `<div class="reply"><div class="by">${orb(m.p.art, 33)}<b>${esc(m.p.name)}</b>${ib("copy", "copy", "Копировать ответ", m.text)}</div><div class="answer">${esc(m.text)}${m.chart ? chart() : ""}</div></div>`;
}
function choices(p, action = "pick", profiles = state.profiles) {
  return profiles
    .filter(canLead)
    .map(
      (
        item,
      ) => `<button class="choice" data-do="${action}" data-v="${item.id}" aria-pressed="${p.id === item.id}">
${orb(item.art, 40)}<span><b>${esc(item.name)}</b><small>${esc(item.desc)}</small></span>${p.id === item.id ? icon("check") : ""}</button>`,
    )
    .join("");
}
function selector(p) {
  return `<button data-do="list" class="profileTitle" aria-expanded="${pop === "list"}">${orb(p.art, 52)}<span class="grow"><b>${esc(p.name)}</b><small>${esc(p.desc)}</small></span>${icon("down")}</button>`;
}
function popover() {
  const p = current();
  return `<div class="popover" role="region" aria-label="Выбор профиля">
 <div class="row"><strong>Профиль чата</strong>${ib("dismiss", "close", "Закрыть список")}</div>${choices(p)}
 <div class="row bottom">${btn("create", "plus", "Создать профиль") + btn("edit", "sliders", "Настроить")}</div></div>`;
}
function compose() {
  const p = current();
  return `<div id="compose"><div class="inner">
 ${
   mode === 0
     ? `<div class="row quickTitle"><b>Профиль чата</b>${btn("edit", "sliders", "Настроить", "thin", "Настроить профиль")}</div>
 <div class="quick">${state.profiles
   .filter(canLead)
   .map(
     (o) =>
       `<button data-do="pick" class="tab" title="${esc(o.desc)}" data-v="${o.id}" aria-pressed="${o.id === p.id}">${orb(o.art, 30)}<span>${esc(o.name)}</span></button>`,
   )
   .join("")}${ib("create", "plus", "Создать профиль")}</div>`
     : ""
 }
 <div class="box">${files.length ? `<div class="files">${files.map((n, i) => fileChip(n, "unfile", i)).join("")}</div>` : ""}
 <textarea id="prompt" rows="1" placeholder="${esc(questions[p.role])}…" aria-label="Сообщение для агента">${esc(draft)}</textarea>
 <div class="row tools">${ib("upload", "plus", "Прикрепить файл")}
 ${mode !== 0 ? `<button data-do="list" class="thin truncate">${orb(p.art, 24)}${esc(p.name)}${icon("down")}</button>` : ""}
 ${btn("permissions", "shield", access[p.level], "thin protect level" + p.level, "Доступ · " + access[p.level])}
 <div class="grow"></div>${btn("model", "", models[p.model], "thin model", "Модель · " + models[p.model])}${btn("send", "send", "", "primary square send", "Отправить")}
 </div></div>
 ${pop === "list" && !(mode === 1 && right) ? popover() : ""}
 </div></div>`;
}
function center() {
  const p = current();
  return `<main id="chat">
 <div class="topbar">${!left ? ib("left", "sidebar", "Показать задачи") : ""}<span class="truncate">${esc(chat().title)}</span><div class="grow"></div>
 ${mode === 2 ? btn("studio", "grid", "Студия", "thin") : ""}${ib("help", "help", "Как сравнить профили") + ib("theme", light() ? "moon" : "sun", "Сменить тему") + ib("right", "split", right ? "Скрыть правую панель" : "Показать правую панель")}</div>
 <div class="feed"><div class="inner" role="log">${chat().items.length ? chat().items.map(message).join("") : `<div class="welcome">${orb(p.art, 88)}<h2>${esc(p.name)}</h2><p>${esc(p.desc)}</p>${btn("suggest", "", "Попробовать пример", "soft")}</div>`}</div></div>
 ${compose()}</main>`;
}

function options(list, chosen) {
  return list
    .map((v, i) => `<option value="${i}" ${chosen === i ? "selected" : ""}>${esc(v)}</option>`)
    .join("");
}
function controls(p) {
  return `<div class="pair">${[
    ["Модель", "model", models],
    ["Доступ", "level", access],
  ]
    .map(
      ([name, key, list]) =>
        `<label>${name}<select data-key="${key}">${options(list, p[key])}</select></label>`,
    )
    .join("")}</div>
 <label>Инструкции<textarea rows="4" maxlength="2000" data-key="prompt">${esc(p.prompt)}</textarea></label>
 <div class="groups">${packControls(p)}${groups
   .map(
     (
       [name, items],
       k,
     ) => `<details ${k === 0 ? "open" : ""}><summary>${icon(["sliders", "book", "plug"][k])}${name}<span class="grow"></span><small id="cnt${k}">${count(p, k)} из ${items.length}</small>${icon("down")}</summary>
 ${items.map((n) => capabilityInput(p, n)).join("")}</details>`,
   )
   .join("")}</div>`;
}
function summary(p) {
  return `<dl><dt>Модель</dt><dd>${models[p.model]}</dd><dt>Доступ</dt><dd class="level${p.level}">${access[p.level]}</dd>
 ${groups.map(([n], k) => `<dt>${n}</dt><dd>${k === 2 ? connections(p) : names(p, k).join(" · ") || "Нет"}</dd>`).join("")}<dt>Плагины</dt><dd>${
   activePacks(p)
     .map((a) => a.name)
     .join(" · ") || "Нет"
 }</dd></dl>`;
}
function sidebar() {
  const p = current(),
    agents = [
      ...new Map(
        [
          ...chat()
            .items.filter((i) => i.p)
            .map((i) => i.p),
          p,
        ].map((i) => [i.id, i]),
      ).values(),
    ];
  return mode === 1
    ? `<aside id="right" class="custom">
 <div class="topbar">${icon("sliders")}Профиль чата<div class="grow"></div>${ib("defaults", "pin", "Профиль для новых задач") + ib("right", "close", "Скрыть настройки")}</div>
 <div class="scroll">${selector(p)}${pop === "list" ? popover() : ""}
 <div class="row sub"><small id="scope">${chat().temp ? "Изменён в этом чате" : "Изменения только для этого чата"}</small>${ib("revert", "reset", "Вернуть настройки профиля")}</div>
 ${controls(p)}</div><div class="foot">${btn("create", "plus", "Новый") + btn("duplicate", "copy", "Сохранить как…", "primary")}</div></aside>`
    : `<aside id="right"><div class="tabs">${["О задаче", "Агенты", "Изменения"].map((t, i) => btn("rt", "", t, "", t, i, `aria-pressed="${i === rightTab}"`)).join("")}${btn("right", "close", "", "dismissRight", "Скрыть панель")}</div>
 <div class="scroll">${
   rightTab === 0
     ? `<div class="row"><b>Профиль чата</b>${ib("edit", "sliders", "Настроить профиль")}</div>${selector(p)}${summary(p)}
 <hr><div class="row"><b>Материалы</b>${icon("paperclip")}</div>
 ${
   chat()
     .items.filter((m) => m.file)
     .map((m) => fileChip(m.file))
     .join("") || "<p>Файлов пока нет</p>"
 }`
     : rightTab === 1
       ? `<h3>Участники чата</h3>${choices(p, "pick", agents)}<hr>${btn("studio", "grid", "Все профили", "soft wide")}`
       : "<h3>Изменения</h3><p>Файлы проекта не менялись.</p>"
 }</div></aside>`;
}
function library() {
  return `<main id="studio"><div class="topbar">${!left ? ib("left", "sidebar", "Показать задачи") : ""}${btn("back", "back", "К чату")}<div class="grow"></div>${ib("theme", light() ? "moon" : "sun", "Сменить тему") + ib("help", "help", "Как сравнить")}</div>
 <div class="workspace"><section class="catalog scroll">
 <div class="row"><h1>Студия агентов</h1>${ib("import", "upload", "Импортировать профиль JSON") + btn("create", "plus", "Создать", "primary")}</div>
 <p>Выберите профиль, чтобы настроить его или попробовать в диалоге.</p>
 <div class="grid">${state.profiles
   .map(
     (
       a,
     ) => `<button class="tile" data-do="select" data-v="${a.id}" aria-pressed="${selected === a.id}" style="--tint:${["#739eff", "#17bca5", "#fb8f44", "#9d76f6", "#8fc642", "#ff76ac"][a.art]}">
 <span class="tileHead"><span class="cosmos">${orb(a.art, 58)}</span>
 ${a.id === state.defaultIds[state.project] ? '<span class="pinned" title="По умолчанию для проекта">' + icon("pin") + "</span>" : ""}
 <span><b>${esc(a.name)}</b><small>${esc(a.desc)}</small></span></span>${overview(a)}</button>`,
   )
   .join("")}
 <button data-do="create" class="tile blank">${icon("plus")}Свой профиль</button></div></section>
 ${trialPanel()}</div></main>`;
}
function trialPanel() {
  const p = find(selected);
  return `<section id="try"><div class="scroll"><div class="row intro">${orb(p.art, 52)}<h2>${esc(p.name)}</h2><div class="grow"></div>${ib("duplicate", "copy", "Дублировать") + ib("export", "download", "Экспортировать JSON") + ib("edit", "edit", "Редактировать профиль")}</div>
 <div class="labels">${badge(usageLabels[usage(p)])}${badge(models[p.model]) + badge(access[p.level])}</div>
 <p>${esc(p.prompt)}</p>
 <div class="row packActions"><b>Расширения</b>${btn("packs", "package", "Плагины", "thin")}</div>
 ${sources(p)}
 ${available(p, 10) && !state.libraryReady ? btn("connect", "plug", "Настроить базу знаний", "soft wide") : ""}
 <details><summary>${icon("sliders")}Инструменты · ${count(p, 0)}<div class="grow"></div>${icon("down")}</summary><p>${names(p, 0).join(" · ") || "Нет"}</p></details>
 <div class="row trial"><b>Пробный диалог</b>${testing.length ? ib("wipe", "reset", "Очистить диалог") : badge("Демо")}</div>
 <div id="trial">${testing.length ? testing.map(message).join("") : `<p>Пример по данным из «Продажи.xlsx»</p>${btn("trial", "play", questions[p.role], "example")}`}</div>
 <form id="test"><input aria-label="Пробный запрос" placeholder="Спросить агента…" maxlength="500"><button class="square" aria-label="Проверить">${icon("send")}</button></form></div>
 <div class="foot">${canLead(p) ? ib("pin", "pin", "Назначить для новых задач") + btn("crew-studio", "people", "Команда", "soft", "Настроить команду этого профиля", p.id) + btn("apply", "check", "В чат", "primary grow", "Использовать в чате") : btn("crew-invite", "people", "Позвать в команду", "primary grow", "Добавить в команду Luna", p.id)}</div></section>`;
}
let teamFit = false;
const narrow = () => innerWidth < 700 && !(mode === 3 && teamFit);
function fit() {
  const z = !narrow() && !zoomed ? Math.min(1, innerWidth / 1210) : 1;
  const box = $("app");
  box.style.zoom = z;
  box.style.height = (innerHeight - $("demo").offsetHeight) / z + "px";
  box.classList.toggle("compact", innerWidth / z < 1030);
  box.classList.toggle("phone", narrow());
}
function render(bottom = false) {
  const prevPanel = document.querySelector("#right .scroll");
  const panelY = prevPanel?.scrollTop || 0;
  const prev = document.querySelector(".feed")?.scrollTop || 0;
  document.documentElement.dataset.theme = state.theme;
  demo();
  $("app").innerHTML = mini
    ? `<button id="mini" data-do="mini">${orb(0, 95)}Развернуть Luna</button>`
    : `${left ? nav() : ""}${mode === 3 ? teamView() : studio ? library() : center() + (right ? sidebar() : "")}`;
  fit();
  const feed = document.querySelector(".feed");
  const newPanel = document.querySelector("#right .scroll");
  if (newPanel && prevPanel?.className === newPanel.className && !pop && !bottom)
    newPanel.scrollTop = panelY;
  if (feed) feed.scrollTop = bottom && (mode !== 3 || team.run) ? feed.scrollHeight : prev;
  if (mode === 3 && !mini) teamMounted();
  if (mode === 0)
    document
      .querySelector(".quick [aria-pressed=true]")
      ?.scrollIntoView({ inline: "nearest", block: "nearest" });
  persist();
}
function dialog(title, body, foot = "") {
  const el = $("modal");
  el.innerHTML = `<div class="topbar"><h2>${esc(title)}</h2>${ib("close", "close", "Закрыть")}</div><div class="scroll">${body}</div>${foot ? `<div class="foot">${foot}</div>` : ""}`;
  if (!el.open) el.showModal();
  el.querySelector(".scroll").scrollTop = 0;
}
function edit(p, create = false) {
  editor = clone(p);
  const isNew = create || /^p\d$/.test(p.id);
  if (isNew) {
    editor.id = uid();
    if (p.id) editor.name = (p.name + " · копия").slice(0, 32);
  }
  dialog(
    isNew ? (p.id ? "Копия · " + p.name : "Новый профиль") : "Изменить профиль",
    `<div class="avatars">${art.map((_, i) => `<button data-do="art" data-v="${i}" aria-label="Аватар ${i + 1}" aria-pressed="${editor.art === i}">${orb(i, 44)}</button>`).join("")}</div>
 <label>Название<input data-key="name" maxlength="32" value="${esc(editor.name)}" placeholder="Например, Финансист"></label>
 <label>Короткое описание<input data-key="desc" maxlength="85" value="${esc(editor.desc)}"></label>
 <label>Как использовать профиль<select id="usage">${options(usageLabels, usage(editor))}</select></label>
 <label>Роль для пробного диалога<select data-key="role">${options(
   templates.map((t) => t[0]),
   editor.role,
 )}</select></label>
 ${controls(editor)}
 <label class="toggle">По умолчанию в проекте «${projectNames[state.project]}»<input type="checkbox" id="default" ${state.defaultIds[state.project] === editor.id ? "checked" : ""}></label>
 <p>${isNew && p.id ? "Оригинал сохранится. " : ""}Настройки демо останутся в этом браузере.</p>`,
    (!isNew ? ib("remove", "trash", "Удалить профиль") : "") +
      ib("export", "download", "Скачать настройки JSON") +
      `<div class="grow"></div>` +
      btn("close", "", "Отмена") +
      btn("save", "check", studio ? "Сохранить" : "Применить", "primary"),
  );
  const usageChanged = () => {
    $("default").disabled = $("usage").value === "1";
    if ($("default").disabled) $("default").checked = false;
  };
  $("usage").onchange = usageChanged;
  usageChanged();
  $("modal").querySelector("input").select();
}
function save() {
  if (!editor.name.trim()) {
    const field = $("modal").querySelector("input");
    field.setCustomValidity("Укажите название");
    field.reportValidity();
    return;
  }
  editor.usage = +$("usage").value;
  if (!canLead(editor) && $("default").checked) {
    $("default").checked = false;
  }
  editor.name = editor.name.trim();
  const i = state.profiles.findIndex((p) => p.id === editor.id);
  if (i >= 0) state.profiles[i] = editor;
  else state.profiles.push(editor);
  if ($("default").checked) state.defaultIds[state.project] = editor.id;
  else if (state.defaultIds[state.project] === editor.id) state.defaultIds[state.project] = "p0";
  if (!canLead(editor)) {
    state.defaultIds = state.defaultIds.map((id) => (id === editor.id ? "p0" : id));
    for (const c of state.chats)
      if (c.profileId === editor.id) {
        delete c.temp;
        c.profileId = "p0";
      }
    if (!studio) {
      studio = true;
      mode = 2;
      location.hash = "studio";
    }
  }
  $("modal").close();
  if (studio) {
    selected = editor.id;
    testing = [];
    render();
    document.querySelector(".tile[aria-pressed=true]")?.scrollIntoView({ block: "nearest" });
  } else pick(editor.id);
  notice(studio ? "Профиль сохранён" : "Профиль применён к чату");
}
function pick(id) {
  const p = find(id);
  if (chat().items.at(-1)?.change) chat().items.pop();
  if (chat().items.length && chat().items.at(-1)?.p?.id !== id)
    chat().items.push({ change: true, p: clone(p) });
  chat().profileId = id;
  delete chat().temp;
  pop = "";
  studio = false;
  left = left && !narrow();
  if ($("app").classList.contains("compact") && mode !== 1) right = false;
  render(true);
}
function trial(q) {
  const p = find(selected);
  testing.push({ q: q || questions[p.role] }, { p, text: replies[p.role] });
  $("try").outerHTML = trialPanel();
  $("test").scrollIntoView({ block: "nearest" });
  $("test").elements[0].focus({ preventScroll: true });
}
function temporary() {
  return (chat().temp ??= clone(find(chat().profileId)));
}
function send() {
  const p = current(),
    q = draft.trim() || (!files.length ? questions[p.role] : "Посмотри вложения");
  chat().items.push(
    { q, file: files.join(", ") },
    { p: clone(p), text: replies[p.role], chart: p.role === 1 },
  );
  if (chat().title === "Новая задача") chat().title = q.slice(0, 32);
  draft = "";
  files = [];
  pop = "";
  render(true);
  $("prompt").focus();
}
function go(i) {
  if (mode !== i) teamFit = false;
  mode = i;
  zoomed = false;
  location.hash = modes[i];
  studio = i === 2;
  mini = false;
  pop = "";
  rightTab = 0;
  left = !narrow();
  right = left || mode === 1;
  selected = current().id;
  testing = [];
  render(true);
}
function openChat(c) {
  if (mode === 3) {
    mode = 0;
    location.hash = modes[mode];
    right = !narrow();
  }
  chat().draft = draft;
  chat().files = files;
  state.active = c.id;
  draft = c.draft || "";
  files = c.files || [];
  filter = 0;
  studio = false;
  pop = "";
  if ($("app").classList.contains("compact")) right = left = false;
  render(true);
}
function newChat() {
  const c = {
    id: state.chats.length,
    title: "Новая задача",
    items: [],
    project: state.project,
    profileId: state.defaultIds[state.project],
  };
  state.chats.unshift(c);
  openChat(c);
  $("prompt").focus();
}

document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "prompt") {
    draft = el.value;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
    return;
  }
  if (!el.matches("[data-key],[data-cap],[data-pack]")) return;
  const local = !!el.closest("dialog"),
    p = local ? editor : temporary();
  const k = el.dataset.key;
  if (el.dataset.pack) {
    const id = el.dataset.pack;
    p.plugins = p.plugins.filter((x) => x !== id);
    if (el.checked) p.plugins.push(id);
    const area = el.closest(".groups");
    area.querySelector(".packGroup small").textContent =
      activePacks(p).length + " из " + packs.length;
    for (const [g, [, items]] of groups.entries()) {
      area.querySelector("#cnt" + g).textContent = count(p, g) + " из " + items.length;
      for (const name of items) {
        const n = capabilities.indexOf(name);
        area.querySelector('[data-cap="' + n + '"]').closest("label").outerHTML = capabilityInput(
          p,
          name,
        );
      }
    }
  } else if (k) {
    el.setCustomValidity("");
    p[k] = el.tagName === "SELECT" ? +el.value : el.value;
  } else {
    const i = +el.dataset.cap;
    p.caps = p.caps.filter((c) => c !== i);
    p.excluded = (p.excluded || []).filter((n) => n !== i);
    if (fromPack(p, i).length) {
      if (!el.checked) p.excluded.push(i);
      el.closest("label").querySelector("small").textContent =
        "Из плагина «" +
        fromPack(p, i)
          .map((a) => a.name)
          .join(", ") +
        "»";
    } else if (el.checked) p.caps.push(i);
    const g = groups.findIndex(([, items]) => items.includes(capabilities[i]));
    el.closest("details").querySelector("small").textContent =
      count(p, g) + " из " + groups[g][1].length;
  }
  if (!local) {
    $("scope").textContent = "Изменён в этом чате";
    document.querySelector(".model").textContent = models[p.model];
    const b = document.querySelector(".protect");
    b.innerHTML = icon("shield") + access[p.level];
    b.className = "thin protect level" + p.level;
    for (const [node, n] of [
      [b, access[p.level]],
      [document.querySelector(".model"), models[p.model]],
    ]) {
      node.title = n;
      node.setAttribute("aria-label", n);
    }
    persist();
  }
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "team-chat") return sendMember();
  trial(e.target.elements[0].value.trim());
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    mode === 3 &&
    !$("modal").open &&
    !mini &&
    (team.member || team.mentions)
  ) {
    teamAction("overview");
    return;
  }
  if (e.key === "Escape" && !$("modal").open) {
    if (pop) pop = "";
    else if (mini) mini = false;
    else if (narrow()) left = right = false;
    else if (studio) studio = false;
    render();
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.target.id === "prompt") {
    e.preventDefault();
    send();
  }
});
$("upload").onchange = (e) => {
  files.push(...Array.from(e.target.files, (f) => f.name));
  e.target.value = "";
  render();
};
$("import").onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    if (f.size > 32000) throw Error();
    const v = JSON.parse(await f.text());
    const valid = (n, max) => Number.isInteger(n) && n >= 0 && n < max;
    if (
      !v.name ||
      !["name", "desc", "prompt"].every((k) => typeof v[k] === "string") ||
      !Array.isArray(v.caps) ||
      !valid(v.model, models.length) ||
      !valid(v.role, templates.length) ||
      !valid(v.art, art.length)
    )
      throw Error();
    edit(
      {
        name: v.name.slice(0, 32),
        desc: v.desc.slice(0, 85),
        prompt: v.prompt.slice(0, 2000),
        model: v.model,
        level: 0,
        usage: valid(v.usage, 3) ? v.usage : 2,
        role: v.role,
        art: v.art,
        excluded: Array.isArray(v.excluded)
          ? [...new Set(v.excluded.filter((i) => valid(i, capabilities.length)))]
          : [],
        plugins: packs
          .filter((a) => Array.isArray(v.plugins) && v.plugins.includes(a.id))
          .map((a) => a.id),
        caps: [...new Set(v.caps.filter((i) => valid(i, capabilities.length)))],
      },
      true,
    );
  } catch {
    dialog("Не удалось прочитать профиль", "Выберите JSON, который был сохранён в студии Luna.");
  }
};
function help() {
  dialog(
    "Как сравнить варианты",
    `<p>Попробуйте в каждом варианте одну задачу. Переключитесь с «Аналитика» на «Автора» и попросите написать команде об итогах квартала.</p>
 <h3>Команда</h3>Настройте состав, запустите демо и откройте карточку исполнителя. Отправьте уточнение, поставьте работу на паузу или ускорьте её. В ручном режиме выберите исполнителей через @. Время и расходы условные.
 <h3>В чате</h3>Нажмите на планету над полем ввода. История чата и набранный текст сохранятся.
 <h3>Рядом</h3>Выберите профиль справа. Измените модель, инструкции или доступ для одного чата. Кнопка «Сохранить как…» создаст отдельный профиль.
 <h3>Студия</h3>Выберите агента, отправьте пробный запрос и нажмите «Использовать в чате». Булавка задаёт профиль для новых задач проекта.
 <hr><p>Это автономный макет. Ответы заранее написаны для каждой роли. Инструкции, настройки прав, модели и подключения показаны для примера. Содержимое вложений не читается. Изменения сохраняются в этом браузере до сброса демо.</p>
 <p>Источники идей · <a href="https://opencode.ai/docs/agents/" target="_blank" rel="noreferrer">OpenCode</a> · <a href="https://code.claude.com/docs/en/sub-agents" target="_blank" rel="noreferrer">Claude Code</a> · <a href="https://docs.openwebui.com/features/workspace/models/" target="_blank" rel="noreferrer">Open WebUI</a></p>`,
  );
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-do]"),
    a = b?.dataset.do,
    v = b?.dataset.v,
    i = +v;
  if (pop && a !== "list" && !e.target.closest(".popover")) {
    pop = "";
    document.querySelector(".popover")?.remove();
    document.querySelector(".profileTitle")?.setAttribute("aria-expanded", "false");
  }
  if (!b) return;
  const p = studio ? find(selected) : current(),
    modal = $("modal");
  if (a?.startsWith("crew-")) return teamAction(a.slice(5), v, b);
  switch (a) {
    case "mode":
      return go(i);
    case "studio":
      return go(2);
    case "back":
      studio = false;
      break;
    case "help":
      return help();
    case "close":
      modal.close();
      return;
    case "theme":
      state.theme = light() ? "dark" : "light";
      break;
    case "zoom":
      if (mode === 3 && innerWidth < 700) {
        teamFit = !teamFit;
        left = right = teamFit;
        zoomed = false;
        break;
      }
      zoomed = !zoomed;
      if (zoomed) left = right = false;
      else if (!narrow()) left = right = true;
      break;
    case "mini":
      mini = !mini;
      break;
    case "left":
      left = !left;
      if (left && $("app").classList.contains("compact")) right = false;
      break;
    case "right":
      right = !right;
      if (right && $("app").classList.contains("compact")) left = false;
      break;
    case "rt":
      rightTab = i;
      break;
    case "filter":
      filter = i;
      break;
    case "new":
      return newChat();
    case "chat":
      return openChat(state.chats.find((c) => c.id === i));
    case "project":
      modal.close();
      state.project = i;
      return openChat(state.chats.find((c) => c.project === i));
    case "project-new":
      return dialog(
        "Выберите проект для примера",
        projectNames.map((n, j) => btn("project", "folder", n, "wide", n, j)).join(""),
      );
    case "reset":
      return dialog(
        "Сбросить демо?",
        "Пробные сообщения, изменения и созданные профили будут удалены из макета.",
        btn("close", "", "Отмена") + btn("confirm-reset", "reset", "Сбросить", "primary"),
      );
    case "confirm-reset":
      $("toast").classList.remove("visible");
      modal.close();
      teamReset();
      state = initial();
      draft = "";
      files = [];
      filter = 0;
      zoomed = false;
      return go(mode);
    case "list":
      if (right && mode !== 1 && $("app").classList.contains("compact")) right = false;
      pop = pop ? "" : "list";
      break;
    case "dismiss":
      pop = "";
      break;
    case "defaults":
    case "settings":
      return dialog(
        "Новые чаты · " + projectNames[state.project],
        "<p>Какой профиль выбирать для новых задач? Текущие чаты сохранят свои настройки.</p>" +
          choices(find(state.defaultIds[state.project]), "default"),
      );
    case "default":
      state.defaultIds[state.project] = v;
      modal.close();
      notice("Профиль для новых задач · " + find(v).name);
      break;
    case "pin":
      state.defaultIds[state.project] = p.id === state.defaultIds[state.project] ? "p0" : p.id;
      notice("Для новых задач · " + find(state.defaultIds[state.project]).name);
      break;
    case "model":
    case "permissions": {
      const list = a === "model" ? models : access,
        k = a === "model" ? "model" : "level";
      return dialog(
        a === "model" ? "Модель для этого чата" : "Доступ в этом чате",
        list
          .map((n, j) =>
            btn(k === "model" ? "model-choice" : k, p[k] === j ? "check" : "", n, "wide", n, j),
          )
          .join(""),
      );
    }
    case "level":
    case "model-choice":
      temporary()[a === "level" ? "level" : "model"] = i;
      modal.close();
      break;
    case "revert":
      delete chat().temp;
      notice("Исходные настройки восстановлены");
      break;
    case "pick":
      return pick(v);
    case "send":
    case "suggest":
      return send();
    case "upload":
      return $("upload").click();
    case "unfile":
      files.splice(i, 1);
      break;
    case "file":
      return dialog(
        v,
        v === "Продажи.xlsx"
          ? chart()
          : "Пример вложения. Содержимое файла осталось на устройстве.",
      );
    case "copy":
      try {
        await navigator.clipboard.writeText(v);
        notice("Ответ скопирован");
      } catch {
        notice("Копирование недоступно");
      }
      return;
    case "select":
      selected = v;
      testing = [];
      document
        .querySelectorAll(".tile[data-v]")
        .forEach((el) => el.setAttribute("aria-pressed", el.dataset.v === v));
      $("try").outerHTML = trialPanel();
      if (narrow()) $("try").scrollIntoView({ block: "start" });
      return;
    case "packs": {
      edit(p);
      const panel = modal.querySelector(".packGroup");
      panel.open = true;
      panel.querySelector("summary").focus({ preventScroll: true });
      panel.scrollIntoView({ block: "start" });
      return;
    }
    case "connect":
      return dialog(
        "База знаний",
        `<p>В демо сервер подключается к локальной коллекции примеров. Настройка будет общей для профилей, в которых выбрана «База знаний».</p><p>Сеть и ваши файлы не используются.</p>`,
        btn("close", "", "Отмена") + btn("connect-demo", "plug", "Подключить в демо", "primary"),
      );
    case "connect-demo":
      state.libraryReady = true;
      modal.close();
      render();
      if (narrow()) $("try").scrollIntoView();
      notice("База знаний подключена в демо");
      return;
    case "trial":
      return trial("");
    case "wipe":
      testing = [];
      break;
    case "apply":
      return pick(selected);
    case "duplicate":
      return edit(p, true);
    case "edit":
      pop = "";
      document.querySelector(".popover")?.remove();
      return edit(p);
    case "create":
      pop = "";
      document.querySelector(".popover")?.remove();
      return edit({ ...clone(p), id: "", name: "", desc: "", prompt: "", level: 0, art: 5 }, true);
    case "art":
      editor.art = i;
      modal
        .querySelectorAll(".avatars button")
        .forEach((el) => el.setAttribute("aria-pressed", el === b));
      return;
    case "save":
      return save();
    case "remove":
      return dialog(
        "Удалить профиль?",
        "В чатах с этим профилем будет выбрана Luna. История останется.",
        btn("close", "", "Отмена") + btn("confirm-remove", "trash", "Удалить", "danger"),
      );
    case "confirm-remove": {
      const id = editor.id;
      state.profiles = state.profiles.filter((a) => a.id !== id);
      state.defaultIds = state.defaultIds.map((a) => (a === id ? "p0" : a));
      state.chats.forEach((c) => {
        if (c.profileId === id) {
          c.profileId = "p0";
          delete c.temp;
        }
      });
      selected = "p0";
      testing = [];
      modal.close();
      break;
    }
    case "import":
      return $("import").click();
    case "export": {
      const { id, ...data } = modal.open ? editor : p;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      link.download = "Luna-" + data.name + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 2000);
      return;
    }
  }
  render(a === "back");
});
window.onhashchange = () => {
  const i = modes.indexOf(location.hash.slice(1));
  if (i >= 0 && mode !== i) go(i);
};
window.onresize = () => {
  if (narrow() !== $("app").classList.contains("phone")) {
    left = !narrow();
    right = left || mode === 1;
    render();
  } else fit();
};
left = !narrow();
right = left || mode === 1;
render(true);
