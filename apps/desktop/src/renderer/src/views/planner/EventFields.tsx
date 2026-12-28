/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { EventRule } from "@luna/protocol";
import { useId } from "react";
import { EventHint, EventProbe, intervalLabel, noWeb, type WebAccess } from "./EventView.tsx";
import { newEvent } from "./editor-draft.ts";

type Source = EventRule["source"];
type Condition = EventRule["condition"];
type RuleCondition = Exclude<Condition, { type: "semantic" }>;
const sources = { file: "Файл", web: "Сайт", signal: "Сигнал" } as const;
const conditions = {
  always: "Без условий",
  contains: "Содержит фразу",
  any: "Есть любое из слов",
  all: "Есть все слова",
  csv: "CSV · отставание от плана",
} satisfies Record<RuleCondition["type"], string>;

function example(source: Source) {
  if (source.type === "signal") return "Сборка прошла, но часть тестов пропущена";
  if (source.type === "file")
    return source.event === "deleted"
      ? "В названии удалённого файла упоминается договор"
      : "В отчёте есть риск срыва сроков поставки";
  return source.mode === "posts"
    ? "Вышла новая модель OpenAI, исключи слухи"
    : "Изменилась цена подписки, исключи временные скидки";
}

function newCondition(type: RuleCondition["type"], previous: RuleCondition): RuleCondition {
  if (type === "csv") return { type, threshold: 10 };
  if (type === "always") return { type };
  return { type, text: "text" in previous ? previous.text : "" };
}

const urlHint = "Укажите публичный адрес https:// без логина, пароля, секретов и фрагмента #.";

function problem(rule: EventRule, path: PropertyKey[]) {
  if (path[0] === "intervalSeconds")
    return rule.source.type === "file"
      ? "Укажите целое число от 10 до 86 400 секунд."
      : "Укажите целое число от 60 до 604 800 секунд.";
  if (path[0] === "condition") {
    if (rule.condition.type === "semantic")
      return "Опишите совпадение обычным текстом от 1 до 512 символов.";
    if (rule.condition.type === "csv")
      return path.length === 1
        ? "Для сравнения с планом нужен доступный файл CSV. Выберите другое условие или событие."
        : "Укажите порог от 0 до 100%.";
    if (rule.condition.type === "contains") return "Укажите фразу для поиска.";
    return "Укажите от 1 до 32 значений через запятую без пустых элементов.";
  }
  if (path[1] === "folder") return "Укажите папку внутри проекта без «..» или точку для корня.";
  if (path[1] === "pattern") return "Укажите маску имени без пути или * для всех файлов.";
  return rule.source.type === "web" ? urlHint : "Укажите точное имя сигнала.";
}

export function EventFields({
  rule,
  reminder,
  hintId,
  onChange,
  drafts,
  switchSource,
  switchMode,
  stage,
  client,
  sessionId,
  webAccess,
}: {
  rule: EventRule;
  reminder: boolean;
  hintId: string;
  onChange: (rule: EventRule) => void;
  drafts: Partial<Record<Source["type"], EventRule>>;
  switchSource: (rule: EventRule) => void;
  switchMode: () => void;
  stage: "source" | "condition" | "review" | undefined;
  client: LunaClient;
  sessionId: string | undefined;
  webAccess: WebAccess;
}) {
  const { source, intervalSeconds, condition } = rule;
  const modeName = useId();
  const criterionId = useId();
  const countId = useId();
  const errorId = useId();
  const hint = useId();
  const checked = EventRule.safeParse(rule);
  const firstIssue = checked.error?.issues[0];
  const issue =
    firstIssue?.path[0] === "condition" && condition.type === "semantic" && !condition.text
      ? undefined
      : firstIssue;
  const invalid = (field: string) => issue?.path.includes(field) || undefined;
  const csv = source.type === "file" && source.event !== "deleted";
  const blocked = source.type === "web" && webAccess === "blocked";

  function changeSource(type: Source["type"]) {
    if (type === source.type) return;
    const next = drafts[type] ?? newEvent(type);
    switchSource({ ...next, condition });
  }

  return (
    <>
      {stage !== "condition" && (
        <>
          <fieldset className="event-sources">
            <legend>Источник</legend>
            {(Object.keys(sources) as Source["type"][]).map((type) => (
              <button
                key={type}
                type="button"
                name={source.type === type ? "source" : undefined}
                className="planner-button"
                disabled={type === "web" && webAccess !== "allowed"}
                aria-pressed={source.type === type}
                onClick={() => changeSource(type)}
              >
                {sources[type]}
              </button>
            ))}
          </fieldset>
          {webAccess === "blocked" && <small>{noWeb}</small>}
          {source.type === "file" ? (
            <>
              <label>
                Событие
                <select
                  value={source.event}
                  onChange={(e) =>
                    onChange({
                      ...rule,
                      source: { ...source, event: e.currentTarget.value as typeof source.event },
                    })
                  }
                >
                  <option value="created">Новый файл</option>
                  <option value="written">Новый или изменённый файл</option>
                  <option value="changed">Изменение файла</option>
                  <option value="deleted">Удаление файла</option>
                </select>
              </label>
              <div className="event-pair">
                <label>
                  Папка проекта
                  <input
                    required
                    maxLength={512}
                    value={source.folder}
                    placeholder="Выгрузки"
                    aria-invalid={invalid("folder")}
                    aria-describedby={hint}
                    onInput={(e) =>
                      onChange({ ...rule, source: { ...source, folder: e.currentTarget.value } })
                    }
                  />
                </label>
                <label>
                  Маска имени
                  <input
                    required
                    maxLength={128}
                    value={source.pattern}
                    placeholder="*.csv"
                    aria-invalid={invalid("pattern")}
                    aria-describedby={hint}
                    onInput={(e) =>
                      onChange({ ...rule, source: { ...source, pattern: e.currentTarget.value } })
                    }
                  />
                </label>
              </div>
              <small id={hint}>
                Путь от корня проекта. Точка — корень, * — любой формат, *.csv — только CSV.
              </small>
              <label className="planner-check">
                <input
                  type="checkbox"
                  checked={source.recursive}
                  onChange={(e) =>
                    onChange({ ...rule, source: { ...source, recursive: e.currentTarget.checked } })
                  }
                />
                Включая вложенные папки
              </label>
            </>
          ) : source.type === "web" ? (
            <>
              <label>
                Событие
                <select
                  value={source.mode}
                  onChange={(e) =>
                    onChange({
                      ...rule,
                      source: {
                        ...source,
                        mode: e.currentTarget.value === "posts" ? "posts" : "change",
                      },
                    })
                  }
                >
                  <option value="posts">Новые публикации</option>
                  <option value="change">Изменение страницы</option>
                </select>
              </label>
              <label>
                Адрес сайта
                <input
                  required
                  type="url"
                  maxLength={2048}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={invalid("url")}
                  aria-describedby={hint}
                  value={source.url}
                  placeholder={
                    source.mode === "posts"
                      ? "https://example.com/blog"
                      : "https://example.com/prices"
                  }
                  onInput={(e) =>
                    onChange({ ...rule, source: { ...source, url: e.currentTarget.value } })
                  }
                />
              </label>
              <small id={hint}>{urlHint}</small>
            </>
          ) : (
            <>
              <label>
                Имя сигнала
                <input
                  required
                  maxLength={100}
                  value={source.name}
                  placeholder="Сборка готова"
                  aria-invalid={invalid("name")}
                  aria-describedby={hint}
                  onInput={(e) =>
                    onChange({ ...rule, source: { ...source, name: e.currentTarget.value } })
                  }
                />
              </label>
              <small id={hint}>
                Точное имя события из локального API Luna. Нужна авторизация. Сигнал поступает
                сразу.
              </small>
            </>
          )}
          {source.type !== "signal" && (
            <label>
              Интервал проверки, с
              <input
                required
                type="number"
                step={1}
                min={source.type === "web" ? 60 : 10}
                max={source.type === "web" ? 604800 : 86400}
                aria-invalid={invalid("intervalSeconds")}
                value={Number.isFinite(intervalSeconds) ? intervalSeconds : ""}
                onInput={(e) =>
                  onChange({ ...rule, intervalSeconds: e.currentTarget.valueAsNumber })
                }
              />
            </label>
          )}
          {source.type !== "signal" && !invalid("intervalSeconds") && intervalSeconds >= 60 && (
            <small>Интервал — {intervalLabel(intervalSeconds)}.</small>
          )}
        </>
      )}
      {stage !== "source" && (
        <fieldset className="event-condition">
          <legend>Если</legend>
          <div className="event-methods">
            <label>
              <input
                type="radio"
                name={modeName}
                value="rules"
                checked={condition.type !== "semantic"}
                onChange={switchMode}
              />
              По правилам
            </label>
            <label>
              <input
                type="radio"
                name={modeName}
                value="semantic"
                checked={condition.type === "semantic"}
                onChange={switchMode}
              />
              По смыслу
            </label>
          </div>
          {condition.type === "semantic" ? (
            <div className="event-criterion">
              <label htmlFor={criterionId}>Что считать совпадением</label>
              <small id={countId}>{condition.text.length} из 512</small>
              <textarea
                id={criterionId}
                name="condition"
                required
                rows={3}
                maxLength={512}
                placeholder={example(source)}
                aria-invalid={invalid("condition")}
                aria-describedby={
                  invalid("condition") ? `${errorId} ${hintId}` : `${countId} ${hintId}`
                }
                value={condition.text}
                onInput={(e) =>
                  onChange({
                    ...rule,
                    condition: {
                      type: "semantic",
                      text: e.currentTarget.value.replace(/[\t\r\n]+/g, " "),
                    },
                  })
                }
              />
            </div>
          ) : (
            <>
              <label>
                Условие
                <select
                  name="condition"
                  value={condition.type}
                  aria-invalid={invalid("condition")}
                  onChange={(e) =>
                    onChange({
                      ...rule,
                      condition: newCondition(
                        e.currentTarget.value as RuleCondition["type"],
                        condition,
                      ),
                    })
                  }
                >
                  {(Object.keys(conditions) as RuleCondition["type"][]).map((type) => (
                    <option value={type} key={type} disabled={type === "csv" && !csv}>
                      {conditions[type]}
                    </option>
                  ))}
                </select>
              </label>
              {condition.type === "csv" ? (
                <>
                  <label>
                    Отставание больше, %
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step="any"
                      required
                      aria-invalid={invalid("threshold")}
                      value={Number.isFinite(condition.threshold) ? condition.threshold : ""}
                      onInput={(e) =>
                        onChange({
                          ...rule,
                          condition: { ...condition, threshold: e.currentTarget.valueAsNumber },
                        })
                      }
                    />
                  </label>
                  <small>
                    Нужны столбцы «Город», «План», «Факт». Хотя бы в одном городе отставание должно
                    строго превышать порог.
                  </small>
                </>
              ) : (
                condition.type !== "always" && (
                  <>
                    <label>
                      {condition.type === "contains" ? "Фраза" : "Слова через запятую"}
                      <input
                        required
                        value={condition.text}
                        maxLength={512}
                        aria-invalid={invalid("condition")}
                        placeholder={
                          condition.type === "contains" ? "Новая версия" : "Луна, обновление"
                        }
                        onInput={(e) =>
                          onChange({
                            ...rule,
                            condition: { ...condition, text: e.currentTarget.value },
                          })
                        }
                      />
                    </label>
                    <small>
                      Поиск без учёта регистра.
                      {condition.type !== "contains" && " До 32 слов или фраз."}
                    </small>
                  </>
                )
              )}
            </>
          )}
        </fieldset>
      )}
      {issue && (stage !== "source" || !invalid("condition")) && !invalid("url") && (
        <p id={errorId} role="status" className="planner-error">
          {problem(rule, issue.path)}
        </p>
      )}
      {stage !== "source" && stage !== "review" && (
        <EventHint rule={rule} reminder={reminder} id={hintId} />
      )}
      {stage !== "source" && !blocked && (
        <EventProbe
          hintId={hintId}
          client={client}
          sessionId={sessionId}
          rule={checked.data ?? rule}
          disabled={!checked.success || (source.type === "web" && webAccess === "checking")}
        />
      )}
    </>
  );
}
