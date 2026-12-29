import type { AutomationCard, AutomationConfig } from "@luna/protocol";

type Preset = [id: string, type: string, title: string, hint: string, config: AutomationConfig];
const presets: Preset[] = [
  [
    "mailbox",
    "file",
    "Новое письмо",
    "Файлы .eml в папке проекта. Добавьте «Прочитать файл»",
    { pattern: "*.eml" },
  ],
  ["pdf", "file", "Новый документ PDF", "Документ в выбранной папке", { pattern: "*.pdf" }],
  ["csv", "file", "Новая таблица", "CSV в папке проекта", { pattern: "*.csv" }],
  ["removed", "file", "Файл удалён", "Отследить удаление файла", { event: "deleted" }],
  ["batch", "file", "Новые файлы в папке", "Включая все подпапки", { recursive: true }],
  [
    "monthly",
    "schedule",
    "Раз в месяц",
    "Первого числа в 09:00",
    { rule: { type: "cron", cron: "0 9 1 * *" } },
  ],
  [
    "morning",
    "schedule",
    "Каждое утро",
    "Ежедневное расписание",
    { rule: { type: "repeat", days: [0, 1, 2, 3, 4, 5, 6], time: "07:00" } },
  ],
  [
    "telegram",
    "signal",
    "Сообщение в Telegram",
    "Подключите бота и выберите чат для сообщений",
    { name: "telegram" },
  ],
  ["release", "rss", "Релиз GitHub", "Подставьте ссылку на ленту релизов проекта", { url: "" }],
  [
    "intent",
    "classify",
    "Разобрать обращение",
    "Разделить обращения по теме",
    { prompt: "Определи тему обращения", labels: ["Поддержка", "Продажи", "Другое"], cache: true },
  ],
  [
    "sentiment",
    "classify",
    "Оценить отзыв",
    "Определить тональность текста",
    {
      prompt: "Определи тональность отзыва",
      labels: ["Положительный", "Нейтральный", "Отрицательный"],
      cache: true,
    },
  ],
  [
    "urgency",
    "classify",
    "Оценить срочность",
    "Определить приоритет сообщения",
    { prompt: "Определи срочность", labels: ["Высокий", "Обычный"], cache: true },
  ],
  [
    "reply",
    "ai",
    "Подготовить ответ",
    "Черновик на основе входящего сообщения",
    { prompt: "Подготовь деловой ответ на письмо. Не добавляй вымышленных фактов." },
  ],
  [
    "translate",
    "ai",
    "Перевести",
    "Перевод с сохранением форматирования",
    { prompt: "Переведи текст на английский язык, сохрани форматирование.", cache: true },
  ],
  [
    "amount",
    "extract",
    "Сумма из договора",
    "Извлечь сумму и валюту",
    {
      prompt: "Извлеки сумму и валюту договора",
      fields: { amount: "number", currency: "string" },
      cache: true,
    },
  ],
  ["each", "loop", "Для каждого элемента", "Обработать элементы списка", { kind: "each" }],
  [
    "until",
    "loop",
    "До выполнения условия",
    "Остановить цикл по логическому условию",
    { kind: "until" },
  ],
  [
    "quiet",
    "collect",
    "После тишины",
    "Собрать за минуту после последнего события",
    { window: { kind: "quiet", ms: 60000 } },
  ],
  [
    "count",
    "collect",
    "Собрать пачку",
    "Дождаться десяти результатов",
    { window: { kind: "count", n: 10 } },
  ],
  [
    "first",
    "join",
    "Первая успешная ветвь",
    "Принять первый успешный результат",
    { mode: "first" },
  ],
  [
    "route",
    "switch",
    "Все совпадения",
    "Исполнить каждую подходящую ветвь",
    { cases: ["a", "b"], mode: "all" },
  ],
  ["fileRef", "read", "Ссылка на файл", "Получить файл без извлечения текста", { as: "file" }],
  ["report", "csv", "Добавить в отчёт", "Записать строку в CSV", { path: "Отчёт.csv" }],
  ["note", "write", "Сохранить заметку", "Создать файл Markdown в проекте", { path: "Заметка.md" }],
  ["byKey", "records", "Найти по ключу", "Одна запись таблицы Luna", { operation: "get" }],
  ["list", "records", "Прочитать таблицу", "Получить строки таблицы Luna", { operation: "list" }],
  ["remove", "records", "Удалить запись", "По ключу из таблицы Luna", { operation: "delete" }],
  ["post", "request", "Отправить HTTP POST", "Создать запись через API", { method: "POST" }],
  ["put", "request", "Заменить через HTTP PUT", "Передать объект целиком", { method: "PUT" }],
  [
    "patch",
    "request",
    "Обновить через HTTP PATCH",
    "Передать изменённые поля",
    { method: "PATCH" },
  ],
  [
    "delete",
    "request",
    "Удалить через HTTP DELETE",
    "Удалить ресурс через API",
    { method: "DELETE" },
  ],
  [
    "task",
    "records",
    "Создать задачу",
    "Сохранить поручение в таблице Luna",
    { operation: "upsert", table: "Задачи" },
  ],
  [
    "saveDraft",
    "records",
    "Черновик письма",
    "Записать текст в локальную таблицу",
    { operation: "upsert", table: "Черновики" },
  ],
  ["avg", "sum", "Среднее значение", "По списку чисел", { arg: "Среднее" }],
  ["contact", "extractContact", "Найти ссылку", "Первая ссылка в тексте", { arg: "Ссылка" }],
  ["today", "addDays", "Вчерашняя дата", "Вычесть день из даты ГГГГ-ММ-ДД", { arg: "-1" }],
  ["html", "trim", "Убрать теги HTML", "Получить текст без разметки", { arg: "Теги HTML" }],
];
type PresetCard = AutomationCard & {
  preset?: { id: string; hint: string; config: AutomationConfig };
};
export const presetOf = (card: Pick<AutomationCard, "type" | "version">) =>
  (card as PresetCard).preset;
export function withPresets(cards: AutomationCard[]) {
  const byType = new Map(cards.filter((c) => c.version === 1).map((c) => [c.type, c]));
  const result: PresetCard[] = cards.filter(
    (c) => c.type !== "telegram" || !byType.has("signal") || !c.unavailable,
  );
  for (const [id, type, title, hint, config] of presets) {
    const card = byType.get(type);
    if (!card) continue;
    result.push({
      ...card,
      ...(id === "telegram"
        ? card.telegramUnavailable
          ? { unavailable: "Telegram отключён в этой установке" }
          : { setup: "Требуется подключённый бот" }
        : {}),
      title,
      preset: { id, hint, config },
    });
  }
  return result;
}
