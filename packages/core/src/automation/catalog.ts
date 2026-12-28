import type { AutomationGraph } from "@luna/protocol";

/** Trusted definitions are supplied by the server, never by the graph being checked. */
export type AutomationFieldKind =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "file"
  | "table"
  | "list"
  | "object"
  | "any";
export type AutomationField = { type: AutomationFieldKind; optional?: boolean; many?: boolean };
export type AutomationDefinition = {
  type: string;
  version: number;
  title: string;
  category: string;
  trigger?: boolean;
  ports: readonly string[];
  accept?: readonly string[];
  inputs?: Readonly<Record<string, AutomationField>>;
  outputs?: Readonly<Record<string, AutomationField>>;
  requires: readonly string[];
  body?: AutomationGraph;
  unavailable?: string;
};
export type AutomationCatalog = ReadonlyMap<string, AutomationDefinition>;
export function automationKey(type: string, version: number) {
  return `${type}@${version}`;
}

const list: AutomationDefinition[] = [];
function add(
  category: string,
  entries: Record<string, string>,
  requires: string[] = [],
  trigger = false,
) {
  for (const [type, title] of Object.entries(entries)) {
    const ports =
      type === "if"
        ? ["yes", "no"]
        : type === "loop"
          ? ["body", "done"]
          : type === "switch"
            ? ["default"]
            : ["out"];
    list.push({ type, version: 1, title, category, trigger, ports, requires });
  }
}
add(
  "События и время",
  {
    manual: "Вручную",
    interval: "Каждые",
    schedule: "По расписанию",
    delay: "Через",
    signal: "Сигнал программы",
  },
  [],
  true,
);
add("События и время", { file: "Изменение файлов", table: "Новые строки" }, ["read"], true);
add("События и время", { web: "Изменение страницы", rss: "Публикация в ленте" }, ["network"], true);
add("События и время", { telegram: "Входящее сообщение" }, ["telegram"], true);
add("События и время", { wait: "Подождать" });
add("Логика", {
  if: "Если",
  filter: "Фильтр",
  switch: "Выбор",
  loop: "Цикл",
  break: "Прервать",
  continue: "Пропустить",
  parallel: "Параллельно",
  join: "Соединить",
  collect: "Собрать",
  catch: "При ошибке",
});
add("Данные", {
  transform: "Сопоставить поля",
  calculate: "Расчёт",
  template: "Шаблон текста",
  log: "Записать в журнал",
});
add("Файлы", { read: "Прочитать файл", ocr: "Распознать текст" }, ["read"]);
add("Файлы", { write: "Создать файл", move: "Переместить", csv: "Добавить строку CSV" }, ["write"]);
add("Уведомления", { notify: "Уведомить" }, ["notify"]);
add("Сервисы", { request: "Запрос API", calendar: "Календарь", email: "Письмо" }, ["network"]);
add(
  "Luna и ИИ",
  {
    ai: "Запрос к модели",
    analyze: "Анализ",
    semantic: "Условие по смыслу",
    classify: "Классификация",
    extract: "Извлечь поля",
    summarize: "Сводка",
    verify: "Проверить результат",
  },
  ["model"],
);
add("Luna и ИИ", { agent: "Поручить агенту", team: "Команда агентов" }, ["model", "agent"]);
add("Мои блоки", { code: "Код в изоляции" }, ["code"]);

/** No file discovery, model access or tool startup when browsing. */
export function automationCatalog(extra: readonly AutomationDefinition[] = []): AutomationCatalog {
  const map = new Map<string, AutomationDefinition>();
  for (const d of [...list, ...extra]) {
    const key = automationKey(d.type, d.version);
    if (map.has(key)) throw new Error("duplicate_block");
    map.set(key, structuredClone(d));
  }
  return map;
}
