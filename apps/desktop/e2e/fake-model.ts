// Поддельный OpenAI-совместимый сервер модели для e2e: только 127.0.0.1, порт выбирает ОС.
// Отвечает на `GET /v1/models` и `POST /v1/chat/completions` (поток SSE — для агента, JSON —
// для «Проверить подключение»). Никуда в сеть не ходит и ключей не знает.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const FAKE_MODEL = "fake-model";

type Json = Record<string, unknown>;

/** Ход модели: текст или один вызов инструмента. */
type Reply = { text: string } | { tool: string; args: Json; comment?: string; id?: string };

/** Ворота: запросы ждут, пока тест их не откроет. */
export class Gate {
  private release: (() => void) | null = null;
  private readonly opened: Promise<void>;
  constructor() {
    this.opened = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  wait(): Promise<void> {
    return this.opened;
  }
  open(): void {
    this.release?.();
  }
}

export interface ModelTurn {
  users: string[];
  system: string;
  tools: string[];
  contains(marker: string): boolean;
}

export interface FakeModel {
  /** Адрес для `[provider.custom.fake] base_url`. */
  baseUrl: string;
  /** Сколько запросов к `/chat/completions` идёт сейчас и сколько шло одновременно максимум. */
  inFlight(): number;
  maxInFlight(): number;
  calls(): number;
  /** Все обращения, в том числе список моделей и нераспознанные маршруты. */
  requests(): number;
  /** Только для проверок маршрутизации. Журнал остаётся в памяти теста. */
  observe(listener: (turn: ModelTurn) => void): void;
  lastUser(): string;
  /** Запросы с текстом пользователя, содержащим `marker`, ждут `open()` ворот. */
  hold(marker: string): Gate;
  /** Ответ после результата инструмента ждёт `open()` ворот. */
  holdAfterTool(): Gate;
  /** Запросы с `marker` в тексте пользователя получают ошибку 400 от «сервера модели». */
  failOn(marker: string): void;
  close(): Promise<void>;
}

/** Текст сообщения: строка или массив частей `{type: "text", text}`. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && typeof (part as Json).text === "string"
        ? ((part as Json).text as string)
        : "",
    )
    .join("");
}

function toolNames(body: Json): string[] {
  if (!Array.isArray(body.tools)) return [];
  return body.tools.flatMap((t) => {
    const fn = (t as Json)?.function as Json | undefined;
    return typeof fn?.name === "string" ? [fn.name] : [];
  });
}

/** Длинный ответ с разметкой и блоком кода (снимки экранов). */
export const LONG_MD = [
  "## Структура проекта",
  "",
  "Сайт собран из трёх частей: **страницы**, *стили* и небольшой скрипт сборки.",
  "",
  "1. `index.html` — главная страница с меню и формой обратной связи;",
  "2. `styles/main.css` — общие стили, переменные цвета и сетка;",
  "3. `build.ts` — собирает страницы и сжимает картинки.",
  "",
  "> Перед публикацией стоит проверить ссылки и размеры картинок.",
  "",
  "Пример функции сборки:",
  "",
  "```ts",
  "export async function build(pages: string[]): Promise<void> {",
  "  for (const page of pages) {",
  "    const html = await render(page);",
  '    await write(join("dist", page), minify(html));',
  "  }",
  "}",
  "```",
  "",
  "- Тестов пока нет — могу добавить проверку ссылок.",
  "- В `README.md` нет инструкции по запуску.",
].join("\n");

/** Содержимое нового markdown-файла (карточка подтверждения покажет его как diff). */
const NOTES_MD = [
  "# Заметки по сайту",
  "",
  "- Проверить ссылки в меню",
  "- Сжать картинки на главной",
  "- Добавить инструкцию по запуску",
  "",
].join("\n");

export const CANVAS = {
  request: "Составь на холсте план запуска сайта.",
  title: "План запуска сайта",
  instruction: "Уточни, как проверить форму обратной связи.",
  before: "Проверить форму обратной связи.",
  after: "Отправить тестовую заявку и проверить, что письмо пришло на почту команды.",
};

const CANVAS_MD = [
  `# ${CANVAS.title}`,
  "В пятницу откроем сайт для первых посетителей. До публикации пройдём путь от главной страницы до отправки заявки.",
  "## Перед публикацией",
  CANVAS.before,
  "Проверить меню и ссылки на телефоне и ноутбуке. Убедиться, что цены на странице услуг совпадают с прайсом.",
  "## В день запуска",
  "Сохранить резервную копию, опубликовать новую версию и открыть сайт в приватном окне.",
  "## После запуска",
  "Собрать первые отзывы и отметить в списке задач, что мешает посетителям оставить заявку.",
].join("\n\n");

/** Действия второго хода зависят от адресата из чата и фактического ответа canvas read. */
function canvasReply(said: string, last: Json | undefined): Reply | undefined {
  const result = last?.role === "tool" ? textOf(last.content) : undefined;
  const createDashboard = said.includes("Сделай интерактивный дашборд");
  if (createDashboard || said.includes("Переименуй выбранную кнопку в «Окт. 2026»")) {
    const title = "Бронирования туров";
    const content = `<!doctype html>
<html lang="ru"><meta charset="utf-8"><title>Север · Бронирования туров</title>
<style>
body{margin:0;background:#f6f3fb;color:#1b1d2a;font:16px/1.5 Inter,system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:36rem;margin:auto;padding:clamp(16px,5vw,40px)}
h1{font-size:clamp(24px,5vw,34px);line-height:1.2;margin:6px 0 24px}
div{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;cursor:pointer;min-height:44px;padding:6px 16px;border:none;border-radius:10px;background:#ece7f6;color:#1b1d2a}
button[aria-pressed=true]{background:#1f5fae;color:white}
button:focus-visible{outline:2px solid #1f5fae;outline-offset:3px}
p{color:#4d5166;margin:24px 0 12px}
output{font-size:36px;font-weight:650;color:#1b1d2a}
label{display:grid;grid-template-columns:1fr auto;margin-top:16px}
progress{grid-column:1/-1;width:100%;accent-color:#1f5fae}
</style>
<main>Север · 2026<h1>Бронирования туров</h1>
<div><button id="oct" aria-pressed="true">Октябрь</button>
<button id="nov" aria-pressed="false">Ноябрь</button></div>
<p><output>120</output> бронирований</p>
<label>Карелия <b>72</b><progress value="72" max="100"></progress></label>
<label>Алтай <b>48</b><progress value="48" max="100"></progress></label>
</main>
<script>
const buttons = document.querySelectorAll("button");
for (const button of buttons) button.onclick = () => {
  for (const item of buttons) item.setAttribute("aria-pressed", item === button);
  const values = button.id === "nov" ? [54, 96] : [72, 48];
  document.querySelector("output").value = values[0] + values[1];
  document.querySelectorAll("label").forEach((row, i) => {
    row.querySelector("b").textContent = row.querySelector("progress").value = values[i];
  });
};
</script></html>`;
    if (createDashboard) {
      if (result === undefined)
        return { tool: "canvas", args: { action: "create", title, format: "html", content } };
      return {
        text: /\[canvas:[\w-]+\]/.test(result) ? "Дашборд готов на холсте." : "Холст не создан.",
      };
    }

    const target = /Холст Luna · id=([\w-]+) · version=(\d+)/.exec(said);
    if (!target || !said.includes(title) || !said.includes("button:nth-child(1)"))
      return { text: "Не передан выбранный элемент дашборда." };
    const id = target[1];
    const version = Number(target[2]);
    if (result === undefined) return { tool: "canvas", args: { action: "read", id } };
    let doc: Json;
    try {
      doc = JSON.parse(result) as Json;
    } catch {
      return { text: "Не удалось прочитать дашборд." };
    }
    if (
      last?.tool_call_id === "call_canvas_read" &&
      doc.id === id &&
      doc.version === version &&
      doc.content === content
    ) {
      return {
        tool: "canvas",
        args: {
          action: "suggest",
          id,
          version,
          changes: [{ before: "Октябрь", text: "Окт. 2026" }],
        },
      };
    }
    return {
      text:
        last?.tool_call_id === "call_canvas_suggest" && doc.id === id && doc.pending === 1
          ? "Предложила переименовать кнопку."
          : "Не удалось изменить дашборд.",
    };
  }
  if (said.includes(CANVAS.request)) {
    if (result === undefined) {
      return {
        tool: "canvas",
        args: { action: "create", title: CANVAS.title, format: "markdown", content: CANVAS_MD },
      };
    }
    return {
      text: /\[canvas:[\w-]+\]/.test(result) ? "План готов на холсте." : "Холст не создан.",
    };
  }
  if (!said.includes(CANVAS.instruction)) return;
  const target = /Холст Luna · id=([\w-]+) · version=(\d+)/.exec(said);
  if (!target) return { text: "Чат не передал адрес холста." };
  const id = target[1];
  const version = Number(target[2]);
  if (result === undefined) return { tool: "canvas", args: { action: "read", id } };
  let doc: Json;
  try {
    doc = JSON.parse(result) as Json;
  } catch {
    return { text: "Не удалось обработать ответ холста." };
  }
  if (doc.id !== id) return { text: "Ответ относится к другому холсту." };
  if (
    last?.tool_call_id === "call_canvas_read" &&
    doc.version === version &&
    doc.content === CANVAS_MD
  ) {
    return {
      tool: "canvas",
      args: {
        action: "suggest",
        id,
        version,
        changes: [{ start: 0, end: 0, before: CANVAS.before, text: CANVAS.after }],
      },
    };
  }
  return {
    text:
      last?.tool_call_id === "call_canvas_suggest" && doc.pending === 1
        ? "Предложила уточнение на холсте."
        : "Не удалось предложить правку.",
  };
}

function callId(reply: Extract<Reply, { tool: string }>): string {
  if (reply.id) return reply.id;
  return reply.tool === "canvas" ? `call_canvas_${reply.args.action}` : "call_e2e_1";
}

const assignments = [
  {
    request: "проверь продажи за март",
    args: {
      key: "builtin-analyst",
      goal: "Сложи продажи двух отделов",
      done: "Укажи сумму в рублях",
      materials: ["Север 17, Юг 25"],
    },
    result: "Сумма по отделам — 42 рубля.",
    summary: "По проверке аналитика продажи за март составили 42 рубля.",
  },
  {
    request: "Попроси разового специалиста подобрать название отчёта за март",
    args: {
      key: "temporary",
      name: "Специалист",
      instructions: "Придумывай короткие заголовки",
      goal: "Назови отчёт за март",
      done: "Предложи один вариант",
      materials: [],
    },
    result: "Мой вариант — «Итоги марта».",
    summary: "Специалист предложил название «Итоги марта».",
  },
];

/** D7.1. Итог координатора доступен только после возврата ответа исполнителя через delegate. */
function assignmentReply(said: string, last: Json | undefined, tools: string[]): Reply | undefined {
  for (const { request, args, result, summary } of assignments) {
    if (said.includes(args.goal)) return { text: result };
    if (!said.includes(request)) continue;
    if (last?.role === "tool") {
      return {
        text: textOf(last.content).includes(result) ? summary : "Нет результата поручения.",
      };
    }
    if (tools.includes("delegate")) return { tool: "delegate", args };
  }
}

function decide(body: Json): Reply {
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
  const last = messages.at(-1);
  const tools = toolNames(body);
  if (tools.includes("ping")) return { tool: "ping", args: {} };
  const user = [...messages].reverse().find((m) => m.role === "user");
  const said = textOf(user?.content);
  if (
    !tools.length &&
    said.startsWith("{") &&
    said.includes("Следи за новыми PDF в папке «Договоры»")
  ) {
    const { message } = JSON.parse(said);
    if (message !== "В Luna")
      return {
        text: JSON.stringify({
          reply:
            "В закрытом контуре Telegram недоступен. Могу отправить уведомление в чат Luna или сохранить результат в журнале.",
          question: {
            question: "Куда сообщить о договоре?",
            options: ["В Luna", "В журнал"],
            multiple: false,
          },
        }),
      };
    return {
      text: JSON.stringify({
        reply:
          "Для каждого нового PDF Луна проверит сумму договора. Если она **выше 500 000 ₽**, вы получите уведомление в Luna.",
        proposal: {
          title: "Проверка договоров",
          changes: [
            "Отслеживание новых PDF в папке «Договоры»",
            "Проверка суммы и уведомление в Luna",
          ],
          content: {
            schemaVersion: 1,
            settings: {},
            permissions: [],
            dependencies: [],
            graph: {
              nodes: [
                {
                  nodeId: "files",
                  type: "file",
                  label: "Новый PDF",
                  version: 1,
                  config: { folder: "Договоры", pattern: "*.pdf", event: "created" },
                  inputs: {},
                },
                {
                  nodeId: "doc",
                  type: "read",
                  label: "Найти сумму",
                  version: 1,
                  config: { sourceId: "files", extract: "amount" },
                  inputs: {},
                },
                {
                  nodeId: "check",
                  type: "if",
                  label: "Выше порога",
                  version: 1,
                  config: {},
                  inputs: { condition: { kind: "expression", text: "{{doc.amount > 500000}}" } },
                },
                {
                  nodeId: "send",
                  type: "notify",
                  label: "Уведомить",
                  version: 1,
                  config: { target: "chat", text: "Сумма договора выше порога" },
                  inputs: {},
                },
              ],
              edges: [
                { from: { nodeId: "files" }, to: { nodeId: "doc" } },
                { from: { nodeId: "doc" }, to: { nodeId: "check" } },
                { from: { nodeId: "check", port: "yes" }, to: { nodeId: "send" } },
              ],
            },
          },
        },
      }),
    };
  }
  if (!tools.length && said.startsWith("{") && said.includes("Выбери поля журнала D9.4")) {
    const { message } = JSON.parse(said);
    return {
      text: JSON.stringify(
        message.startsWith("Выбери поля журнала D9.4")
          ? {
              reply: "Можно указать несколько полей.",
              question: {
                question: "Что записать в журнал?",
                options: ["Номер договора", "Сумма", "Дата подписания"],
                multiple: true,
              },
            }
          : { reply: `Поля журнала: ${message}` },
      ),
    };
  }
  if (!tools.length && said.startsWith("{") && said.includes("Подготовь схему журнала D9.4")) {
    const data = JSON.parse(said);
    return {
      text: JSON.stringify(
        data.message === "Вручную"
          ? {
              reply: "Проверьте шаги.",
              proposal: {
                title: "Мой журнал",
                changes: ["Добавлен ручной запуск и запись в журнал"],
                content: {
                  schemaVersion: 1,
                  settings: {},
                  permissions: [],
                  dependencies: [],
                  graph: {
                    nodes: [
                      { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
                      {
                        nodeId: "journal",
                        type: "log",
                        version: 1,
                        config: { text: "Проверено" },
                        inputs: {},
                      },
                    ],
                    edges: [{ from: { nodeId: "start" }, to: { nodeId: "journal" } }],
                  },
                },
              },
            }
          : {
              reply: "Уточните запуск",
              question: { question: "Когда запускать запись?", options: ["Вручную", "По времени"] },
            },
      ),
    };
  }
  if (said.includes("Автоматизируй проверку документов D9.4")) {
    if (last?.role !== "tool" && tools.includes("ask_user"))
      return {
        tool: "ask_user",
        id: "ask_folder",
        args: { question: "Где искать новые документы?", options: ["Входящие", "Архив"] },
      };
    if (
      last?.tool_call_id === "ask_folder" &&
      tools.includes("suggest_automation") &&
      textOf(last.content).includes("Входящие")
    ) {
      const node = { version: 1, inputs: {} };
      return {
        tool: "suggest_automation",
        id: "suggest_files",
        args: {
          title: "Разбор документов",
          summary: "Когда во входящих появится PDF, сообщить в этот чат.",
          content: {
            schemaVersion: 1,
            settings: {},
            permissions: [],
            dependencies: [],
            graph: {
              nodes: [
                {
                  ...node,
                  nodeId: "files",
                  type: "file",
                  label: "Новый PDF",
                  config: { folder: "Входящие", pattern: "*.pdf" },
                },
                {
                  ...node,
                  nodeId: "alert",
                  type: "notify",
                  label: "В Luna",
                  config: { text: "Новый документ" },
                },
              ],
              edges: [{ from: { nodeId: "files" }, to: { nodeId: "alert" } }],
            },
          },
        },
      };
    }
    return {
      text:
        last?.tool_call_id === "suggest_files"
          ? "Схему можно проверить перед запуском."
          : "Уточнение недоступно.",
    };
  }
  if (said.includes("Уточни формат D9.4")) {
    if (last?.role !== "tool" && tools.includes("ask_user"))
      return {
        tool: "ask_user",
        args: { question: "В каком формате подготовить отчёт?", options: ["PDF", "Excel"] },
      };
    return {
      text: textOf(last?.content).includes("Markdown")
        ? "Подготовлю Markdown."
        : "Не получил ответ.",
    };
  }

  if (!tools.length && said.startsWith("{") && said.includes("По утрам в будни D9.3")) {
    if (messages.filter((m) => m.role !== "system" && m.role !== "developer").length !== 1)
      return { text: "Передана история." };
    return {
      text: JSON.stringify({
        kind: "reminder",
        title: "Встреча",
        text: "Пора на встречу",
        rule: { type: "repeat", days: [1, 2, 3, 4, 5], time: "08:45" },
        delivery: "local",
      }),
    };
  }
  if (!tools.length && said.startsWith("{") && said.includes("Проверка релиза Nova")) {
    if (
      messages.filter((m) => m.role !== "system" && m.role !== "developer").length !== 1 ||
      !said.includes("Опубликованы веса Nova")
    )
      return { text: "Отсутствует текст источника или передана история." };
    return { text: JSON.stringify([[0, true, "nova-release", "Вышла новая модель Nova."]]) };
  }
  if (said.includes("Только релизы D9.3")) {
    if (last?.role === "tool") return { text: "Можно проверить условие на примере." };
    return {
      tool: "schedule_task",
      args: {
        kind: "reminder",
        type: "event",
        source: "file",
        folder: ".",
        pattern: "*.txt",
        file_event: "created",
        interval_seconds: 10,
        condition: "semantic",
        condition_text: "Проверка релиза Nova. Учитывай только состоявшийся выпуск.",
        task_title: "Выход модели",
        text: "Доступна новая модель.",
      },
    };
  }
  if (said.includes("Контроль продаж D9.3")) {
    if (last?.role === "tool") return { text: "Проверьте правило на примере." };
    return {
      tool: "schedule_task",
      args: {
        kind: "reminder",
        type: "event",
        source: "file",
        folder: ".",
        pattern: "*.csv",
        file_event: "written",
        interval_seconds: 10,
        condition: "csv",
        threshold: 10,
        task_title: "Контроль продаж",
        text: "Продажи отстают от плана.",
      },
    };
  }
  if (said.includes("Напомни через 2 секунды")) {
    if (last?.role === "tool") return { text: "Подтвердите напоминание." };
    return {
      tool: "schedule_task",
      args: {
        kind: "reminder",
        type: "once",
        in_seconds: 2,
        task_title: "Пауза",
        text: "Пора отдохнуть!",
      },
    };
  }
  if (said.includes("Напомни выпить кофе через 2 минуты")) {
    if (last?.role === "tool") return { text: "Кофе через две минуты." };
    return {
      tool: "schedule_task",
      args: {
        kind: "reminder",
        type: "once",
        in_minutes: 2,
        task_title: "Кофе",
        text: "Пора выпить кофе!",
      },
    };
  }
  if (said.includes("Не напоминай про тренировку")) {
    if (last?.role !== "tool") return { tool: "list_schedules", args: {} };
    const result = textOf(last.content);
    if (result.includes('"deleted":true')) return { text: "Тренировка отменена." };
    if (!result.includes('"tasks":')) return { text: "Изменение не выполнено." };
    const parsed = JSON.parse(result.slice(result.indexOf("{"), result.lastIndexOf("}") + 1));
    const task = parsed.tasks.find((item: Json) => item.title === "Тренировка");
    if (!task) return { text: "Расписание не найдено." };
    return {
      tool: "change_schedule",
      id: "delete-workout",
      args: { id: task.id, revision: task.revision, action: "delete" },
    };
  }
  if (said.includes("Напоминай про тренировку по понедельникам")) {
    if (last?.role === "tool") return { text: "Подтвердите тренировку." };
    return {
      tool: "schedule_task",
      args: {
        kind: "reminder",
        type: "repeat",
        days: [1],
        time: "10:00",
        task_title: "Тренировка",
        text: "Пора потренироваться!",
      },
    };
  }
  if (said.includes("Проверь отчёт по продажам.")) return { text: "Отчёт D9 проверен." };
  if (said.includes("Каждый понедельник проверяй отчёт D9")) {
    if (last?.role === "tool") return { text: "Проверьте расписание." };
    return {
      tool: "schedule_task",
      args: {
        type: "repeat",
        days: [1],
        time: "09:00",
        task_title: "Утренний отчёт",
        text: "Проверь отчёт по продажам.",
      },
    };
  }
  // D8. Цитируем только метки из окна вложений или фактической выдачи инструмента.
  if (said.includes("Сверь план и проверь журнал")) {
    if (last?.role === "tool") return { text: "В журнале нет отклонений." };
    return {
      tool: "read_file",
      args: { file_path: "Проверка.log" },
      comment: said.includes("[S4] Орёл;[S5] 100;[S6] 82")
        ? "В Орле отставание **18 единиц** [S4–S6]."
        : "Нет данных.",
    };
  }
  if (said.includes("D8-recognized"))
    return { text: said.includes("8200") ? "Сумма 8200 [S1]" : "Не вижу текст." };
  if (
    said.includes("В каком городе самое большое отставание от плана?") &&
    said.includes("[S4] Орёл;[S5] 100;[S6] 82")
  )
    return {
      text: "Самое большое отставание от плана — в **Орле: 18 единиц** (план — 100, факт — 82).\n\nИсточник: файл «Продажи.csv» — данные по Орлу [S4–S6].",
    };
  if (said.includes("D8-image project") && last?.role !== "tool")
    return {
      tool: "read_file",
      args: { file_path: said.includes("pixel.jpeg") ? "pixel.jpeg" : "pixel.png" },
    };
  if (said.includes("D8-image")) return { text: "Изображение просмотрено." };
  if (said.includes("D8-details")) {
    if (last?.role !== "tool") return { tool: "search_documents", args: { query: "142" } };
    if (textOf(last.content).includes("PAY-408"))
      return { tool: "search_documents", args: { path: "Продажи.csv" } };
    return { text: "Платёж отклонён из-за превышения времени ожидания. Код **PAY-408** [S1]." };
  }
  if (said.includes("D8-viewed")) {
    const result = last?.role === "tool" ? textOf(last.content) : undefined;
    if (said.includes("заказа 142")) {
      if (result === undefined)
        return {
          tool: "grep",
          args: { pattern: "PAY-408", path: "Оплата.log", output_mode: "content" },
        };
      if (result.includes("Оплата.log:142:") && result.includes("PAY-408"))
        return {
          id: "call_order_plan",
          comment: "Нашла запись об оплате.",
          tool: "write_todos",
          args: { todos: [{ content: "Проверить оплату", status: "completed" }] },
        };
      return { text: result.includes("plan updated: 1/1") ? "Ошибка PAY-408" : "Нет результата." };
    }
    if (said.includes("D8-viewed project")) {
      // Девять файлов не помещаются в одну порцию поиска.
      const cursor = /"cursor":"([^"]+)"/.exec(result ?? "")?.[1];
      if (result === undefined || cursor)
        return {
          id: cursor ? "call_samples_more" : "call_samples",
          tool: "search_documents",
          args: { query: "LUNA_D2_OFFLINE", path: "samples", cursor },
        };
    }
    return { text: "Проверка завершена." };
  }
  const sourceTest = /D8-check (project|attachments|both)(?: (\S+))?/.exec(said);
  if (sourceTest) {
    if (sourceTest[1] !== "attachments" && last?.role !== "tool")
      return {
        tool: "search_documents",
        args: { query: "LUNA_D2_OFFLINE", path: sourceTest[2] ?? "." },
      };
    const evidence = sourceTest[1] === "project" ? "" : said;
    const snippets = `${evidence}\n${last?.role === "tool" ? textOf(last.content) : ""}`;
    const refs = Array.from(
      snippets.matchAll(/\[S\d+\][^[]*?LUNA_D2_OFFLINE/g),
      (m) => `${m[0].split("]")[0]}]`,
    );
    return {
      text: `Снижение на 18% ${refs.join(" и ")}. Пример \`[S1]\`. Без подтверждения [S9999].`,
    };
  }
  const assignment = assignmentReply(said, last, tools);
  if (assignment) return assignment;
  if (tools.includes("canvas")) {
    const reply = canvasReply(said, last);
    if (reply) return reply;
  }
  if (last?.role === "tool") return { text: "Готово: файл записан." };
  if (said.includes("Собери документы по квартирам")) {
    return {
      text: "Готовы [отчёт](report.txt), [смета](Смета%20ремонта.xlsx), [список](Осмотр.docx), [тарифы](Тарифы.pdf) и [данные](Данные.csv).",
    };
  }
  if (said.includes("D32-start") && tools.includes("task")) {
    return { tool: "task", args: { subagent_type: "researcher", description: "D32-child" } };
  }
  if (said.includes("Опубликуй контрольный отчёт")) {
    const hasImage =
      Array.isArray(user?.content) && user.content.some((part: Json) => part?.type === "image_url");
    if (!said.includes("D2-421") || !hasImage || !tools.includes("publish_file")) {
      return { text: "Отсутствует таблица, изображение или инструмент публикации." };
    }
    return { tool: "publish_file", args: { path: "report.txt" } };
  }
  const file = /напиши файл\s+(\S+)/i.exec(said);
  if (file !== null && tools.includes("write_file")) {
    const content = file[1]?.endsWith(".md") ? NOTES_MD : "привет из e2e\n";
    return { tool: "write_file", args: { file_path: file[1], content } };
  }
  if (/расскажи/i.test(said)) return { text: LONG_MD };
  return { text: `Ответ Luna: ${said.trim().slice(0, 40)}` };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const USAGE = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };

/** Ответ потоком SSE в формате OpenAI Chat Completions. */
function streamReply(res: ServerResponse, reply: Reply): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (chunk: Json) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", model: FAKE_MODEL };
  if ("text" in reply) {
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  } else {
    send({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: reply.comment,
            tool_calls: [
              {
                index: 0,
                id: callId(reply),
                type: "function",
                function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
              },
            ],
          },
        },
      ],
    });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  }
  send({ ...base, choices: [], usage: USAGE });
  res.end("data: [DONE]\n\n");
}

/** Ответ одним JSON (без `stream`). */
function jsonReply(res: ServerResponse, reply: Reply): void {
  const message =
    "text" in reply
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: reply.comment ?? null,
          tool_calls: [
            {
              id: callId(reply),
              type: "function",
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
            },
          ],
        };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion",
      model: FAKE_MODEL,
      choices: [
        {
          index: 0,
          message,
          finish_reason: "text" in reply ? "stop" : "tool_calls",
        },
      ],
      usage: USAGE,
    }),
  );
}

export async function startFakeModel(): Promise<FakeModel> {
  let inFlight = 0;
  let calls = 0;
  let requests = 0;
  let observe: ((turn: ModelTurn) => void) | undefined;
  let maxInFlight = 0;
  let lastUser = "";
  const holds = new Map<string, Gate>();
  let afterTool: Gate | null = null;
  const failing = new Set<string>();

  const server = createServer((req, res) => {
    void (async () => {
      requests++;
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: FAKE_MODEL, object: "model", context_length: 32768 }],
          }),
        );
        return;
      }
      if (req.method !== "POST" || url !== "/v1/chat/completions") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw) as Json;
        const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
        observe?.({
          users: messages.filter((m) => m.role === "user").map((m) => textOf(m.content)),
          system: messages
            .filter((m) => m.role === "system")
            .map((m) => textOf(m.content))
            .join("\n"),
          tools: toolNames(body),
          contains: (marker) => raw.includes(marker),
        });
        const said = messages.map((m) => (m.role === "user" ? textOf(m.content) : "")).join("\n");
        lastUser = textOf(messages.findLast((m) => m.role === "user")?.content).slice(0, 16384);
        for (const [marker, gate] of holds) {
          if (said.includes(marker)) await gate.wait();
        }
        if (messages.at(-1)?.role === "tool" && afterTool !== null) await afterTool.wait();
        if ([...failing].some((marker) => said.includes(marker))) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "модель не загружена на сервере" } }));
          return;
        }
        const reply = decide(body);
        if (body.stream === true) streamReply(res, reply);
        else jsonReply(res, reply);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      } finally {
        inFlight -= 1;
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    calls: () => calls,
    requests: () => requests,
    observe(listener) {
      observe = listener;
    },
    lastUser: () => lastUser,
    hold(marker) {
      const gate = new Gate();
      holds.set(marker, gate);
      return gate;
    },
    failOn(marker) {
      failing.add(marker);
    },
    holdAfterTool() {
      afterTool = new Gate();
      return afterTool;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const gate of holds.values()) gate.open();
        afterTool?.open();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
