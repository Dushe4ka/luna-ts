// Offline simulation. No inference, file access or real delegation.
const usageLabels = ["Основной", "Субагент", "Универсальный"];
const usage = (p) => p.usage ?? (p.id === "p0" ? 0 : ["p5", "p6"].includes(p.id) ? 1 : 2);
const canLead = (p) => usage(p) !== 1;
const steps = [
  ["Сводка по проекту", "Собираю материалы", "Сверяю выводы", "Сводка подготовлена."],
  [
    "Анализ продаж",
    "Сверяю строки таблицы",
    "Считаю рост за квартал",
    "За квартал 4,08 млн ₽. С января по март рост на 30%.",
  ],
  [
    "Текст для команды",
    "Собираю факты",
    "Редактирую текст",
    "Продажи растут третий месяц подряд. В марте достигли 1,56 млн ₽.",
  ],
  [
    "Интерактивный отчёт",
    "Пишу код графика",
    "Добавляю фильтр по месяцам",
    "Собрал график и переключатель месяцев. Откройте результат в общем чате.",
  ],
  [
    "Проверка источников",
    "Изучаю описание таблицы",
    "Ищу расхождения",
    "В таблице есть все три месяца. Данных о возвратах нет.",
  ],
  [
    "Макет дашборда",
    "Собираю компоновку",
    "Подбираю цвета графика",
    "Главная цифра сверху, под ней динамика продаж и фильтры.",
  ],
  [
    "Проверка результата",
    "Проверяю суммы",
    "Проверяю фильтры",
    "Проверены три месяца, сумма за квартал и сброс выбора.",
  ],
];
const sample =
  "Собери дашборд продаж за первый квартал. Добавь фильтр по месяцам и проверь результат.";
const newTeam = () => ({
  leader: "p0",
  tab: "config",
  member: "",
  run: null,
  mentions: false,
  draft: "",
  note: {},
  speed: 1,
});
let team = newTeam();
function teamReset() {
  team = newTeam();
}
function chartColor(text) {
  const color = String(text)
    .toLowerCase()
    .match(/зел[её]н|фиолетов|оранжев|сини[йм]|синег|красн/g)
    ?.at(-1);
  if (!color) return "";
  return color.startsWith("зел")
    ? "#22835d"
    : color.startsWith("фио")
      ? "#8e61dd"
      : color.startsWith("ора")
        ? "#c66910"
        : color.startsWith("кра")
          ? "#c44955"
          : "#256cc2";
}
function receive(j, text) {
  j.messages.push({ q: text });
  if ([3, 5].includes(j.p.role) && chartColor(text)) {
    j.color = chartColor(text);
    j.messages.push({ text: "Изменю цвет столбцов. Результат будет виден в итоговом отчёте." });
  } else j.messages.push({ text: "Уточнение принято. Добавлю его к поручению." });
}
function leader() {
  return (
    team.run?.lead || state.profiles.find((p) => p.id === team.leader && canLead(p)) || find("p0")
  );
}
function config() {
  state.teams ??= {};
  const id = leader().id;
  return (state.teams[id] ??= {
    auto: true,
    limit: 2,
    budget: 50,
    allowed: ["p1", "p5", "p3", "p6"].filter((x) => x !== id),
    manual: [],
  });
}
const eligible = () => state.profiles.filter((p) => p.id !== leader().id && usage(p) !== 0);
const allowed = () => eligible().filter((p) => config().allowed.includes(p.id));
function members() {
  const cfg = config();
  const names = allowed().filter((p) => cfg.auto || cfg.manual.includes(p.id));
  return names.sort(
    (a, b) => [1, 5, 4, 3, 2, 6, 0].indexOf(a.role) - [1, 5, 4, 3, 2, 6, 0].indexOf(b.role),
  );
}
const ended = (j) => ["done", "stopped"].includes(j.status);
const money = (c) => (c / 100).toFixed(2).replace(".", ",") + " $";
const planJob = (p) => ({
  p: clone(p),
  status: "plan",
  task: team.tasks?.[p.id] || steps[p.role][0],
  elapsed: 0,
  need: [8, 9, 9, 14, 10, 11, 8][p.role],
  messages: [],
});
function jobs() {
  return team.run?.jobs || members().map(planJob);
}
function member() {
  return jobs().find((j) => j.p.id === team.member);
}
function limits(j) {
  return access[Math.min(j.p.level, leader().level)];
}
function jobState(j) {
  if (j.status === "running" && team.run?.paused) return "Пауза";
  return {
    plan: "В плане",
    waiting: "В очереди",
    running: "В работе",
    done: "Готово",
    stopped: "Остановлен",
  }[j.status];
}
function jobLine(j) {
  const step = steps[j.p.role];
  if (j.status === "running") return step[j.elapsed >= j.need / 2 ? 2 : 1];
  if (j.status === "waiting")
    return dependency(j) ? "Ждёт результат коллег" : "Ждёт свободное место";
  return j.status === "done" ? step[3] : j.task;
}
function dependency(j) {
  const needs = j.p.role === 6 ? [1, 5, 3] : j.p.role === 3 ? [1, 5] : [];
  return jobs().some((t) => needs.includes(t.p.role) && !ended(t));
}
function dispatch() {
  const run = team.run;
  if (!run || run.finished) return;
  let active = run.jobs.filter((j) => j.status === "running").length;
  for (const j of run.jobs) {
    if (active >= run.cfg.limit) break;
    if (j.status === "waiting" && !dependency(j)) {
      j.status = "running";
      active++;
      j.start = run.time;
      const shared = run.jobs.filter(
        (t) =>
          t.status === "done" &&
          (j.p.role === 3 ? [1, 5] : j.p.role === 6 ? [3] : []).includes(t.p.role),
      );
      for (const t of shared)
        j.messages.push({ text: "Получено от «" + t.p.name + "». " + steps[t.p.role][3] });
      j.messages.push({ text: jobLine(j) + "." });
    }
  }
  if (run.jobs.every(ended)) {
    run.finished = true;
    run.paused = false;
  }
}
function tick() {
  const r = team.run;
  if (!r || r.finished || r.paused) return;
  r.time++;
  for (const j of r.jobs) {
    if (j.status !== "running") continue;
    if (r.cost >= r.cfg.budget) break;
    r.cost++;
    j.elapsed++;
    if (j.elapsed === Math.ceil(j.need / 2)) j.messages.push({ text: jobLine(j) + "." });
    if (j.elapsed >= j.need) {
      j.status = "done";
      j.messages.push({ text: jobLine(j) });
    }
  }
  dispatch();
  if (!r.finished && r.cost >= r.cfg.budget) r.paused = true;
}
function runStatus() {
  const r = team.run;
  if (!r) return "План готов";
  if (r.finished) return r.jobs.every((j) => j.status === "done") ? "Готово" : "Завершено частично";
  if (r.cost >= r.cfg.budget) return "Лимит исчерпан";
  return r.paused ? "На паузе" : "В работе";
}
function teamNavItem() {
  if (mode !== 3 && !team.run) return "";
  return `<button data-do="mode" data-v="3" aria-current="${mode === 3}" class="task"><i class="dot d1"></i><span class="truncate">Дашборд продаж</span><small>${icon("people")}Команда<time>${runStatus()}</time></small></button>`;
}
function teamView() {
  if (team.member && !member()) team.member = "";
  const r = team.run;
  return `<main id="chat" class="teamMain">
 <div class="topbar">${left ? "" : ib("left", "sidebar", "Показать задачи")}<span class="truncate">Дашборд продаж</span><div class="grow"></div>
 ${btn("crew-config", "sliders", "Настройки", "thin", "Настройки команды")}${ib("theme", light() ? "moon" : "sun", "Сменить тему")}${ib("right", "split", right ? "Скрыть панель" : "Показать панель")}</div>
 <div class="feed"><div class="inner">
 ${message({ q: r?.request || sample, file: "Продажи.xlsx" })}
 <section class="plan"><div class="by">${orb(leader().art, 36)}<b>${esc(leader().name)}</b><small>Ведущий</small><div class="grow"></div>${btn("crew-monitor", "people", "Команда", "thin soft")}</div>
 <div id="crew-plan">${renderPlan()}</div></section>
 <div id="crew-notes">${generalNotes()}</div></div></div>
 <div id="compose"><div class="inner">
 <div id="crew-controls">${buttons()}</div>
 <div class="box">
 <textarea id="crew-input" aria-label="Сообщение команде" rows="1" maxlength="900" placeholder="${r ? "Добавить уточнение или позвать @агента…" : "Уточнить задачу или позвать @агента…"}">${esc(team.draft)}</textarea>
 <div class="row tools">${btn("crew-mention", "mention", "Позвать", "thin", "Выбрать исполнителя")}<div class="grow"></div>
 <small>${esc(models[leader().model])}</small>${btn("crew-send", "send", "", "primary square send", "Отправить команде")}</div></div>
 <div id="crew-menu">${mentionMenu()}</div></div></div></main>
 ${right ? teamPanel() : ""}`;
}
function renderPlan() {
  const r = team.run,
    cfg = r?.cfg || config();
  return `<div class="teamCopy">${!r ? (cfg.auto ? "Распределю работу между специалистами. Откройте карточку, чтобы уточнить поручение." : "Ручной выбор. Нажмите «@ Позвать» и укажите, кому поручить работу.") : r.finished ? resultText() : r.paused ? "Работа приостановлена. Диалоги и промежуточные результаты сохранены." : "Собираю результаты в этом чате. Можно написать любому участнику."}</div>
 <div class="crewCards">${
   jobs()
     .map(
       (
         j,
       ) => `<button class="crewCard" data-do="crew-member" data-v="${j.p.id}" aria-pressed="${team.member === j.p.id}" title="Открыть диалог · ${esc(j.p.name)}">
 ${orb(j.p.art, 38)}<span class="crewTitle"><b>${esc(j.p.name)}</b><small>${esc(jobLine(j))}</small></span>
 <span class="jobStatus ${j.status}">${jobState(j)}</span>${icon("next")}</button>`,
     )
     .join("") ||
   btn(cfg.auto ? "crew-config" : "crew-mention", "plus", "Выбрать исполнителей", "soft wide")
 }</div>
 ${r?.finished && r.jobs.some((j) => j.status === "done") ? btn("crew-report", "bars", "Открыть результаты", "soft wide resultLink") : ""}`;
}
function resultText() {
  const r = team.run;
  const done = r.jobs.filter((j) => j.status === "done");
  if (!done.length) return "Работа остановлена. Завершённых поручений нет.";
  return (
    (done.some((j) => j.p.role === 3) ? "Дашборд собран. " : "Результаты собраны. ") +
    (done.length === r.jobs.length
      ? "Откройте итог или задайте уточнение."
      : "Включены только завершённые поручения.")
  );
}
function generalNotes() {
  return (team.run?.notes || [])
    .map((m) => (m.q ? message({ q: m.q }) : `<p>${esc(m.text)}</p>`))
    .join("");
}
function buttons() {
  const r = team.run;
  if (!r)
    return `<div class="teamButtons"><small>${config().auto ? "Автовыбор" : "Вручную"} · До ${config().limit} одновременно</small>${btn("crew-start", "play", "Запустить команду", "primary")}</div>`;
  if (r.finished)
    return `<div class="teamButtons"><small>${runStatus()} · ${money(r.cost)}</small>${btn("crew-again", "reset", "Новый запуск", "soft")}</div>`;
  return `<div class="teamButtons"><small>${runStatus()} · ${money(r.cost)}</small>
 <div class="grow"></div>${r.cost >= r.cfg.budget ? btn("crew-extend", "plus", "Ещё 0,50 $", "soft") : ib("crew-pause", r.paused ? "play" : "pause", r.paused ? "Продолжить" : "Пауза")}
 ${btn("crew-speed", "fast", team.speed + "×", "thin", "Изменить скорость демо")}${ib("crew-finish", "next", "Перейти к итогу в пределах бюджета") + ib("crew-stop", "stop", "Остановить команду")}</div>`;
}
function mentionMenu() {
  if (!team.mentions) return "";
  const list = team.run?.jobs.map((j) => j.p) || allowed();
  return `<div class="popover"><div class="row"><b>Кому поручить?</b>${ib("crew-dismiss", "close", "Закрыть")}</div>
 ${list.map((p) => `<button data-do="crew-target" data-v="${p.id}" class="choice">${orb(p.art, 32)}<span><b>${esc(p.name)}</b><small>${esc(p.desc)}</small></span>${members().some((m) => m.id === p.id) && !team.run && !config().auto ? icon("check") : icon("next")}</button>`).join("") || btn("crew-config", "sliders", "Разрешить исполнителей")}</div>`;
}
function teamPanel() {
  const j = member();
  return `<aside id="right" class="crewPanel">
 ${j ? `<div class="topbar">${ib("crew-overview", "back", "К команде")}${orb(j.p.art, 29)}<b class="truncate">${esc(j.p.name)}</b><div class="grow"></div>${ib("right", "close", "Закрыть панель")}</div>` : `<div class="tabs">${["config", "monitor"].map((tab, i) => btn("crew-" + tab, ["sliders", "people"][i], ["Настройка", "Выполнение"][i], "", "", "", `aria-pressed="${team.tab === tab}"`)).join("")}${ib("right", "close", "Закрыть панель")}</div>`}
 ${j ? memberPane(j) : team.tab === "monitor" ? `<div class="scroll" id="monitor">${monitor()}</div>` : settings()}
 </aside>`;
}
function settings() {
  const cfg = config(),
    lead = leader(),
    locked = !!team.run;
  return `<div class="scroll crewSettings">
 ${locked ? `<p>Настройки зафиксированы на время запуска. ${team.run.finished ? btn("crew-again", "reset", "Новый запуск", "soft") : ""}</p>` : ""}
 <fieldset ${locked ? "disabled" : ""}>
 <label class="chief">Ведущий агент<select id="crew-lead">${state.profiles
   .filter(canLead)
   .map(
     (p) =>
       `<option value="${p.id}" ${p.id === lead.id ? "selected" : ""}>${esc(p.name)} · ${models[p.model]}</option>`,
   )
   .join("")}</select></label>
 <label class="toggle crewAuto"><span>Автоделегирование<small>${cfg.auto ? "Ведущий сам выбирает исполнителей" : "Вы выбираете через @ в чате"}</small></span><input type="checkbox" role="switch" id="crew-auto" ${cfg.auto ? "checked" : ""}></label>
 <div class="row crewHeading"><b>Кого можно вызвать</b>${ib("crew-roleHelp", "info", "Роли и доступ")}</div>
 ${eligible()
   .map(
     (p) =>
       `<label class="toggle crewAllowed">${orb(p.art, 32)}<span>${esc(p.name)}<small>${usageLabels[usage(p)]} · ${access[Math.min(lead.level, p.level)]}</small></span><input type="checkbox" data-allow="${p.id}" aria-label="Разрешить · ${esc(p.name)}" ${cfg.allowed.includes(p.id) ? "checked" : ""}></label>`,
   )
   .join("")}
 <div class="limits"><label>Одновременно<select id="crew-limit">${[1, 2, 3, 4].map((n) => `<option ${n === cfg.limit ? "selected" : ""} value="${n}">${n} ${n === 1 ? "агент" : "агента"}</option>`).join("")}</select></label><label>Лимит демо<select id="crew-budget">${[10, 25, 50, 100].map((n) => `<option ${n === cfg.budget ? "selected" : ""} value="${n}">${money(n)}</option>`).join("")}</select></label></div>
 <small class="limitHint">Права ограничены ведущим. Расходы условные.</small>
 </fieldset></div>
 <div class="foot">${btn("crew-studioOpen", "grid", "Профили", "thin")}${btn("crew-ready", "check", locked ? "К задаче" : "Готово", "soft grow")}</div>`;
}
function monitor() {
  const r = team.run,
    list = jobs(),
    cfg = r?.cfg || config();
  return `<div class="row leadInfo">${orb(leader().art, 42)}<span class="grow"><b>${esc(leader().name)}</b><small>Ведущий · ${runStatus()}</small></span>${r ? badge(r.time + " с") : ""}</div>
 <div class="tree">${list.map((j) => `<button class="personRow" data-do="crew-member" data-v="${j.p.id}">${orb(j.p.art, 31)}<span class="grow"><b>${esc(j.p.name)}</b><small>${models[j.p.model]}</small></span><span class="jobStatus ${j.status}">${jobState(j)}</span></button>`).join("")}</div>
 <hr><div class="row"><b>Загрузка команды</b><small>${list.filter((j) => j.status === "running" && !r?.paused).length} из ${cfg.limit}</small></div>
 <div class="timeline">${list.map((j) => `<div><small>${esc(j.p.name)}</small><div><i style="left:${(100 * (j.start || 0)) / Math.max(1, r?.time || 0)}%;width:${(100 * j.elapsed) / Math.max(1, r?.time || 0)}%" class="${j.status}"></i></div></div>`).join("")}</div>
 <div class="row"><small>Начало</small><small>${r ? r.time + " с" : "Ожидание запуска"}</small></div><hr>
 <div class="row"><b>Бюджет демо</b><small>${money(r?.cost || 0)} из ${money(cfg.budget)}</small></div><progress value="${r?.cost || 0}" max="${cfg.budget}"></progress>
 <p>Одна секунда работы исполнителя стоит 0,01 $ в демо. Списаний нет.</p>
 ${!r ? btn("crew-start", "play", "Запустить команду", "primary wide") : r.finished ? btn("crew-again", "reset", "Новый запуск", "soft wide") : btn("crew-pause", r.paused ? "play" : "pause", r.paused ? "Продолжить" : "Пауза", "soft wide")}`;
}

function thread(j) {
  return `<div class="assignment"><b>${esc(leader().name)} → ${esc(j.p.name)}</b><p>${esc(j.task)}</p><small>${jobState(j)} · ${limits(j)}</small></div>
 ${j.messages.map((m) => (m.q ? message({ q: m.q }) : `<div class="memo">${esc(m.text)}</div>`)).join("")}
 ${!team.run ? `<p>Здесь появятся сообщения исполнителя после запуска. Сейчас можно уточнить поручение.</p>` : ""}`;
}
function memberPane(j) {
  return `<div class="scroll" id="memberThread">${thread(j)}</div>
 <div class="memberBottom"><div class="row"><small>${models[j.p.model]}</small><div id="memberActions">${memberActions(j)}</div></div>
 ${j.p.role === 3 && !ended(j) ? btn("crew-green", "bars", "Сделай график зелёным", "thin soft promptHint") : ""}
 <form id="team-chat"><input placeholder="${team.run ? "Написать исполнителю…" : "Уточнить поручение…"}" aria-label="Сообщение исполнителю" maxlength="600" value="${esc(team.note[j.p.id] || "")}"><button class="square" aria-label="Отправить уточнение">${icon("send")}</button></form>
 ${!team.run ? btn("crew-start", "play", "Запустить команду", "primary wide") : ""}
 </div>`;
}
function memberActions(j) {
  if (!team.run) return "";
  return ended(j)
    ? btn("crew-retry", "reset", "Ещё раз", "thin")
    : btn("crew-stopOne", "stop", "Остановить", "thin danger");
}
function sendMember() {
  const j = member();
  if (!j) return;
  const text = $("team-chat").elements[0].value.trim();
  if (!text) return;
  if (!team.run) {
    team.tasks ??= {};
    team.tasks[j.p.id] = text;
    notice("Поручение обновлено");
  } else {
    if (ended(j)) return notice("Сначала нажмите «Ещё раз»");
    receive(j, text);
  }
  team.note[j.p.id] = "";
  render();
  $("team-chat").elements[0].focus();
}
function showTeamTab(tab, id = "") {
  team.tab = tab;
  team.member = id;
  team.mentions = false;
  right = true;
  if ($("app").classList.contains("compact")) left = false;
  render();
  const panel = document.querySelector("#right .scroll");
  if (panel) panel.scrollTop = id ? panel.scrollHeight : 0;
}
function start(ids) {
  if (team.run) return;
  const list = ids ? allowed().filter((p) => ids.includes(p.id)) : members();
  if (!list.length) {
    if (config().auto || !allowed().length) showTeamTab("config");
    else {
      team.mentions = true;
      right = !narrow() && right;
      render();
    }
    return notice("Выберите хотя бы одного исполнителя");
  }
  team.run = {
    lead: clone(leader()),
    jobs: list.map((p) => ({ ...planJob(p), status: "waiting" })),
    cfg: clone(config()),
    notes: [],
    request: sample + (team.draft.trim() ? "\n\n" + team.draft.trim() : ""),
    time: 0,
    cost: 0,
    paused: false,
    finished: false,
  };
  team.tab = "monitor";
  team.mentions = false;
  team.draft = "";
  dispatch();
  right = !narrow() || !!team.member;
  render();
}
let crewTimer;
function scheduleTeam() {
  clearTimeout(crewTimer);
  if (
    mode !== 3 ||
    mini ||
    !team.run ||
    team.run.finished ||
    team.run.paused ||
    document.hidden ||
    $("modal").open
  )
    return;
  crewTimer = setTimeout(() => {
    if (mode === 3 && !mini && !document.hidden && !$("modal").open) {
      for (let i = 0; i < team.speed; i++) tick();
      refreshTeam();
    }
    scheduleTeam();
  }, 1000);
}
document.addEventListener("visibilitychange", scheduleTeam);
document.getElementById("modal").addEventListener("close", scheduleTeam);
function teamMounted() {
  scheduleTeam();
  if ($("memberThread")) $("memberThread").scrollTop = $("memberThread").scrollHeight;
}
function refreshTeam() {
  if (mode !== 3 || mini || !$("crew-plan")) return;
  const r = team.run;
  const replace = (id, html) => {
    const el = $(id);
    if (!el || el.lastMarkup === html) return;
    el.lastMarkup = html;
    const y = el.scrollTop,
      bottom = el.scrollHeight - y <= el.clientHeight + 16;

    const focus = el.contains(document.activeElement) ? document.activeElement : null;
    el.innerHTML = html;
    if (focus?.dataset.do)
      Array.from(el.querySelectorAll("button"))
        .find((b) => b.dataset.do === focus.dataset.do && b.dataset.v === focus.dataset.v)
        ?.focus({ preventScroll: true });
    el.scrollTop = bottom && id === "memberThread" ? el.scrollHeight : y;
  };
  replace("crew-plan", renderPlan());
  replace("crew-controls", buttons());
  if ($("monitor")) replace("monitor", monitor());
  if (member() && $("memberThread")) {
    replace("memberThread", thread(member()));
    replace("memberActions", memberActions(member()));
  }
  const status = document.querySelector(".tasklist [data-do=mode] time");
  if (status) status.textContent = runStatus();
  if (r.finished && $("crew-lead")) render();
  if (r.finished && document.querySelector(".feed")) {
    const feed = document.querySelector(".feed");
    if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140)
      feed.scrollTop = feed.scrollHeight;
  }
}
function toggleAllowed(id, enabled) {
  const cfg = config();
  cfg.allowed = cfg.allowed.filter((v) => v !== id);
  if (enabled) cfg.allowed.push(id);
  else cfg.manual = cfg.manual.filter((v) => v !== id);
}
function teamSend() {
  const input = team.draft.trim();
  const people = team.run?.jobs.map((j) => j.p) || allowed();
  const targets = people.filter((p) => input.toLowerCase().includes("@" + p.name.toLowerCase()));
  if (input.startsWith("@") && !targets.length) {
    team.mentions = true;
    render();
    return notice("Выберите доступного исполнителя");
  }
  if (!team.run) return start(targets.length ? targets.map((t) => t.id) : undefined);
  if (!input) return notice("Введите сообщение");
  const r = team.run;
  if (targets.length) {
    for (const p of targets) {
      const j = r.jobs.find((x) => x.p.id === p.id);
      if (ended(j)) {
        team.note[p.id] = input.replace("@" + p.name, "").trim();
        team.draft = "";
        showTeamTab("monitor", p.id);
        return notice("Задача завершена. Для уточнения нажмите «Ещё раз»");
      }
    }
    for (const p of targets)
      receive(
        r.jobs.find((x) => x.p.id === p.id),
        input,
      );
  } else if (!r.finished) {
    for (const j of r.jobs.filter((j) => !ended(j))) receive(j, input);
  }
  r.notes.push(
    { q: input },
    {
      text: r.finished
        ? "Запуск завершён. Можно открыть результаты или повторить поручение исполнителю."
        : targets.length
          ? "Уточнение передано · " + targets.map((t) => t.name).join(", ")
          : "Уточнение передано всем, кто ещё работает.",
    },
  );
  team.draft = "";
  team.mentions = false;
  render(true);
}
function paintChart() {
  const el = $("crew-chart");
  if (!el) return;
  const list = jobs().filter((j) => j.status === "done" && [3, 5].includes(j.p.role));
  const colors = list.map((j) => j.color || chartColor(j.task)).filter(Boolean);
  const color = colors.at(-1) || chartColor(team.run.request);
  if (color)
    el.querySelectorAll(".track div").forEach((bar, i) => {
      bar.style.backgroundColor = color;
      bar.style.opacity = 0.55 + i * 0.225;
    });
}
function report() {
  const done = jobs().filter((j) => j.status === "done");
  dialog(
    "Итоги команды",
    `${done.some((j) => j.p.role === 3) ? `<div class="row"><b>Продажи</b><select id="crew-period" aria-label="Месяц">${options(["Весь квартал", "Январь", "Февраль", "Март"], 0)}</select></div><div id="crew-chart">${chart()}</div>` : ""}
 ${done
   .map(
     (j) =>
       `<h3>${esc(j.p.name)}</h3><p>${esc(steps[j.p.role][3])}</p>${j.messages
         .filter((m) => m.q)
         .map((m) => `<p>Уточнение · ${esc(m.q)}</p>`)
         .join("")}`,
   )
   .join("")}
 <hr><small>Демонстрационные данные. Файлы проекта не менялись.</small>`,
    btn("close", "", "Вернуться к задаче", "primary"),
  );
  paintChart();
}
function teamAction(a, v) {
  const r = team.run,
    j = member();
  switch (a) {
    case "studio":
    case "invite":
      if (!r) {
        team.leader = a === "invite" ? "p0" : v;
        team.tab = "config";
        team.member = "";
        if (a === "invite") {
          toggleAllowed(v, true);
          if (!config().manual.includes(v)) config().manual.push(v);
        }
      } else notice("Завершите текущий запуск перед сменой состава");
      go(3);
      if (!r) showTeamTab("config");
      return;
    case "studioOpen":
      return go(2);
    case "roleHelp":
      return dialog(
        "Как распределяются права",
        "<h3>Основной</h3>Ведёт общий чат и распределяет работу.<h3>Субагент</h3>Получает отдельное поручение. Вызывать других агентов ему нельзя.<h3>Универсальный</h3>Может быть ведущим или исполнителем.<hr>Роль задаётся при редактировании профиля в студии. Исполнитель ограничен правами ведущего и своим профилем. Настройки команды сохраняются отдельно для каждого ведущего.",
        btn("close", "", "Понятно", "primary"),
      );
    case "green":
      $("team-chat").elements[0].value = "Сделай график зелёным";
      return sendMember();
    case "config":
    case "monitor":
      return showTeamTab(a);
    case "overview":
      team.mentions = false;
      team.member = "";
      break;
    case "ready":
      team.tab = "monitor";
      if (narrow()) right = false;
      break;
    case "member":
      return showTeamTab(team.tab, v);
    case "dismiss":
      team.mentions = false;
      break;
    case "mention":
      team.mentions = !team.mentions;
      break;
    case "target": {
      const p = find(v);
      if (!r && !config().auto) {
        const cfg = config();
        if (cfg.manual.includes(v)) cfg.manual = cfg.manual.filter((id) => id !== v);
        else cfg.manual.push(v);
        team.draft = team.draft.replace(/@\S*$/u, "");
        team.mentions = false;
        render();
        return;
      }
      team.draft =
        team.draft.replace(/@\S*$/u, "").trimEnd() +
        (team.draft.replace(/@\S*$/u, "").trim() ? " " : "") +
        "@" +
        p.name +
        " ";
      team.mentions = false;
      render();
      $("crew-input").focus();
      return;
    }
    case "send":
      return teamSend();
    case "start":
      return team.draft.includes("@") ? teamSend() : start();
    case "again":
      team.run = null;
      team.tab = "config";
      team.member = "";
      team.note = {};
      team.speed = 1;
      team.tasks = {};
      team.mentions = false;
      right = !narrow();
      break;
    case "pause":
      if (r.cost >= r.cfg.budget) return notice("Увеличьте лимит или остановите запуск");
      r.paused = !r.paused;
      break;
    case "speed":
      team.speed = team.speed === 1 ? 2 : team.speed === 2 ? 5 : 1;
      break;
    case "finish":
      r.paused = false;
      while (!r.finished && !r.paused) tick();
      break;
    case "stop":
      for (const task of r.jobs) if (!ended(task)) task.status = "stopped";
      dispatch();
      break;
    case "stopOne":
      j.status = "stopped";
      dispatch();
      break;
    case "retry":
      Object.assign(j, { status: "waiting", elapsed: 0, start: 0 });
      j.messages.push({ text: "Повторяю поручение." });
      r.finished = false;
      r.paused = r.cost >= r.cfg.budget;
      dispatch();
      break;
    case "extend":
      r.cfg.budget += 50;
      r.paused = false;
      break;
    case "report":
      return report();
  }
  render();
}
document.addEventListener("change", (e) => {
  const el = e.target;
  if (el.id === "crew-period") {
    const i = +el.value;
    $("crew-chart").innerHTML = chart();
    paintChart();
    if (i) {
      $("crew-chart")
        .querySelectorAll(".bars>div")
        .forEach((bar, k) => (bar.hidden = k !== i - 1));
      $("crew-chart").querySelector("strong").textContent = "Продажи за месяц";
    }
    return;
  }
  if (mode !== 3 || team.run) return;
  if (el.id === "crew-lead") {
    team.leader = el.value;
    team.tasks = {};
  } else if (el.id === "crew-auto") config().auto = el.checked;
  else if (el.id === "crew-limit") config().limit = +el.value;
  else if (el.id === "crew-budget") config().budget = +el.value;
  else if (el.dataset.allow) toggleAllowed(el.dataset.allow, el.checked);
  else return;
  render();
  const target = el.id
    ? $(el.id)
    : document.querySelector('[data-allow="' + el.dataset.allow + '"]');
  target?.focus({ preventScroll: true });
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.id === "crew-input") {
    team.draft = el.value;
    team.mentions = /@\S*$/u.test(el.value);
    $("crew-menu").innerHTML = mentionMenu();
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  } else if (el.closest("#team-chat")) team.note[team.member] = el.value;
});
document.addEventListener("keydown", (e) => {
  if (e.target.id === "crew-input" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    teamSend();
  }
});
