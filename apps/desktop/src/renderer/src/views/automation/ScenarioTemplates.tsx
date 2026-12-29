/** @jsxImportSource react */
import type {
  AutomationConfig,
  AutomationInputs,
  AutomationNode,
  AutomationVersion,
} from "@luna/protocol";
import { useState } from "react";
import { BlockIcon } from "./Glyph.tsx";

type Part = [
  type: string,
  label: string,
  config?: AutomationConfig,
  inputs?: AutomationInputs,
  port?: string,
  fromStep?: number,
];
const field = (index: number, name: string, fallback?: string) => ({
  kind: "field" as const,
  nodeId: `step${index}`,
  field: name,
  ...(fallback === undefined ? {} : { default: fallback }),
});
const manual: Part = ["manual", "По кнопке"];
const webhook: Part = ["webhook", "Входящий заказ"];
const form = (fields: string): Part => ["form", "Новая заявка", { fields }];
const file = (pattern: string): Part => ["file", "Файлы проекта", { folder: ".", pattern }];
const read: Part = ["read", "Прочитать документ", { sourceId: "step1" }];
const log = (text: string, port = "out"): Part => ["log", text, { text }, {}, port];
const table = (name: string, key: string, value: string, index = 1, port = "out"): Part => [
  "records",
  `Записать в «${name}»`,
  { table: name, operation: "upsert" },
  { key: field(1, key), value: field(index, value) },
  port,
];
const approve: Part = [
  "approval",
  "Проверить сумму",
  {
    prompt: "Подтвердить сумму заказа?",
    fields: [{ name: "amount", type: "number", editable: true }],
  },
  { amount: field(1, "amount") },
];
const rss = (url: string): Part => ["rss", "Новая публикация", { url }];
const prompt = (label: string, from = 1, name = "text"): Part => [
  "summarize",
  label,
  { prompt: label, cache: true },
  { text: field(from, name) },
];
const everyDay: Part = [
  "schedule",
  "По будням",
  { rule: { type: "repeat", time: "09:00", days: [1, 2, 3, 4, 5] } },
];
const runText = (text: string): Part => ["template", "Исходный текст", { text }];
const recipes: [string, string, ...Part[]][] = [
  [
    "Заказ с согласованием",
    "Вебхук с полями id и amount → проверка суммы → таблица",
    webhook,
    approve,
    table("Заказы", "id", "amount", 2, "approved"),
  ],
  [
    "Заявки с сайта",
    "Собрать имя и запрос в таблице по адресу почты",
    form("email, name, message"),
    [
      "records",
      "Записать в «Заявки»",
      { table: "Заявки", operation: "upsert" },
      {
        key: field(1, "email"),
        value: { kind: "expression", text: "{{step1.name}} · {{step1.message}}" },
      },
    ],
  ],
  [
    "Проверка договоров",
    "Прочитать PDF из папки и выделить условия · нужна модель",
    file("*.pdf"),
    read,
    prompt("Перечисли сроки и условия оплаты договора", 2),
  ],
  [
    "Сумма договора",
    "PDF → сумма свыше 500 000 ₽ на согласование, остальные в таблицу",
    ["file", "Новый файл", { folder: ".", pattern: "*.pdf" }],
    ["read", "Найти сумму", { sourceId: "step1", extract: "amount" }],
    ["if", "Условие", {}, { condition: { kind: "expression", text: "{{step2.amount > 500000}}" } }],
    [
      "approval",
      "Согласовать",
      {
        prompt: "Подтвердить сумму договора?",
        fields: [{ name: "amount", type: "number", editable: false }],
      },
      { amount: field(2, "amount") },
      "yes",
    ],
    [
      "records",
      "В таблицу",
      { table: "Договоры", operation: "upsert" },
      { key: field(1, "path"), value: field(2, "amount") },
      "no",
      3,
    ],
  ],
  [
    "Релизы OpenAI",
    "RSS → короткая сводка · нужна сеть и модель",
    rss("https://openai.com/news/rss.xml"),
    prompt("Опиши, что нового в публикации", 1, "title"),
  ],
  [
    "План продаж",
    "Отслеживать новые строки CSV и сохранять данные по файлу",
    ["table", "Строки CSV", { folder: ".", pattern: "*.csv" }],
    table("Продажи", "path", "row"),
  ],
  [
    "Согласование сметы",
    "Открыть смету и принять решение по документу",
    file("*смета*.pdf"),
    read,
    ["approval", "Проверка", { prompt: "Утвердить смету?" }, { fileName: field(1, "path") }],
    log("Смета утверждена", "approved"),
  ],
  [
    "Выручка за неделю",
    "Пример расчёта суммы по строкам. Числа можно заменить",
    manual,
    runText("1500\n2100\n3200"),
    ["sum", "Общая сумма", { arg: "Сумма" }, { value: field(2, "text") }],
  ],
  [
    "Отзывы клиентов",
    "Запомнить отзыв и сформулировать ответ · нужна модель",
    form("email, message"),
    table("Отзывы", "email", "message"),
    prompt("Подготовь ответ на отзыв", 1, "message"),
  ],
  [
    "План на сегодня",
    "Собрать список из файла задач по будням",
    everyDay,
    ["read", "Прочитать список", { path: "Задачи.txt" }],
    ["checklist", "Список на день", { arg: "Сегодня" }, { value: field(2, "text") }],
  ],
  [
    "Новый релиз проекта",
    "GitHub Releases → журнал · нужна сеть",
    rss("https://github.com/n8n-io/n8n/releases.atom"),
    ["log", "Название версии", {}, { text: field(1, "title") }],
  ],
  [
    "Заметки ко встрече",
    "Выделить договорённости из заметки · нужна модель",
    file("*.md"),
    read,
    prompt("Составь список решений и ответственных", 2),
  ],
  [
    "Срок отчёта",
    "Показать запрос подтверждения по будням",
    everyDay,
    ["approval", "Отчёт", { prompt: "Отчёт отправлен?" }],
    log("Отправка подтверждена", "approved"),
  ],
  [
    "Контакты из писем",
    "Найти адрес в тексте из формы",
    form("text"),
    [
      "extractContact",
      "Адрес для ответа",
      { arg: "Электронная почта" },
      { value: field(1, "text") },
    ],
  ],
  [
    "Очистка списка",
    "Убрать повторы и отсортировать строки",
    manual,
    runText("Псков\nОрёл\nПсков"),
    ["dedupe", "Без повторений", {}, { value: field(2, "text") }],
    ["order", "По алфавиту", {}, { value: field(3, "items") }],
  ],
  [
    "Новый платёж",
    "Сохранить сумму по номеру заказа без дублей",
    webhook,
    table("Платежи", "id", "amount"),
  ],
  [
    "Скидка на заказ",
    "Пересчитать сумму и сохранить результат по номеру",
    webhook,
    ["increase", "Скидка 10 %", { arg: "-10" }, { value: field(1, "amount") }],
    table("Скидки", "id", "value", 2),
  ],
  [
    "Отложенная проверка",
    "Через 15 минут запросить решение",
    ["delay", "Через 15 минут", { seconds: 900 }],
    ["approval", "Проверка", { prompt: "Продолжить работу?" }],
    log("Готово", "approved"),
  ],
  [
    "Передать в CRM",
    "Подтвердить сумму и отправить POST. Укажите адрес CRM",
    webhook,
    approve,
    ["wrapJson", "Собрать JSON", { arg: "amount" }, { value: field(2, "amount") }, "approved"],
    ["request", "Записать в CRM", { method: "POST" }, { body: field(3, "value") }],
  ],
];
export const templates = recipes.map(([title, hint, ...steps]) => {
  const content: AutomationVersion = {
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: { nodes: [], edges: [] },
  };
  for (const [
    i,
    [type, label, config = {}, inputs = {}, port = "out", fromStep],
  ] of steps.entries()) {
    const node: AutomationNode = {
      nodeId: `step${i + 1}`,
      type,
      version: 1,
      label,
      config,
      inputs,
    };
    content.graph.nodes.push(node);
    if (i)
      content.graph.edges.push({
        from: { nodeId: `step${fromStep ?? i}`, port },
        to: { nodeId: node.nodeId, port: "in" },
      });
  }
  return { title, hint, content };
});

export function ScenarioTemplates({
  onChoose,
}: {
  onChoose: (content: AutomationVersion, title: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [offline, setOffline] = useState(false);
  const visible = templates
    .filter(
      (r) =>
        !offline ||
        !r.content.graph.nodes.some((n) =>
          ["rss", "web", "request", "summarize", "agent", "email", "calendar"].includes(n.type),
        ),
    )
    .filter((r) => `${r.title} ${r.hint}`.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="ae-template-list">
      <input
        type="search"
        value={query}
        placeholder="Поиск шаблонов"
        aria-label="Поиск шаблонов"
        onChange={(e) => setQuery(e.target.value)}
      />
      <label>
        <input type="checkbox" checked={offline} onChange={(e) => setOffline(e.target.checked)} />{" "}
        Без сети и модели
      </label>
      {!visible.length && <p role="status">Попробуйте другое название или действие.</p>}
      {visible.map(({ content, title, hint }) => (
        <div className="ae-option" key={title}>
          <button type="button" onClick={() => onChoose(structuredClone(content), title)}>
            <BlockIcon type={content.graph.nodes[0]?.type ?? "manual"} />
            <span>
              <strong>{title}</strong>
              <small>{hint}</small>
            </span>
          </button>
        </div>
      ))}
    </div>
  );
}
