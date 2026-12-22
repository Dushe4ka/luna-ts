const $ = (s) => document.querySelector(s);
const sheet = $("#sheet"),
  query = $("#query");
const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const categories = ["Данные", "Документы", "Разработка", "Организация", "Сети"];
const types = ["Все", "Плагины", "Навыки", "MCP", "Профили", "Команды"];
const kind = ["", "Плагин", "Навык", "MCP", "Профиль", "Команда"];
const profiles = ["Основной", "Аналитик", "Разработчик", "Ревьюер"];
const scopes = ["Проект «Север»", "Все проекты"];
const list = [
  [
    "analytics",
    "Аналитика таблиц",
    1,
    0,
    "Сравните Excel и CSV, найдите расхождения и соберите отчёт с графиками.",
    "bars",
    "#649ff8",
    "#4743da",
    "Сравни выручку за март и апрель по отделам.",
    "В апреле выручка выросла на 12%. Самый большой рост у отдела продаж.",
    "/отчёт",
    "Продажи.xlsx",
    "sky",
  ],
  [
    "pdf",
    "PDF и сканы",
    1,
    1,
    "Извлекайте текст и таблицы из PDF, даже если страницы отсканированы.",
    "journal",
    "#ff827a",
    "#df2b45",
    "Найди сроки оплаты в договоре.",
    "Срок оплаты составляет 10 рабочих дней с даты приёмки. См. страницу 3.",
    "/извлечь",
    "Договор.pdf",
    "pdf",
  ],
  [
    "review",
    "Ревью кода",
    4,
    2,
    "Проверьте изменения перед коммитом и найдите ошибки с примерами исправлений.",
    "code",
    "#495274",
    "#14172e",
    "Проверь изменения в расчёте скидок.",
    "В расчёте не учтена нулевая цена. Добавьте отдельную проверку до деления.",
  ],
  [
    "notes",
    "Протокол встречи",
    2,
    3,
    "Превратите расшифровку встречи в список решений, задач и сроков.",
    "tasks",
    "#ba89fb",
    "#7248d9",
    "Собери решения и задачи из заметок.",
    "Команда согласовала макет. Анна подготовит материалы к пятнице.",
  ],
  [
    "excel",
    "Excel и CSV",
    3,
    0,
    "Читайте листы и выбирайте нужные строки из больших таблиц.",
    "table",
    "#45c692",
    "#067159",
    "Покажи суммы по отделам.",
    "Продажи — 240 000 ₽. Сервис — 96 000 ₽.",
    "",
    "Выручка.xlsx",
  ],
  [
    "wire",
    "Wireshark",
    3,
    4,
    "Разберите файл захвата и получите сводку по сетевым протоколам.",
    "plug",
    "#51bcff",
    "#175cc9",
    "Покажи распределение пакетов по протоколам.",
    "Из 1 000 пакетов в записи 670 относятся к TCP, остальные к UDP.",
    "",
    "Замер.pcapng",
    "fin",
  ],
  [
    "docs",
    "Редактор текста",
    2,
    1,
    "Сократите длинный документ и сохраните исходный смысл и термины.",
    "pen",
    "#ffb245",
    "#dc6a12",
    "Сделай формулировку короче.",
    "Отчёт готов. Можно передать его на согласование.",
  ],
  [
    "db",
    "SQLite",
    3,
    0,
    "Задавайте вопросы локальной базе данных в режиме чтения.",
    "memory",
    "#659dfb",
    "#304cb8",
    "Сколько заказов поступило в мае?",
    "В мае поступило 146 заказов, 12 из них оформлены в выходные.",
  ],
  [
    "brief",
    "Краткая сводка",
    5,
    3,
    "Соберите основные выводы из текущего чата одной командой.",
    "fast",
    "#e079bf",
    "#ab378f",
    "/сводка",
    "Согласовали сроки. Осталось сверить итоговые суммы и отправить отчёт.",
    "/сводка",
  ],
  [
    "dev",
    "Документация API",
    1,
    2,
    "Соберите описание методов и примеры запросов из файлов проекта.",
    "book",
    "#56bdbc",
    "#06697b",
    "Какие методы доступны для отчётов?",
    "В примере есть два метода для списка отчётов и просмотра одного отчёта.",
    "/api",
  ],
  [
    "dup",
    "Поиск дублей",
    2,
    0,
    "Сопоставьте похожие строки и проверьте повторяющиеся записи.",
    "copy",
    "#cc86d3",
    "#704cb6",
    "Проверь таблицу клиентов на повторы.",
    "Две пары строк содержат одинаковые номера договоров.",
  ],
  [
    "logs",
    "Чтение логов",
    2,
    2,
    "Найдите причину сбоя в журнале событий и выстройте хронологию.",
    "history",
    "#8995b0",
    "#394967",
    "Когда прервалась загрузка?",
    "В 09:42 сервер перестал отвечать. В 09:44 загрузка продолжилась.",
  ],
].map(([id, name, type, cat, desc, ic, a, b, q, answer, cmd, file, shape]) => ({
  id,
  name,
  type,
  cat,
  desc,
  ic,
  a,
  b,
  q,
  answer,
  cmd,
  file,
  shape,
  source: "Luna",
  version: id === "notes" ? "1.2.0" : "1.0.0",
}));
const sample = {
  local: true,
  ...list[3],
  id: "local",
  name: "Сверка договоров",
  source: "Из файла",
  version: "1.1.0",
  type: 1,
  cat: 1,
  desc: "Сравните две версии договора и соберите таблицу отличий.",
  cmd: "/сверить",
  file: "Договор.docx",
  q: "Найди отличия в сроках поставки.",
  answer: "В новой версии срок поставки увеличен с 5 до 7 дней.",
};
const initial = () => ({
  notes: { profile: 0, scope: 0, on: true, v: "1.1.0" },
  excel: { profile: 1, scope: 0, on: true, v: "1.0.0" },
  review: { profile: 2, scope: 1, on: true, v: "1.0.0" },
});
let installs = initial(),
  stars = new Set(["notes", "db"]),
  page = "all",
  tab = 0,
  only = false,
  tshark = false,
  active,
  timer;
const btn = (a, txt, ic = "", cl = "", more = "") =>
  '<button type="button" data-act="' +
  a +
  '" class="' +
  cl +
  '" ' +
  more +
  ">" +
  (ic ? icon(ic) : "") +
  txt +
  "</button>";
const ib = (a, ic, tip, cl = "", more = "") =>
  btn(a, "", ic, "icon " + cl, 'aria-label="' + esc(tip) + '" title="' + esc(tip) + '" ' + more);
const get = (id) => list.find((p) => p.id === id);
const ready = (p) => p.id !== "wire" || tshark;
const update = (p) => installs[p.id] && installs[p.id].v !== p.version;
const meta = (t) => '<span class="meta">' + t + "</span>";
const tip = (s, ic = "info", cl = "") =>
  '<div class="tip ' + cl + '">' + icon(ic) + "<span>" + s + "</span></div>";
const row = (ic, title, info = "", type = "") =>
  '<div class="line">' +
  icon(ic) +
  "<div><strong>" +
  title +
  "</strong>" +
  (info ? "<small>" + info + "</small>" : "") +
  "</div>" +
  (type ? meta(type) : "") +
  "</div>";
function mark(p) {
  let art = icon(p.ic);
  if (p.shape === "pdf")
    art =
      '<svg viewBox="0 0 40 40" fill="none" stroke="white" stroke-width="1.9"><path d="M13 5h10l7 7v20a2 2 0 0 1-2 2H13a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M22 5v8h8"/><path d="M16 28c8-8 6-17 3-12s9 12 7 8-14 2-10 4Z" stroke-linejoin="round"/></svg>';
  if (p.shape === "fin")
    art =
      '<svg viewBox="0 0 40 40"><path fill="#fff" d="M3 29Q14 9 33 6Q23 20 29 29Z"/><path fill="#b0efff" d="M6 32h29Q24 37 6 32Z"/></svg>';
  return '<span class="mark" style="--a:' + p.a + ";--b:" + p.b + '">' + art + "</span>";
}
function toast(s) {
  clearTimeout(timer);
  $("#notice").textContent = s;
  timer = setTimeout(() => ($("#notice").textContent = ""), 3000);
}
function nav() {
  const item = (id, t, i, n) =>
    btn(
      "page:" + id,
      t + (n ? '<span class="count">' + n + "</span>" : ""),
      i,
      page === id ? "selected" : "",
      page === id ? 'aria-current="page"' : "",
    );
  $("#side").innerHTML =
    '<div class="brand"><img src="../../../apps/desktop/build/icon.svg" alt="">Luna</div>' +
    item("all", "Обзор", "grid") +
    item("mine", "Установленные", "package", Object.keys(installs).length) +
    item("stars", "Избранное", "star", stars.size) +
    item("updates", "Обновления", "history", list.filter(update).length) +
    '<div class="group">По задачам</div>' +
    categories
      .map((n, i) => item(String(i), n, ["bars", "journal", "code", "tasks", "plug"][i]))
      .join("") +
    '<div class="spacer"></div><hr>' +
    btn("help", "Как это работает", "help") +
    btn("reset", "Сбросить демо", "reset") +
    '<div class="project">' +
    icon("folder") +
    "<div><b>Проект «Север»</b><small>Демо · без интернета</small></div></div>";
}
function tile(p) {
  const s = installs[p.id],
    f = stars.has(p.id);
  const action = !ready(p)
    ? ["Нужен TShark", "alert", "warn"]
    : update(p)
      ? ["Обновить", "download", ""]
      : s
        ? s.on
          ? ["Подключено", "check", "good"]
          : ["Выключено", "pause", ""]
        : ["Добавить", "plus", ""];
  return (
    '<article class="tile">' +
    btn(
      "open:" + p.id,
      '<div class="lead">' +
        mark(p) +
        "<div><h3>" +
        esc(p.name) +
        "</h3>" +
        meta(kind[p.type]) +
        "</div></div><p>" +
        esc(p.desc) +
        "</p>",
      "",
      "card",
    ) +
    ib(
      "star:" + p.id,
      "star",
      (f ? "Убрать из избранного" : "В избранное") + " · " + p.name,
      "fav",
      'aria-pressed="' + f + '"',
    ) +
    '<div class="cardfoot"><span>' +
    esc(p.source) +
    "</span>" +
    btn("open:" + p.id, ...action) +
    "</div></article>"
  );
}
const hints = {
  analytics:
    "xlsx xls эксель эксельные файл дашборд отчёт анализ аналитик сравнить продажи сверка построить диаграммы таблица",
  pdf: "распознать отсканировать ocr сканы документы пдф документ прочитать договор",
  notes: "встречи созвон совещание конспект транскрипция запись итоги",
  excel: "xlsx xls эксель таблица файл",
  wire: "tshark pcap pcapng сеть трафик пакеты",
  dev: "описание методов документация api",
  review: "проверить код ошибки анализ программирование",
  db: "база sql данные",
  docs: "письмо документ редактура переписать стиль",
  brief: "пересказ чат резюме",
  dup: "сравнить дубликаты таблица",
  logs: "ошибки log логи журнал",
};
const words = (s) =>
  s
    .toLowerCase()
    .replaceAll("ё", "е")
    .split(/[^а-яa-z0-9]+/)
    .filter(Boolean);
const entries = new Map();
function matches(p, q) {
  if (!entries.has(p))
    entries.set(
      p,
      words([p.name, p.desc, p.q, kind[p.type], p.cmd, categories[p.cat], hints[p.id]].join(" ")),
    );
  return words(q)
    .filter((w) => !["для", "как", "в", "из", "на", "и", "с", "по"].includes(w))
    .every((w) => {
      const key = /^[а-я]{5,}$/.test(w)
        ? w.replace(/(ами|ями|ить|ать|ять|ого|ов|ых|ой|ы|и|у|а|е|я|ю)$/, "")
        : w;
      return entries.get(p).some((t) => t.includes(key));
    });
}
function draw() {
  nav();
  $("#tabs").innerHTML = types
    .map((t, i) => btn("tab:" + i, t, "", "", 'aria-pressed="' + (tab === i) + '"'))
    .join("");
  const q = query.value.toLowerCase().trim();
  const front = page === "all" && !tab && !q && !only;
  const title =
    {
      all: front ? "Другие расширения" : "Результаты",
      mine: "Установленные",
      updates: "Обновления",
      stars: "Избранное",
    }[page] || categories[page];
  const results = list.filter(
    (p) =>
      (!front || p.id !== "analytics") &&
      (!tab || tab === p.type) &&
      (!only || ready(p)) &&
      (page === "all" ||
        (page === "mine" && installs[p.id]) ||
        (page === "updates" && update(p)) ||
        (page === "stars" && stars.has(p.id)) ||
        page === String(p.cat)) &&
      matches(p, q),
  );
  const banner =
    '<section class="hero"><img alt="" src="charts.svg"><div class="eyebrow">' +
    icon("package") +
    "Комплект от Luna</div><h2>Аналитика таблиц</h2><p>" +
    list[0].desc +
    "</p>" +
    btn(
      "open:analytics",
      (installs.analytics ? "Настроить" : "Смотреть состав") + icon("arrow"),
      "",
      "primary",
    ) +
    "</section>";
  const empty =
    page === "updates" && !q && !tab && !only
      ? "Все расширения обновлены"
      : page === "stars" && !stars.size
        ? "Нажмите на звезду рядом с названием"
        : page === "mine" && !Object.keys(installs).length
          ? "Здесь появятся ваши расширения"
          : "Попробуйте другой запрос или сбросьте фильтры";
  $("#shelf").innerHTML =
    (front ? banner : "") +
    '<div class="heading"><h2>' +
    title +
    " <small>(" +
    results.length +
    ")</small></h2>" +
    btn(
      "ready",
      "Только доступные",
      only ? "check" : "sliders",
      only ? "selected" : "",
      'aria-pressed="' + only + '" title="Скрыть расширения, для которых не хватает программ"',
    ) +
    "</div>" +
    (results.length
      ? '<div class="grid">' + results.map(tile).join("") + "</div>"
      : '<div class="empty"><p>' +
        empty +
        "</p>" +
        btn("page:all", "Показать всё", "grid", "secondary") +
        "</div>");
}
let returnTo;
sheet.addEventListener("close", () => {
  if (sheet.open) return;
  const trigger = returnTo && $('[data-act="' + returnTo + '"]');
  if (trigger) trigger.focus({ preventScroll: true });
  else query.focus({ preventScroll: true });
});
function panel(title, content, buttons = "", back = "") {
  sheet.innerHTML =
    "<header>" +
    (back ? ib(back, "back", "Назад") : "") +
    '<span id="title">' +
    esc(title) +
    '</span><span class="spacer"></span>' +
    ib("close", "close", "Закрыть") +
    '</header><section class="details">' +
    content +
    "</section>" +
    (buttons ? "<footer>" + buttons + "</footer>" : "");
  if (!sheet.open) {
    returnTo = document.activeElement?.dataset.act;
    sheet.showModal();
  }
  sheet.querySelector("header button").focus();
}
const head = (p) =>
  '<div class="lead">' +
  mark(p) +
  "<div><h2>" +
  esc(p.name) +
  "</h2>" +
  meta(kind[p.type] + " · " + esc(p.source) + " · v" + esc(p.version)) +
  "</div></div>";
function parts(p) {
  if (p.id === "analytics")
    return (
      row("people", "Аналитик", "Сравнивает показатели и объясняет выводы", "Профиль") +
      row(
        "table",
        "Excel и CSV",
        installs.excel?.on ? "Уже есть отдельно. Копия не нужна." : "Чтение листов и выбор строк",
        "MCP",
      ) +
      row("tasks", "Проверка таблиц", "Ищет пропуски и повторяющиеся строки", "Навык") +
      row("bars", "/отчёт", "Строит график и сводку по таблице", "Команда")
    );
  if (p.id === "pdf")
    return (
      row("journal", "Извлечение текста", "Работает локально", "MCP") +
      row("eye", "Распознавание сканов", "Русский и английский", "Навык") +
      row("fast", "/извлечь", "", "Команда")
    );
  if (p.type === 1)
    return (
      row("book", esc(p.name), "Инструкция для модели", "Навык") +
      (p.cmd ? row("fast", p.cmd, "", "Команда") : "")
    );
  return row(
    p.ic,
    esc(p.name),
    p.type === 3 ? "Локальный сервер, запуск по запросу" : esc(p.q),
    kind[p.type],
  );
}
function options(t, items, n) {
  return (
    '<div><label class="field" for="' +
    t +
    '">' +
    (t === "scope" ? "Где использовать" : "Кому подключить") +
    '</label><select id="' +
    t +
    '">' +
    items
      .map(
        (v, i) =>
          '<option value="' + i + '" ' + (i === n ? "selected" : "") + ">" + esc(v) + "</option>",
      )
      .join("") +
    "</select></div>"
  );
}
function detail(p) {
  active = p;
  const s = installs[p.id],
    up = update(p),
    missing = !ready(p);
  const mcp = p.type === 3 || ["analytics", "pdf"].includes(p.id);
  const need =
    p.id === "brief" || p.type === 4
      ? "Доступ к тексту текущей задачи"
      : p.type === 2
        ? "Доступ к запросу и выбранным материалам"
        : "Чтение выбранных файлов";
  const permission =
    row("folder", need, "Без изменения файлов") +
    row("lock", "Без доступа в интернет", "Используется внутренняя модель проекта") +
    (mcp ? row("plug", "Запуск локального инструмента", "Только при обращении к нему") : "");
  const state = up
    ? tip(
        "Доступна версия " +
          p.version +
          " вместо " +
          s.v +
          ". Добавлена группировка задач по участникам. Новых прав нет.",
        "history",
      )
    : s
      ? tip(
          (s.on ? "Подключено" : "Выключено") +
            " · " +
            profiles[s.profile] +
            " · " +
            scopes[s.scope],
          s.on ? "check" : "pause",
        )
      : "";
  const dependency = missing
    ? tip(
        "В этом примере TShark не найден. Установите Wireshark с TShark из разрешённого дистрибутива или укажите путь к программе.",
        "alert",
        "warn",
      ) + btn("locate", "Указать путь в демо", "folder", "wide")
    : p.local
      ? tip(
          "Локальный пример. Источник не проверен. Импорт не запускает команды и не переносит ключи.",
          "alert",
          "warn",
        )
      : tip(
          p.id === "wire"
            ? "TShark найден. Можно подключить."
            : "Всё необходимое уже на компьютере.",
          "check",
        );
  const content =
    head(p) +
    "<p>" +
    esc(p.desc) +
    "</p>" +
    state +
    tip(
      "<b>" +
        need +
        "</b>" +
        (mcp ? " и запуск локального инструмента" : "") +
        ". Без записи в файлы и доступа в интернет.",
      "shield",
    ) +
    "<h3>Что входит</h3>" +
    parts(p) +
    dependency +
    (!missing
      ? '<div class="fields">' +
        options("profile", profiles, s?.profile ?? (p.id === "analytics" ? 1 : 0)) +
        options("scope", scopes, s?.scope ?? 0) +
        "</div>"
      : "") +
    "<details><summary>Подробнее о доступе</summary>" +
    permission +
    "</details>" +
    (s ? "<hr>" + btn("delete", "Удалить из библиотеки", "trash", "bad") : "");
  const buttons = missing
    ? btn("close", "Понятно", "", "secondary")
    : s
      ? btn("toggle", s.on ? "Отключить" : "Включить", s.on ? "pause" : "play", "secondary") +
        btn(
          up ? "save" : s.on ? "try" : "save",
          up ? "Обновить" : s.on ? "Попробовать в чате" : "Сохранить",
          up ? "download" : s.on ? "chat" : "check",
          "primary",
        )
      : btn("close", "Отмена", "", "secondary") + btn("save", "Подключить", "plus", "primary");
  panel(s ? "Управление" : "О расширении", content, buttons);
  if (!missing && s)
    for (const sel of sheet.querySelectorAll("select"))
      sel.onchange = () => {
        $("footer").innerHTML =
          btn("open:" + p.id, "Отмена", "", "secondary") +
          btn("save", "Сохранить изменения", "check", "primary");
      };
}
function chat(p) {
  const s = installs[p.id];
  const content =
    '<div class="lead">' +
    orb(s.profile, 38) +
    "<div><h3>" +
    profiles[s.profile] +
    "</h3>" +
    meta(esc(p.name) + " · Пример диалога") +
    "</div></div>" +
    '<div class="bubble">' +
    (p.file ? row("paperclip", p.file) : "") +
    esc(p.q) +
    "</div>" +
    '<div class="answer"><strong>' +
    icon("personal") +
    " Luna</strong>" +
    esc(p.answer) +
    "</div>" +
    (p.id === "analytics"
      ? "<h3>Выручка за два месяца</h3>" +
        ["Март", "Апрель"]
          .map(
            (n, i) =>
              '<div class="line">' +
              n +
              '<span style="height:13px;border-radius:4px;background:var(--accent);width:' +
              (i ? 48 : 43) +
              '%"></span>' +
              meta((i ? "112" : "100") + " тыс. ₽") +
              "</div>",
          )
          .join("") +
        row("journal", "Отчёт о продажах.pdf", "Пример результата")
      : "") +
    tip("Это демонстрация на вымышленных данных. Файлы и модель не используются.");
  panel(
    "Проверка в чате",
    content,
    btn("close", "В библиотеку", "grid", "primary"),
    "open:" + p.id,
  );
}
function importDemo() {
  panel(
    "Установка из файла",
    "<h2>Локальный пакет</h2><p>В закрытом контуре можно перенести готовый комплект на носителе. В этом демо попробуйте учебный пакет без доступа к вашим файлам.</p>" +
      row("package", "Сверка договоров.luna", "Навык и команда · v1.1.0") +
      tip("Сначала проверьте источник и права. До подтверждения ничего не подключается.", "shield"),
    btn("close", "Отмена", "", "secondary") +
      btn("sample", "Посмотреть состав", "arrow", "primary"),
  );
}
function help() {
  panel(
    "Как устроена библиотека",
    "<h2>Начните с задачи</h2><p>Например, найдите «таблицы». Откройте комплект, проверьте его состав и выберите профиль. Потом нажмите «Попробовать в чате».</p>" +
      row("package", "Плагин", "Готовый набор для одной задачи.") +
      row("book", "Навык", "Инструкция о том, как выполнить задачу.") +
      row("plug", "MCP", "Подключает инструмент, например программу для чтения таблиц.") +
      row("people", "Профиль", "Задаёт роль, модель и доступные инструменты.") +
      row("fast", "Команда", "Короткий вызов действия в чате, например /отчёт.") +
      tip("В демо изменения живут до перезагрузки страницы. Никакие программы не устанавливаются."),
    btn("open:analytics", "Открыть комплект аналитика", "arrow", "primary"),
  );
}
function theme() {
  const dark = document.documentElement.dataset.theme === "dark";
  const t = $('[data-act="theme"]');
  t.innerHTML = icon(dark ? "sun" : "moon");
  t.title = dark ? "Светлая тема" : "Тёмная тема";
}
function navigate(id) {
  page = id;
  tab = 0;
  only = false;
  query.value = "";
  sheet.close();
  draw();
  $("main").scrollTop = 0;
  const item = $("#side .selected");
  if (item.offsetWidth) item.focus({ preventScroll: true });
  else $(".menu").focus();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (document.body.classList.contains("nav") && !e.target.closest("aside")) {
    document.body.classList.remove("nav");
    return;
  }
  if (!b) return;
  const [a, id] = b.dataset.act.split(":");
  const p = active;
  if (a === "menu") {
    document.body.classList.add("nav");
    $("#side button").focus();
    return;
  }
  document.body.classList.remove("nav");
  switch (a) {
    case "close":
      sheet.close();
      break;
    case "theme":
      document.documentElement.dataset.theme =
        document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      theme();
      break;
    case "page":
      navigate(id);
      break;
    case "tab":
      tab = +id;
      draw();
      $('[data-act="tab:' + id + '"]').focus();
      break;
    case "ready":
      only = !only;
      draw();
      $('[data-act="ready"]').focus({ preventScroll: true });
      break;
    case "star":
      if (stars.has(id)) stars.delete(id);
      else stars.add(id);
      draw();
      $('[data-act="star:' + id + '"]')?.focus({ preventScroll: true });
      toast(stars.has(id) ? "Добавлено в избранное" : "Убрано из избранного");
      break;
    case "open":
      detail(get(id) || sample);
      break;
    case "save": {
      const was = installs[p.id];
      installs[p.id] = {
        profile: +$("#profile").value,
        scope: +$("#scope").value,
        v: p.version,
        on: was?.on ?? true,
      };
      if (!get(p.id)) list.push(p);
      draw();
      if (!was)
        panel(
          "Готово",
          head(p) +
            tip(
              "Подключено · " +
                profiles[installs[p.id].profile] +
                " · " +
                scopes[installs[p.id].scope],
              "check",
            ) +
            '<h3>Попробуйте в чате</h3><div class="bubble">' +
            esc(p.q) +
            "</div><p>Откройте пример с готовыми данными, чтобы увидеть результат.</p>",
          btn("close", "Готово", "", "secondary") +
            btn("try", "Попробовать в чате", "chat", "primary"),
        );
      else {
        sheet.close();
        toast("Изменения сохранены");
      }
      break;
    }
    case "try":
      chat(p);
      break;
    case "toggle":
      installs[p.id].on = !installs[p.id].on;
      draw();
      detail(p);
      break;
    case "delete":
      panel(
        "Удаление",
        "<h2>Удалить «" +
          esc(p.name) +
          "»?</h2><p>Профиль потеряет доступ к этому расширению. Ваши чаты, файлы и отдельно установленные компоненты останутся.</p>",
        btn("open:" + p.id, "Отмена", "", "secondary") +
          btn("remove", "Удалить", "trash", "bad secondary"),
      );
      break;
    case "remove":
      delete installs[p.id];
      if (p.local) {
        list.splice(list.indexOf(p), 1);
        stars.delete(p.id);
      }
      sheet.close();
      draw();
      toast("Расширение удалено");
      break;
    case "locate":
      panel(
        "Путь к TShark",
        "<h2>Проверить программу</h2><p>Для чтения захватов нужна утилита TShark. Покажем, как это выглядит, когда она установлена вне PATH.</p>" +
          row(
            "folder",
            "C:&#92;Program Files&#92;Wireshark&#92;tshark.exe",
            "Пример пути на рабочем компьютере",
          ) +
          tip("В демо проверка имитируется. Файлы компьютера не сканируются."),
        btn("found", "Проверить пример", "check", "primary"),
        "open:wire",
      );
      break;
    case "found":
      tshark = true;
      draw();
      detail(p);
      break;
    case "import":
      importDemo();
      break;
    case "sample":
      detail(sample);
      break;
    case "help":
      help();
      break;
    case "reset":
      installs = initial();
      stars = new Set(["notes", "db"]);
      tshark = false;
      if (list.includes(sample)) list.splice(list.indexOf(sample), 1);
      navigate("all");
      toast("Демо сброшено");
      break;
  }
});
sheet.addEventListener("click", (e) => {
  if (e.target === sheet && e.clientX < sheet.getBoundingClientRect().left) sheet.close();
});
document.addEventListener("keydown", (e) => {
  if (sheet.open) return;
  if (e.key === "Tab" && document.body.classList.contains("nav")) {
    const items = $("#side").querySelectorAll("button");
    const first = items[0],
      last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
  if (e.key === "Escape") {
    if (document.body.classList.contains("nav")) {
      $(".menu").focus();
      document.body.classList.remove("nav");
      return;
    }
    document.body.classList.remove("nav");
    if (query.value) {
      query.value = "";
      draw();
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.code === "KeyK") {
    e.preventDefault();
    query.focus();
    query.select();
  }
});
query.oninput = draw;
$("#search span").innerHTML = icon("search");
$(".menu").innerHTML = icon("grid");
$("#import").innerHTML = icon("upload") + "Установить из файла";
if (!navigator.platform.includes("Mac")) $("kbd").textContent = "Ctrl K";
theme();
draw();
