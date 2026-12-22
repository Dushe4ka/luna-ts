/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { ExtensionItem } from "@luna/protocol";
import { useExtensions } from "@luna/react";
import { type ComponentProps, useRef, useState } from "react";
import type { LunaBridge } from "../../../../shared/bridge.ts";
import { Icon } from "../../components/Icon.tsx";
import type { OpenTask } from "../../state/projects.ts";
import { AskLuna } from "./AskLuna.tsx";
import { Card, SectionHead, Switch } from "./controls.tsx";
import { ExtensionForm } from "./ExtensionForm.tsx";
import { PluginIcon } from "./PluginCatalog.tsx";
import { PluginLibrary } from "./PluginLibrary.tsx";
import { ServiceEditor } from "./ServiceEditor.tsx";
import { type SelectedSkill, SkillEditor } from "./SkillEditor.tsx";
import "./extensions.css";

type Source = ComponentProps<typeof ExtensionForm>["source"];
type Page = "home" | "skill" | "mcp";
const symbols = {
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  plug: "M8 3v5M16 3v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v4",
  folder: "M2 6h8l2 3h10v11H2z",
  terminal: "M5 6h14v13H5zM5 10h14M9 14l2 1-2 1M14 16h2",
  link: "M10 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2",
  file: "M6 3h8l5 5v13H6zM14 3v6h5M9 13h7M9 17h5",
};

function Choice({
  icon,
  label,
  hint,
  onClick,
  disabled,
}: {
  icon: keyof typeof symbols;
  label: string;
  hint: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      className="ext-choice"
      aria-label={label}
      aria-description={hint}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="ext-symbol" data-icon={icon}>
        <svg
          aria-hidden="true"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d={symbols[icon]} />
        </svg>
      </span>
      <span className="ext-copy">
        <strong>{label}</strong>
        <span className="st-hint">{hint}</span>
      </span>
      <Icon name="back" size={16} />
    </button>
  );
}

function programHint(name: string, status: "found" | "missing") {
  if (name === "wireshark")
    return status === "found"
      ? "TShark найден"
      : "TShark не найден. Установите компонент TShark вместе с Wireshark и обновите список.";
  return status === "found"
    ? "IDA и IDALib найдены"
    : "IDA с IDALib не найдена. Проверьте установку IDA Pro 9 и обновите список.";
}

const statuses = {
  connected: "Подключён",
  error: "Ошибка подключения",
  offline: "Офлайн",
  pending: "Подключение при следующем сообщении",
};
function hint(item: ExtensionItem, project: string) {
  return [
    item.kind === "skill" ? "Скил" : "MCP",
    item.scope === "user" ? "Все проекты на этом компьютере" : `Только «${project}»`,
    !item.enabled ? "Выключен" : item.status ? statuses[item.status] : "Включён",
    item.shadowed && "Перекрыт одноимённым расширением",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function Extensions({
  client,
  bridge = window.luna,
  onExit,
  onProfiles,
  task,
  onClose,
}: {
  client: LunaClient | null;
  bridge?: LunaBridge;
  onExit?: () => void;
  onProfiles?: () => void;
  task: OpenTask | null;
  onClose: () => void;
}) {
  const { data, loading, saving, error, refresh, change } = useExtensions(client, task?.id ?? null);
  const [page, setPage] = useState<Page>("home");
  const [source, setSource] = useState<Source | null>(null);
  const [replace, setReplace] = useState<ExtensionItem>();
  const [selected, select] = useState<SelectedSkill>();
  function edit(name: string, title: string, scope: SelectedSkill["scope"]) {
    if (!task) return null;
    return (
      <button
        type="button"
        className="btn btn--ghost ext-open"
        disabled={busy}
        aria-label={`Открыть скил «${title}» · ${scope === "project" ? project : scope === "builtin" ? "Встроенный" : "Все проекты"}`}
        onClick={() => select({ scope, name, title, session: task.id })}
      >
        Открыть
      </button>
    );
  }
  const [service, setService] = useState<{ session: string; title: string; shadowed: boolean }>();
  const [asking, setAsking] = useState(false);
  const [saved, setSaved] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const busy = loading || saving;
  const project = task?.workdir.split(/[\\/]/).filter(Boolean).at(-1) || task?.workdir || "";
  function navigate(next: Page, input: Source | null = null, item?: ExtensionItem) {
    setSaved(false);
    setPage(next);
    setSource(input);
    setReplace(item);
    requestAnimationFrame(() => {
      const section = panel.current;
      if (!section) return;
      section.closest(".settings")?.scrollTo?.(0, 0);
      section.closest(".settings-layer")?.scrollTo?.(0, 0);
      if (!section.contains(document.activeElement)) section.focus({ preventScroll: true });
    });
  }
  function choice(input: Source, icon: keyof typeof symbols, label: string, description: string) {
    return (
      <Choice
        icon={icon}
        label={label}
        hint={description}
        disabled={busy || !data}
        onClick={() => navigate(page, input, replace)}
      />
    );
  }
  const help = (
    <div className="ext-help">
      <span className="ext-orb" aria-hidden="true" />
      <div className="ext-copy">
        <strong>Не знаете, с чего начать?</strong>
        <span className="st-hint">
          Опишите задачу своими словами. Luna поможет выбрать и настроить расширение.
        </span>
      </div>
      <button type="button" className="btn" disabled={saving} onClick={() => setAsking(true)}>
        Попросить Luna
      </button>
    </div>
  );
  const [query, setQuery] = useState("");
  const match = query.trim().toLowerCase();
  const allItems =
    data?.items.filter((item) =>
      [item.name, hint(item, project)].join(" ").toLowerCase().includes(match),
    ) ?? [];
  const allBuiltins =
    data?.builtins?.filter((item) =>
      [item.name, item.title, item.description, item.kind, "Встроенный"]
        .join(" ")
        .toLowerCase()
        .includes(match),
    ) ?? [];
  const [filter, setFilter] = useState("all");
  const matchesKind = ({ kind }: { kind: string }) =>
    filter === "all" ||
    filter === "connected" ||
    (filter === "skills" && kind === "skill") ||
    (filter === "mcp" && kind === "mcp");
  const items = allItems.filter(matchesKind);
  const builtins = allBuiltins.filter(matchesKind);
  const home = page === "home";
  return (
    <section
      ref={panel}
      tabIndex={-1}
      className="st-panel extensions"
      aria-labelledby="extensions-title"
    >
      {(!task || !client || typeof client.listPlugins !== "function") && (
        <SectionHead
          id="extensions-title"
          title="Плагины"
          lead={
            !task
              ? "Откройте задачу, чтобы управлять расширениями проекта."
              : !client
                ? "Нет связи с Luna."
                : undefined
          }
        />
      )}
      {task && client && (
        <div className="st-fields">
          {data?.offline && typeof client.listPlugins !== "function" && (
            <p className="st-hint">Офлайн · Скилы можно установить из локальной папки.</p>
          )}
          <PluginLibrary
            onClose={onClose}
            key={task.id}
            client={client}
            task={task}
            bridge={bridge}
            filter={filter}
            setFilter={setFilter}
            standaloneCount={allItems.length + allBuiltins.length}
            onProfiles={onProfiles}
            exit={onExit ?? onClose}
            closeForm={() => {
              if (!saving) navigate("home");
            }}
            form={
              source && data ? (
                <ExtensionForm
                  source={source}
                  workdir={task.workdir}
                  busy={busy}
                  offline={data.offline}
                  items={data.items}
                  replace={replace}
                  onAsk={() => setAsking(true)}
                  onCancel={() => navigate("home")}
                  onBack={() => navigate(page, null, replace)}
                  onSave={async (input) => {
                    if (await change(input)) {
                      navigate("home");
                      setSaved(true);
                      setFilter("connected");
                      setQuery("");
                    }
                  }}
                />
              ) : home ? null : (
                <>
                  <div className="ext-row">
                    <button
                      type="button"
                      className="btn btn--ghost"
                      disabled={busy}
                      onClick={() => navigate("home")}
                    >
                      <Icon name="back" size={16} />К расширениям
                    </button>
                    <span className="st-hint">Шаг 1 из 3 · Источник</span>
                  </div>
                  {page === "skill" ? (
                    <div className="ext-group">
                      <h3>Откуда взять скил?</h3>
                      <div className="ext-choices">
                        {choice(
                          "folder",
                          "folder",
                          "С компьютера",
                          "У меня есть папка с файлом SKILL.md.",
                        )}
                        {choice(
                          "repo",
                          "link",
                          "Из интернета",
                          "У меня есть ссылка на репозиторий или имя скила из каталога.",
                        )}
                      </div>
                    </div>
                  ) : (
                    <>
                      {replace ? (
                        <div className="ext-group">
                          <h3>Настроить «{replace.name}»</h3>
                          <p className="st-hint">
                            Чтобы не раскрывать секреты, Luna не показывает сохранённые параметры.
                            Укажите все параметры заново. Они заменят текущую конфигурацию только
                            после подтверждения.
                          </p>
                        </div>
                      ) : (
                        <div className="ext-group">
                          <h3>Готовые примеры</h3>
                          <div className="ext-choices">
                            {choice(
                              "github",
                              "plug",
                              "GitHub",
                              "Работать с задачами и запросами на слияние. Понадобится токен GitHub.",
                            )}
                            {choice(
                              "files",
                              "folder",
                              "Файлы",
                              "Дать серверу доступ к выбранной папке на компьютере.",
                            )}
                          </div>
                        </div>
                      )}
                      <div className="ext-group">
                        <h3>Свой MCP-сервер</h3>
                        <div className="ext-choices">
                          {choice(
                            "url",
                            "link",
                            "У меня есть ссылка",
                            "Адрес сервера начинается с https:// или http://.",
                          )}
                          {choice(
                            "cmd",
                            "terminal",
                            "У меня есть команда",
                            "В инструкции есть npx, uvx, node или другая программа с аргументами.",
                          )}
                          {choice(
                            "py",
                            "file",
                            "У меня есть скрипт FastMCP",
                            "Файл Python с расширением .py на компьютере.",
                          )}
                        </div>
                      </div>
                    </>
                  )}
                  {help}
                </>
              )
            }
            overlay={
              <>
                {busy && <p role="status">{saving ? "Сохраняю…" : "Загружаю расширения…"}</p>}
                {error && (
                  <p role="alert" className="st-outcome st-outcome--error">
                    {error.includes("extension_conflict")
                      ? "Запись изменилась. Вернитесь к расширениям и обновите список перед заменой."
                      : error}
                  </p>
                )}
                {service && service.session === task.id && (
                  <ServiceEditor
                    key={task.id}
                    client={client}
                    {...service}
                    close={(changed) => {
                      setService(undefined);
                      if (changed) {
                        setSaved(true);
                        refresh();
                      }
                    }}
                  />
                )}
                {selected && selected.session === task.id && (
                  <SkillEditor skill={selected} client={client} close={() => select(undefined)} />
                )}
                {asking && (
                  <AskLuna
                    host={panel.current?.querySelector<HTMLDialogElement>("dialog.shop") ?? null}
                    taskId={task.id}
                    onCancel={() => setAsking(false)}
                    onClose={onClose}
                  />
                )}
              </>
            }
            query={query}
            onQuery={setQuery}
            footer={
              <div className="pl-actions ext-manual">
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={!data || busy}
                  onClick={() => navigate("skill")}
                >
                  Научить Luna новому
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={!data || busy}
                  onClick={() => navigate("mcp")}
                >
                  Подключить сервис
                </button>
                <button className="btn btn--ghost" type="button" disabled={busy} onClick={refresh}>
                  Обновить
                </button>
              </div>
            }
          >
            {saved && (
              <p role="status" className="st-hint st-hint--ok">
                Сохранено. Изменения применятся со следующего сообщения.
              </p>
            )}
            {data &&
              typeof client.listPlugins !== "function" &&
              !items.length &&
              !builtins.length && (
                <p className="st-hint">
                  {match || filter !== "all"
                    ? "Нет отдельных расширений по запросу."
                    : "Пока нет скилов и MCP."}
                </p>
              )}
            {items.length > 0 && (
              <div className="ext-group ext-standalone">
                <h3>Мои расширения</h3>
                <Card>
                  {items.map((item) => (
                    <div
                      key={JSON.stringify([item.scope, item.kind, item.name])}
                      className="ext-row"
                    >
                      <PluginIcon name={item.name} />
                      <Switch
                        label={item.name}
                        hint={hint(item, project)}
                        checked={item.enabled}
                        disabled={busy}
                        onChange={(enabled) => {
                          setSaved(false);
                          void change({
                            action: "toggle",
                            scope: item.scope,
                            kind: item.kind,
                            name: item.name,
                            enabled,
                          });
                        }}
                      />
                      {item.kind === "skill" && edit(item.name, item.name, item.scope)}
                      {item.kind === "mcp" && item.revision && (
                        <button
                          className="btn"
                          type="button"
                          disabled={busy}
                          aria-label={`Настроить ${item.name} · ${item.scope === "project" ? project : "Все проекты"}`}
                          onClick={() => navigate("mcp", null, item)}
                        >
                          Настроить
                        </button>
                      )}
                    </div>
                  ))}
                </Card>
              </div>
            )}
            {builtins.length > 0 && (
              <div className="ext-group ext-standalone">
                <h3>Встроенные</h3>
                <p className="st-hint">
                  Установлены вместе с Luna. Настройки действуют для всех проектов на этом
                  компьютере.
                </p>
                {(["mcp", "skill"] as const).map((kind) => {
                  const items = builtins.filter((item) => item.kind === kind);
                  if (!items.length) return null;
                  return (
                    <fieldset className="st-group ext-builtins" key={kind}>
                      <legend>{kind === "skill" ? "Скилы" : "MCP"}</legend>
                      <Card>
                        {items.map((item) => (
                          <div key={item.name} className="ext-row">
                            <PluginIcon name={item.title} />
                            <Switch
                              label={item.title}
                              hint={[
                                item.description,
                                !item.shadowed &&
                                  item.programStatus &&
                                  programHint(item.name, item.programStatus),
                                item.shadowed
                                  ? `В этом проекте приоритет у расширения с тем же именем «${item.name}».`
                                  : item.enabled && item.status && statuses[item.status],
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                              checked={item.enabled}
                              disabled={busy}
                              onChange={(enabled) => {
                                setSaved(false);
                                if (enabled && item.configurable && !item.configured) {
                                  setService({
                                    session: task.id,
                                    title: item.title,
                                    shadowed: item.shadowed,
                                  });
                                  return;
                                }
                                void change({
                                  action: "builtin",
                                  kind: item.kind,
                                  name: item.name,
                                  enabled,
                                });
                              }}
                            />
                            {item.configurable && (
                              <button
                                type="button"
                                className="btn ext-open"
                                disabled={busy}
                                aria-label={`Настроить ${item.title}`}
                                onClick={() =>
                                  setService({
                                    session: task.id,
                                    title: item.title,
                                    shadowed: item.shadowed,
                                  })
                                }
                              >
                                Настроить
                              </button>
                            )}
                            {kind === "skill" && edit(item.name, item.title, "builtin")}
                          </div>
                        ))}
                      </Card>
                    </fieldset>
                  );
                })}
              </div>
            )}
          </PluginLibrary>
        </div>
      )}
    </section>
  );
}
