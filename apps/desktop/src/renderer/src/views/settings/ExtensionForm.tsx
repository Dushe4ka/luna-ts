/** @jsxImportSource react */
import { ExtensionChange, type ExtensionItem } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import "./extension-form.css";

type Props = {
  source: "github" | "files" | "cmd" | "url" | "py" | "folder" | "repo";
  workdir: string;
  busy: boolean;
  offline: boolean;
  items: ExtensionItem[];
  onBack: () => void;
  onCancel: () => void;
  onSave: (input: ExtensionChange) => Promise<void>;
  onAsk: () => void;
  replace?: ExtensionItem | undefined;
};
const fields = {
  command: [
    "Программа",
    "npx",
    "Введите имя программы или путь к ней без кавычек. Параметры добавьте отдельно.",
  ],
  url: [
    "Адрес MCP-сервера",
    "https://example.org/mcp",
    "Не включайте ключи в адрес. Для авторизации используйте заголовки HTTP.",
  ],
  fastmcp: ["Путь к файлу .py", "~/Проекты/server.py", "Luna запустит скрипт через fastmcp run."],
  folder: [
    "Путь к папке с SKILL.md",
    "~/Скилы/review",
    "Укажите папку с инструкцией. Имя скила Luna прочитает при установке.",
  ],
  repo: [
    "Ссылка или имя репозитория",
    "owner/repo",
    "Подойдёт имя из каталога, ссылка GitHub или owner/repo/папка. Имя скила определится при установке.",
  ],
} as const;
const githubToken = /^(?:github_pat_|gh[pousr]_)/;
const variable = /^[A-Za-z_][A-Za-z0-9_]*$/;
const local = /^(?:[.~/]|[a-z]:[\\/]|\\\\)/i;
const remote = /^(?:[a-z]+:\/\/|git@|github:)/i;
function validUrl(value: string) {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function ExtensionForm(props: Props) {
  return (
    <Editor
      key={JSON.stringify([props.source, props.workdir, props.replace?.name, props.replace?.scope])}
      {...props}
    />
  );
}

function Editor({
  source,
  workdir,
  busy,
  offline,
  items,
  onBack,
  onCancel,
  onSave,
  onAsk,
  replace,
}: Props) {
  const github = source === "github",
    files = source === "files",
    web = github || source === "url";
  const mode = source === "py" ? "fastmcp" : web ? "url" : "command";
  const skill = source === "folder" || source === "repo";
  const [label, example, hint] = fields[source === "folder" || source === "repo" ? source : mode];
  const [name, setName] = useState(
    replace?.name ?? (github ? "github" : files ? "filesystem" : ""),
  );
  const [scope, setScope] = useState<ExtensionItem["scope"]>(replace?.scope ?? "project");
  const [value, setValue] = useState(
    github ? "https://api.githubcopilot.com/mcp/" : files ? "npx" : "",
  );
  const [args, setArgs] = useState(() =>
    (files ? ["-y", "@modelcontextprotocol/server-filesystem", workdir] : []).map((text, id) => ({
      text,
      id,
    })),
  );
  const [pairs, setPairs] = useState(
    github ? [{ id: 0, key: "Authorization", ref: "GITHUB_MCP_AUTHORIZATION" }] : [],
  );
  const next = useRef(4);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const disabled = busy || saving;
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const title = replace?.name ?? name.trim();
  const raw = value.trim();
  const path = source === "folder" && !local.test(raw) ? `./${raw}` : raw;
  const area = {
    project: `Только проект «${workdir.split(/[\\/]/).filter(Boolean).pop() || workdir}»`,
    user: "Все проекты на этом компьютере",
  };
  const argv = args.map((a) => a.text);
  const refs = Object.fromEntries(pairs.map((p) => [p.key.trim(), p.ref.trim()]));
  const [revision] = useState(replace?.revision);
  const blocked = offline && source === "repo";
  const spec = JSON.stringify(
    {
      ...(web
        ? { type: "http", url: raw }
        : mode === "fastmcp"
          ? { command: "fastmcp", args: ["run", raw, ...argv] }
          : { command: raw, args: argv }),
      ...(pairs.length
        ? {
            [web ? "headers" : "env"]: Object.fromEntries(
              Object.entries(refs).map(([k, v]) => [
                k,
                variable.test(v) && !githubToken.test(v) ? `\${${v}}` : "…",
              ]),
            ),
          }
        : {}),
    },
    null,
    2,
  );
  const input: ExtensionChange = skill
    ? { action: "install", scope, value: path }
    : {
        action: "connect",
        scope,
        name: title,
        mode,
        value: raw,
        ...(mode === "command" || argv.length ? { args: argv } : {}),
        ...(pairs.length ? { refs } : {}),
        ...(revision ? { replaceRevision: revision } : {}),
      };
  function validate() {
    if (replace && (skill || replace.kind !== "mcp" || !revision))
      return "Обновите список серверов перед заменой.";
    if (!skill) {
      if (!/^[\w.-]{1,128}$/.test(title))
        return "Проверьте имя сервера. Допустимо от 1 до 128 символов.";
      const existing = items.find((i) => i.kind === "mcp" && i.scope === scope && i.name === title);
      if (existing && !replace)
        return "Такое имя уже есть в выбранной области. Укажите другое имя.";
    }
    if (!raw || path.length > 8192 || path.includes("\0"))
      return `Заполните поле «${label}» (до 8192 символов).`;
    if (source === "folder" && remote.test(raw)) return "Укажите путь к локальной папке со скилом.";
    if (source === "repo" && (local.test(raw) || /^file:/i.test(raw)))
      return "Для локального пути выберите установку из папки.";
    if (web && !validUrl(raw)) return "Нужен адрес http:// или https:// без логина и пароля.";
    if (mode === "fastmcp" && (raw.startsWith("-") || !raw.endsWith(".py")))
      return "Укажите путь к файлу .py.";
    if (
      !skill &&
      mode === "command" &&
      (/^["']/.test(raw) ||
        (/\s/.test(raw) && !/[\\/]/.test(raw)) ||
        /^(npx|uvx|node|python3?|bun|deno)\s/i.test(raw))
    )
      return "Оставьте только программу без кавычек. Перенесите параметры в аргументы запуска.";
    if (argv.some((a) => !a.trim() || a.includes("\0")))
      return "Заполните пустой аргумент или удалите строку.";
    const seen = new Set<string>();
    for (const pair of pairs) {
      const k = pair.key.trim(),
        normalized = k.toLowerCase();
      if (
        !(web ? /^[\w-]+$/ : variable).test(k) ||
        !variable.test(pair.ref.trim()) ||
        githubToken.test(pair.ref.trim())
      )
        return "Укажите имя слева и имя переменной справа. Не вставляйте сам ключ.";
      if (seen.has(normalized)) return "Имена слева должны быть уникальными.";
      seen.add(normalized);
    }
    if (!ExtensionChange.safeParse(input).success)
      return "Проверьте параметры. Допустимо до 256 аргументов и 64 переменных или заголовков. Служебные имена запрещены.";
    return "";
  }
  function changeStep(step: boolean) {
    setError("");
    setReview(step);
    requestAnimationFrame(() => heading.current?.focus());
  }
  async function save() {
    if (disabled || blocked) return;
    const issue = validate();
    if (issue) {
      setError(issue);
      return;
    }
    setSaving(true);
    try {
      await onSave(input);
    } catch {
      setError("Не удалось сохранить настройки. Проверьте источник и попробуйте ещё раз.");
    } finally {
      setSaving(false);
    }
  }
  function focusRow(id: number) {
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLInputElement>(`[data-row="${id}"]`)?.focus(),
    );
  }
  const warning = skill
    ? "Перед установкой прочитайте инструкцию и убедитесь, что доверяете источнику."
    : web
      ? "При обращении к серверу данные будут отправляться по этому адресу."
      : "Программа будет работать с правами вашей учётной записи. Используйте только знакомый источник.";
  return (
    <form
      className="ex-form"
      ref={form}
      autoComplete="off"
      onChange={() => setError("")}
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled || blocked || review) return;
        const issue = validate();
        if (issue) {
          setError(issue);
          return;
        }
        changeStep(true);
      }}
    >
      <fieldset disabled={disabled}>
        <div className="ex-bar">
          <button type="button" onClick={review ? () => changeStep(false) : onBack}>
            Назад
          </button>
          <button type="button" onClick={onCancel}>
            Отмена
          </button>
        </div>
        <div className="ex-steps st-hint">
          1. Источник<span aria-current={!review ? "step" : undefined}>2. Настройка</span>
          <span aria-current={review ? "step" : undefined}>3. Проверка</span>
        </div>
        <h2 className="st-title" tabIndex={-1} ref={heading}>
          {review
            ? "Проверьте параметры"
            : replace
              ? "Заменить настройки сервера"
              : skill
                ? "Добавить скил"
                : "Подключить MCP-сервер"}
        </h2>
        {replace && (
          <p className="st-warn">
            Полная замена настроек. Старые параметры и секреты скрыты и не переносятся. Укажите все
            нужные значения заново.
          </p>
        )}
        {blocked && <p role="alert">В режиме без интернета установите скил из локальной папки.</p>}
        {offline && web && (
          <p className="st-warn">Без интернета доступны только локальные адреса.</p>
        )}
        {offline && !skill && mode === "command" && /\b(npx|uvx)\b/i.test(raw) && (
          <p className="st-warn">Если пакет не скачан заранее, для запуска нужен интернет.</p>
        )}
        {review ? (
          <div className="ex-box">
            <strong>{skill ? "Скил" : title}</strong>
            <div>
              {area[scope]}
              {scope === "project" && <p className="st-hint">{workdir}</p>}
            </div>
            <p className="st-hint">
              Проверен формат полей. Luna ещё не запускала программы и не проверяла доступ.
            </p>
            <pre>{skill ? path : spec}</pre>
            {pairs.length > 0 && (
              <p>На компьютере понадобятся переменные — {Object.values(refs).join(", ")}.</p>
            )}
            <p className="st-hint">{warning}</p>
          </div>
        ) : (
          <>
            <div className="ex-box">
              {!skill && (
                <div className="st-field">
                  <label>
                    Имя сервера
                    <input
                      className="st-input"
                      value={name}
                      readOnly={!!replace}
                      placeholder="my-server"
                      onChange={(e) => {
                        if (!replace) setName(e.target.value);
                      }}
                    />
                  </label>
                  <small className="st-hint">
                    Латинские буквы, цифры, точка, дефис и нижнее подчёркивание.
                  </small>
                </div>
              )}
              <div className="st-field">
                <label>
                  {label}
                  <input
                    className="st-input"
                    value={value}
                    placeholder={example}
                    onChange={(e) => setValue(e.target.value)}
                  />
                </label>
                <small className="st-hint">{hint}</small>
              </div>
              {!skill && !web && (
                <div className="st-field">
                  <strong>Аргументы запуска</strong>
                  <small className="st-hint">
                    Одна строка — один аргумент. Сохраняйте порядок. Путь с пробелами укажите в
                    одной строке без кавычек.
                  </small>
                  {args.map(({ text, id }, i) => (
                    <div className="ex-row" key={id}>
                      <span>{i + 1}</span>
                      <input
                        className="st-input"
                        data-row={id}
                        aria-label={`Аргумент ${i + 1}`}
                        value={text}
                        onChange={(e) =>
                          setArgs(args.map((a) => (a.id === id ? { id, text: e.target.value } : a)))
                        }
                      />
                      <button
                        type="button"
                        aria-label={`Удалить аргумент ${i + 1}`}
                        onClick={() => setArgs(args.filter((a) => a.id !== id))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <button
                    className="ex-add"
                    type="button"
                    onClick={() => {
                      const id = next.current++;
                      setArgs([...args, { id, text: "" }]);
                      focusRow(id);
                    }}
                  >
                    Добавить аргумент
                  </button>
                </div>
              )}
              {!skill && (
                <>
                  <details open={github || undefined}>
                    <summary>{web ? "Заголовки HTTP" : "Переменные окружения"}</summary>
                    <p className="st-hint">
                      {web
                        ? "Для Authorization укажите имя переменной, в которой хранится заголовок целиком. Для GitHub это Bearer <токен>."
                        : "Укажите имя, которое ожидает сервер, и переменную на компьютере, откуда Luna возьмёт значение."}{" "}
                      Сам ключ сюда не вставляйте.
                    </p>
                    {pairs.map(({ id, key, ref }, i) => (
                      <div className="ex-row" key={id}>
                        <div className="ex-pair">
                          <label>
                            {web ? "Заголовок" : "Имя для сервера"}
                            <input
                              className="st-input"
                              aria-label={(web ? "Заголовок " : "Имя для сервера ") + (i + 1)}
                              placeholder={web ? "Authorization" : "API_KEY"}
                              data-row={id}
                              value={key}
                              onChange={(e) =>
                                setPairs(
                                  pairs.map((p) =>
                                    p.id === id ? { ...p, key: e.target.value } : p,
                                  ),
                                )
                              }
                            />
                          </label>
                          <label>
                            Переменная на компьютере
                            <input
                              className="st-input"
                              aria-label={`Переменная на компьютере ${i + 1}`}
                              placeholder={web ? "SERVICE_AUTH" : "MY_API_KEY"}
                              value={ref}
                              onChange={(e) =>
                                setPairs(
                                  pairs.map((p) =>
                                    p.id === id ? { ...p, ref: e.target.value } : p,
                                  ),
                                )
                              }
                            />
                          </label>
                        </div>
                        <button
                          type="button"
                          aria-label={`Удалить параметр ${i + 1}`}
                          onClick={() => setPairs(pairs.filter((p) => p.id !== id))}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="ex-add"
                      onClick={() => {
                        const id = next.current++;
                        setPairs([...pairs, { id, key: "", ref: "" }]);
                        focusRow(id);
                      }}
                    >
                      {web ? "Добавить заголовок" : "Добавить переменную"}
                    </button>
                  </details>
                  <details>
                    <summary>Посмотреть конфигурацию JSON</summary>
                    <pre>{spec}</pre>
                  </details>
                </>
              )}
            </div>
            <div className="ex-box">
              <strong>В каких чатах использовать?</strong>
              {(["project", "user"] as const).map((s) => (
                <label key={s} className="ex-choice">
                  <input
                    type="radio"
                    name="scope"
                    aria-label={area[s]}
                    disabled={!!replace}
                    checked={scope === s}
                    onChange={() => {
                      if (!replace) setScope(s);
                    }}
                  />
                  <span>
                    {area[s]}
                    <small className="st-hint">
                      {s === "project"
                        ? `Только в чатах папки ${workdir}`
                        : "Во всех текущих и будущих проектах Luna на этом компьютере."}
                    </small>
                  </span>
                </label>
              ))}
              {files && scope === "user" && (
                <p className="st-warn">
                  Сервер получит доступ к указанным в аргументах папкам из всех проектов. При смене
                  проекта пути останутся прежними.
                </p>
              )}
              <p className="st-hint">
                {skill
                  ? "Здесь Luna сможет применять инструкцию."
                  : "Выбор определяет, где Luna видит сервер. Доступ к данным зависит от сервера и прав вашей учётной записи."}
              </p>
            </div>
          </>
        )}
        {error && (
          <p role="alert" ref={alert} tabIndex={-1}>
            {error}
          </p>
        )}
        <div className="ex-bar" key={String(review)}>
          {review ? (
            <>
              <button className="btn" type="button" onClick={() => changeStep(false)}>
                Изменить
              </button>
              <button className="btn btn--primary" type="button" disabled={blocked} onClick={save}>
                {replace ? "Сохранить" : skill ? "Установить скил" : "Подключить сервер"}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onAsk}>
                Попросить Luna
              </button>
              <button className="btn btn--primary" type="submit" disabled={blocked}>
                Проверить настройки
              </button>
            </>
          )}
        </div>
      </fieldset>
    </form>
  );
}
