import { EventRule } from "@luna/protocol";
import { defaultInterval, SEMANTIC_DATA } from "../../extensions/schedule-event.ts";
import { webUrl } from "../../server/events/web-http.ts";
import type { Host, Option } from "./host.ts";

type Source = EventRule["source"];
type Condition = EventRule["condition"];

async function sourceInput(h: Host, old?: Source): Promise<Source | null> {
  const options: Option[] = [["file", "Файлы проекта"]];
  if (!h.closed && !h.offline) options.push(["web", "Публичный сайт"]);
  options.push(["signal", "Сигнал через локальный API"]);
  const type = await h.pick("Источник события", options, old?.type);
  if (type === "signal") {
    const name = await h.input("Точное имя сигнала", old?.type === type ? old.name : "");
    return name ? { type, name } : null;
  }
  if (type === "web") {
    const web = old?.type === type ? old : undefined;
    let url: string | null;
    for (;;) {
      url = await h.input(
        "Публичная страница или лента",
        web?.url,
        "https:// без логина, пароля и токенов",
      );
      if (!url) return null;
      if (webUrl(url)) break;
      await h.review(
        "Проверьте адрес",
        "Укажите публичный адрес https:// без логина, пароля и секретных параметров.",
      );
    }
    const mode = await h.pick(
      "Что отслеживать",
      [
        ["posts", "Новые публикации"],
        ["change", "Изменения страницы"],
      ],
      web?.mode,
    );
    return mode === "posts" || mode === "change" ? { type, url, mode } : null;
  }
  if (type !== "file") return null;
  const file = old?.type === type ? old : undefined;
  const folder = await h.input(
    "Папка в проекте",
    file?.folder ?? ".",
    "Точка означает корень проекта",
  );
  if (!folder) return null;
  const pattern = await h.input(
    "Маска имени файла",
    file?.pattern ?? "*",
    "Например *.pdf или * для всех файлов",
  );
  if (!pattern) return null;
  const event = await h.pick(
    "Когда срабатывать",
    [
      ["written", "Файл создан или изменён"],
      ["created", "Файл создан"],
      ["changed", "Файл изменён"],
      ["deleted", "Файл удалён"],
    ],
    file?.event,
  );
  if (event !== "written" && event !== "changed" && event !== "created" && event !== "deleted")
    return null;
  const scope = await h.pick(
    "Где искать файлы",
    [
      ["folder", "Только в этой папке"],
      ["tree", "Включая вложенные папки"],
    ],
    file?.recursive ? "tree" : "folder",
  );
  return scope ? { type, folder, pattern, event, recursive: scope === "tree" } : null;
}

async function conditionInput(h: Host, source: Source, old?: Condition): Promise<Condition | null> {
  const options: Option[] = [
    ["always", "Каждое событие"],
    ["contains", "Содержит фразу"],
    ["any", "Любое из слов"],
    ["all", "Все слова"],
  ];
  if (source.type === "file" && source.event !== "deleted")
    options.push(["csv", "CSV · отставание от плана"]);
  options.push(["semantic", "По смыслу · модель чата"]);
  const type = await h.pick("Условие", options, old?.type);
  if (type === "always") return { type };
  if (type === "semantic") {
    let value = old?.type === type ? old.text : "";
    for (;;) {
      const text = await h.input(
        "Условие своими словами",
        value,
        "Одна строка до 512 символов. Без секретов.",
      );
      if (text === null) return null;
      value = text.trim();
      if (value && value.length <= 512 && !/\p{Cc}/u.test(value)) return { type, text: value };
      await h.review("Проверьте условие", "Введите от 1 до 512 символов в одну строку.");
    }
  }
  if (type === "csv") {
    const value = await h.input(
      "Отставание строго больше, %",
      old?.type === type ? String(old.threshold) : "",
      "От 0 до 100 · столбцы Город, План, Факт",
    );
    return value?.trim() ? { type, threshold: Number(value.replace(",", ".")) } : null;
  }
  if (type !== "any" && type !== "all" && type !== "contains") return null;
  const text = await h.input(
    type === "contains" ? "Фраза" : "Слова через запятую · без учёта регистра",
    old && "text" in old && old.type !== "semantic" ? old.text : "",
  );
  return text ? { type, text } : null;
}

export async function editCondition(
  h: Host,
  { source, intervalSeconds }: Pick<EventRule, "source" | "intervalSeconds">,
  old?: Condition,
): Promise<EventRule | null> {
  const condition = await conditionInput(h, source, old);
  if (!condition) return null;
  const result = EventRule.safeParse({ type: "event", source, intervalSeconds, condition });
  if (result.success) return result.data;
  const field = result.error.issues[0]?.path[0];
  const hint =
    field === "intervalSeconds"
      ? "Укажите целое число секунд в пределах диапазона."
      : field === "condition"
        ? "Проверьте условие. В списке не должно быть пустых слов. Для CSV укажите процент от 0 до 100."
        : "Проверьте источник. Для файлов укажите папку внутри проекта и маску без пути.";
  await h.review("Не удалось задать событие", hint);
  return null;
}

export async function eventInput(h: Host, old?: EventRule): Promise<EventRule | null> {
  const source = await sourceInput(h, old?.source);
  if (!source) return null;
  let intervalSeconds = defaultInterval(source.type);
  if (source.type !== "signal") {
    const value = await h.input(
      "Интервал проверки в секундах",
      String(old?.source.type === source.type ? old.intervalSeconds : intervalSeconds),
      source.type === "file" ? "От 10 до 86400" : "От 60 до 604800",
    );
    if (!value) return null;
    intervalSeconds = Number(value);
  }
  return editCondition(h, { source, intervalSeconds }, old?.condition);
}

export function previewLabel(rule: EventRule) {
  if (rule.condition.type !== "semantic") return "Проверить условие";
  return rule.source.type === "signal" ? "Пример запроса API" : "Проба с моделью";
}

export function eventHint(rule: EventRule) {
  if (rule.condition.type !== "semantic") return "";
  if (rule.source.type === "signal") return SEMANTIC_DATA;
  return `${SEMANTIC_DATA}\nПроба вызовет модель только при наличии данных. Без записи в историю, действий и уведомлений.`;
}

const statuses = {
  match: "Условие выполнено",
  skip: "Условие не выполнено",
  empty: "Нет событий для проверки",
  error: "Проверка не удалась",
};

/** Только явная проба. Сохранение и просмотр не читают источник. */
export async function previewEvent(h: Host, sessionId: string, rule: EventRule) {
  const result = await h.client.previewEvent(sessionId, rule).catch(() => null);
  if (!result) {
    await h.review(
      statuses.error,
      rule.condition.type === "semantic" && rule.source.type !== "signal"
        ? "Проверьте источник, доступ к проекту и настройки модели чата."
        : "Проверьте источник и доступ к проекту. Правило можно изменить и проверить снова.",
    );
    return;
  }
  const example = rule.source.type === "signal" && result.status === "empty";
  await h.review(
    example ? "Пример запроса API" : statuses[result.status],
    [result.detail, ...result.examples].join("\n"),
  );
}
