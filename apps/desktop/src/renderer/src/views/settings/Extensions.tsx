/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { ExtensionChange, ExtensionItem } from "@luna/protocol";
import { useExtensions } from "@luna/react";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { requestExtensionDraft } from "../../state/extension-draft.ts";
import type { OpenTask } from "../../state/projects.ts";
import { Card, SectionHead, Switch } from "./controls.tsx";

const methods = {
  command: ["Команда с аргументами", "Команда с аргументами"],
  fastmcp: ["Скрипт FastMCP", "Путь к скрипту"],
  url: ["URL", "URL сервера"],
  network: ["Скил из сети", "Источник скила"],
  install: ["Скил из папки", "Путь к папке"],
} as const;
const offlineSkill = "В режиме без интернета установите скил из локальной папки.";

// Сервер может принять несуществующий относительный путь за owner/repo.
function folderSource(path: string) {
  return /^(?:[.~/]|[a-z]:[\\/]|\\\\)/i.test(path) ? path : `./${path}`;
}

const scopes = { project: "В этом проекте", user: "Во всех проектах" };
const statuses = {
  connected: "Подключён",
  error: "Ошибка подключения",
  offline: "Офлайн",
  pending: "Ожидает подключения",
};

function hint(item: ExtensionItem) {
  const status = !item.enabled ? "Выключен" : item.status ? statuses[item.status] : "Включён";
  return [
    item.kind === "skill" ? "Скил" : "MCP",
    scopes[item.scope],
    status,
    item.shadowed && "Перекрыт одноимённым расширением",
  ]
    .filter(Boolean)
    .join(" · ");
}

type Addition = Exclude<ExtensionChange, { action: "toggle" }>;

function AdditionForm({
  offline,
  busy,
  save,
  cancel,
}: {
  offline: boolean;
  busy: boolean;
  save: (input: Addition) => Promise<void>;
  cancel: () => void;
}) {
  const [mode, setMode] = useState<keyof typeof methods>("command");
  const [scope, setScope] = useState<ExtensionItem["scope"]>("project");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [preview, setPreview] = useState<Addition | null>(null);
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);
  const install = mode === "install" || mode === "network";
  const blocked = offline && mode === "network";
  const remote = mode === "install" && /^(?:[a-z]+:\/\/|git@|github:)/i.test(value.trim());
  const action = install ? "Установить" : "Подключить";
  return (
    <Card>
      <form
        className="st-fields"
        onSubmit={(event) => {
          event.preventDefault();
          const source = mode === "install" ? folderSource(value.trim()) : value.trim();
          if (!value.trim() || blocked || remote || busy || (!install && !name.trim())) return;
          setPreview(
            install
              ? { action: "install", scope, value: source }
              : { action: "connect", scope, name: name.trim(), mode, value: source },
          );
        }}
      >
        <label className="st-field">
          Способ
          <select
            className="st-input"
            ref={first}
            disabled={busy}
            value={mode}
            onChange={(e) => {
              setMode(e.currentTarget.value as keyof typeof methods);
              setValue("");
            }}
          >
            {Object.entries(methods).map(([key, [label]]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="st-field">
          Где использовать
          <select
            className="st-input"
            disabled={busy}
            value={scope}
            onChange={(e) => setScope(e.currentTarget.value as ExtensionItem["scope"])}
          >
            <option value="project">{scopes.project}</option>
            <option value="user">{scopes.user}</option>
          </select>
        </label>
        {!install && (
          <label className="st-field">
            Имя сервера
            <input
              className="st-input"
              disabled={busy}
              maxLength={128}
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </label>
        )}
        <label className="st-field">
          {methods[mode][1]}
          <input
            className="st-input st-input--mono"
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            maxLength={8192}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
        </label>
        {mode === "network" &&
          (offline ? (
            <p role="alert">{offlineSkill}</p>
          ) : (
            <p className="st-hint">Имя из каталога, owner/repo или owner/repo/папка</p>
          ))}
        {remote && <p role="alert">Укажите путь к локальной папке со скилом.</p>}
        {offline && mode === "command" && /\b(npx|uvx)\b/i.test(value) && (
          <p className="st-warn">Если пакет не скачан заранее, для запуска нужен интернет.</p>
        )}
        {offline && mode === "url" && (
          <p className="st-warn">Без интернета доступны только локальные адреса.</p>
        )}
        <div className="st-actions">
          <button
            className="btn btn--primary"
            type="submit"
            disabled={busy || blocked || remote || !value.trim() || (!install && !name.trim())}
          >
            Проверить
          </button>
          <button className="btn" type="button" disabled={busy} onClick={cancel}>
            Отмена
          </button>
        </div>
      </form>
      {preview && (
        <ConfirmDialog
          title={preview.action === "install" ? "Установить скил?" : "Подключить MCP?"}
          confirmLabel={action}
          message={
            <div className="extension-preview">
              <p>{scopes[preview.scope]}</p>
              {preview.action === "connect" && <p>Имя сервера — {preview.name}</p>}
              <p>{methods[mode][1]}</p>
              <code>{preview.value}</code>
            </div>
          }
          onCancel={() => setPreview(null)}
          onConfirm={() => {
            setPreview(null);
            void save(preview);
          }}
        />
      )}
    </Card>
  );
}

export function Extensions({
  client,
  task,
  onClose,
}: {
  client: LunaClient | null;
  task: OpenTask | null;
  onClose: () => void;
}) {
  const { data, loading, saving, error, refresh, change } = useExtensions(client, task?.id ?? null);
  const [adding, setAdding] = useState(false);
  const [draftError, setDraftError] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const busy = loading || saving;
  function closeForm() {
    setAdding(false);
    requestAnimationFrame(() => add.current?.focus());
  }
  return (
    <section className="st-panel extensions" aria-labelledby="extensions-title">
      <SectionHead
        id="extensions-title"
        title="Скилы и MCP"
        lead={
          task ? (
            <>Изменения применятся со следующего хода. Проект — {task.workdir}</>
          ) : (
            "Откройте задачу, чтобы управлять расширениями проекта."
          )
        }
      />
      {task && client && (
        <div className="st-fields">
          <div className="st-actions">
            {!adding && (
              <button
                ref={add}
                className="btn btn--primary"
                type="button"
                disabled={!data || busy}
                onClick={() => setAdding(true)}
              >
                Подключить
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => {
                if (requestExtensionDraft(task.id)) onClose();
                else setDraftError(true);
              }}
            >
              Попросить Luna
            </button>
            <button type="button" className="btn" disabled={busy} onClick={refresh}>
              Обновить
            </button>
          </div>
          {draftError && (
            <p role="alert">Поле сообщения недоступно. Вернитесь в чат и проверьте задачу.</p>
          )}
          {data?.offline && (
            <p className="st-hint">Офлайн · Скилы можно установить из локальной папки.</p>
          )}
          {adding && data && (
            <AdditionForm
              offline={data.offline}
              busy={busy}
              cancel={closeForm}
              save={async (input) => {
                if (await change(input)) closeForm();
              }}
            />
          )}
          {busy && <p role="status">{saving ? "Сохраняю…" : "Загружаю расширения…"}</p>}
          {error && (
            <p role="alert" className="st-outcome st-outcome--error">
              {error === offlineSkill || error === "offline_skill"
                ? offlineSkill
                : "Не удалось обновить расширения. Проверьте настройки и повторите попытку."}
            </p>
          )}
          {data &&
            (data.items.length === 0 ? (
              <p className="st-hint">Пока нет скилов и MCP.</p>
            ) : (
              <Card>
                {data.items.map((item) => {
                  const { scope, kind, name } = item;
                  return (
                    <Switch
                      key={JSON.stringify([scope, kind, name])}
                      label={name}
                      hint={hint(item)}
                      checked={item.enabled}
                      disabled={busy}
                      onChange={(enabled) =>
                        void change({ action: "toggle", scope, kind, name, enabled })
                      }
                    />
                  );
                })}
              </Card>
            ))}
        </div>
      )}
    </section>
  );
}
