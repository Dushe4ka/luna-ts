/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { ChannelChange, ChannelControl, ChannelStatus, ProjectRow } from "@luna/protocol";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useId, useRef, useState } from "react";
import type { LunaBridge } from "../../../../shared/bridge.ts";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { channelKey, type useChannel } from "../../state/channel.ts";
import { Card, type Outcome, OutcomeLine, SectionHead } from "./controls.tsx";
import "./telegram.css";

type Props = {
  client: LunaClient;
  bridge: LunaBridge;
  channel: ReturnType<typeof useChannel>;
  status: ChannelStatus;
};

const titles = {
  closed: "",
  off: "Бот не подключён",
  pairing: "Ожидаю запуска бота",
  confirm: "Сверьте аккаунт",
  connected: "Подключено",
  disabled: "Канал выключен",
  error: "Ошибка подключения",
};

const failures = {
  setup:
    "Не удалось подключить бота. Проверьте токен и убедитесь, что у бота нет webhook и его не использует другой сервер.",
  pair: "Не удалось получить ссылку. Проверьте подключение бота.",
  confirm: "Не удалось подтвердить аккаунт. Запросите новую ссылку.",
  projects: "Права не сохранены. Проверьте доверие к папкам и привязку аккаунта.",
  control: "Смена режима не подтверждена. Обновите статус и проверьте аккаунт.",
  test: "Отправка не подтверждена. Проверьте личный чат с ботом.",
  enable: "Не удалось включить канал. Проверьте подключение бота.",
  disable: "Не удалось выключить канал. Обновите статус.",
  unlink: "Отзыв доступа не подтверждён. Обновите статус.",
};

const conflict =
  "Настройки Telegram изменились. Показаны актуальные данные. Проверьте аккаунт и права ещё раз.";

function TokenForm({ busy, setup }: { busy: boolean; setup: (token: string) => void }) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  return (
    <form
      className="st-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !field.current) return;
        const token = field.current.value.trim();
        field.current.value = "";
        if (token) setup(token);
        else field.current.focus();
      }}
    >
      <label htmlFor={id}>Токен бота</label>
      <p className="st-hint" id={`${id}-hint`}>
        В Telegram отправьте <code>/newbot</code> боту @BotFather или выберите своего бота.
        Используйте отдельного бота для каждого компьютера.
      </p>
      <div className="st-inline">
        <input
          id={id}
          ref={field}
          className="st-input"
          type="password"
          required
          maxLength={256}
          aria-describedby={`${id}-hint`}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        <button type="submit" className="btn btn--primary" disabled={busy}>
          Подключить бота
        </button>
      </div>
    </form>
  );
}

type ProjectGrant = ChannelStatus["projects"][number];
type ProjectMode = NonNullable<ChannelStatus["projectMode"]>;
type ChannelOutcome = (NonNullable<Outcome> & { action?: ChannelChange["action"] }) | null;

const modeLabels = { all: "Все проекты и чаты", selected: "Выбранные проекты" };

const connectionModes = ["session", "limited"] as const;
type ConnectionMode = (typeof connectionModes)[number];
const legacyHint = "Чтобы использовать уровень доступа чата, выберите «Как в Luna».";
const controls = {
  session: [
    "Как в Luna",
    "Действует уровень доступа чата. Его можно менять с телефона командой /access.",
  ],
  limited: ["Ограниченный", "Переписка и файлы. Каждая правка с подтверждением."],
  ask: ["Прежний режим с подтверждением", legacyHint],
  full: ["Прежний режим без подтверждения", legacyHint],
} as const;

function editHint(control: ChannelStatus["control"]) {
  return control === "session" || control === "full"
    ? "Возможны правки без подтверждения."
    : "Каждая правка требует подтверждения.";
}

function ControlDialog({
  current,
  owner,
  busy,
  cancel,
  save,
}: {
  current: ChannelControl;
  owner: string;
  busy: boolean;
  cancel: () => void;
  save: (mode: ConnectionMode) => void;
}) {
  const [mode, setMode] = useState<ConnectionMode | undefined>(
    current === "session" || current === "limited" ? current : undefined,
  );
  const id = useId();
  return (
    <ConfirmDialog
      title="Подключение Telegram"
      message={
        <p className="telegram">
          Только личный чат с ботом · <strong>{owner}</strong>. Действуют ограничения проектов.
          Подключение и доступ к проектам можно менять только на компьютере.
          {(current === "ask" || current === "full") && ` Сейчас выбран «${controls[current][0]}».`}
        </p>
      }
      confirmLabel="Сохранить режим"
      confirmDisabled={busy || !mode || mode === current}
      onCancel={cancel}
      onConfirm={() => mode && save(mode)}
    >
      <fieldset
        className="telegram telegram-control st-group"
        disabled={busy}
        aria-label="Режим подключения"
      >
        {connectionModes.map((value) => (
          <label key={value} className="st-radio">
            <input
              type="radio"
              name={id}
              value={value}
              checked={mode === value}
              aria-labelledby={`${id}-${value}`}
              aria-describedby={`${id}-${value}-hint`}
              onChange={() => setMode(value)}
            />
            <span className="st-radio__text">
              <span id={`${id}-${value}`}>{controls[value][0]}</span>
              <span className="st-hint" id={`${id}-${value}-hint`}>
                {controls[value][1]}
                {value === "session" && ` ${editHint(value)}`}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="st-hint">
        Задачи Telegram остановятся, очередь очистится. Старые кнопки перестанут работать. Темы
        отвяжутся от чатов. Проверьте получателей расписаний.
      </p>
    </ConfirmDialog>
  );
}

function ProjectModes({
  mode,
  busy,
  control,
  confirming = false,
  onChange,
}: {
  mode: ProjectMode;
  busy: boolean;
  control?: ChannelControl | undefined;
  confirming?: boolean;
  onChange: (mode: ProjectMode) => void;
}) {
  const id = useId();
  const hints = {
    all: "Все текущие и будущие доверенные проекты и все чаты Luna, включая «Личное» на компьютере. В проектах можно читать и править файлы.",
    selected: confirming
      ? "Сначала только личный чат с ботом. Проекты выберете здесь после подключения. Чаты из «Личного» скрыты."
      : "Права и чаты настраиваются для каждой папки. Чаты из «Личного» скрыты.",
  };
  return (
    <fieldset className="st-group telegram-modes" disabled={busy} aria-describedby={`${id}-terms`}>
      <legend className="st-label">Доступ из Telegram</legend>
      <div className="st-radios">
        {(["all", "selected"] as const).map((value) => (
          <label key={value} className="st-radio">
            <input
              type="radio"
              name={id}
              value={value}
              checked={mode === value}
              aria-labelledby={`${id}-${value}`}
              aria-describedby={`${id}-${value}-hint`}
              onChange={() => onChange(value)}
            />
            <span className="st-radio__text">
              <span id={`${id}-${value}`}>{modeLabels[value]}</span>
              <span id={`${id}-${value}-hint`} className="st-hint">
                {hints[value]}
              </span>
            </span>
          </label>
        ))}
      </div>
      <p className="st-hint" id={`${id}-terms`}>
        Личный чат с ботом доступен в обоих режимах. История — только по запросу.{" "}
        {confirming && `По умолчанию — «Как в Luna». ${controls.session[1]} `}
        {editHint(control)}
      </p>
    </fieldset>
  );
}

function ConfirmAccount({
  busy,
  confirm,
}: {
  busy: boolean;
  confirm: (mode: ProjectMode) => void;
}) {
  const [mode, setMode] = useState<ProjectMode>("all");
  return (
    <>
      <ProjectModes mode={mode} busy={busy} control="session" confirming onChange={setMode} />
      <button
        type="button"
        className="btn btn--primary"
        disabled={busy}
        onClick={() => confirm(mode)}
      >
        Подтвердить аккаунт
      </button>
    </>
  );
}

function ProjectAccess({
  client,
  status,
  busy,
  saveError,
  onEdit,
  onControl,
  save,
}: Pick<Props, "client" | "status"> & {
  busy: boolean;
  saveError: string | null;
  onEdit: () => void;
  onControl: () => void;
  save: (mode: ProjectMode, projects: ChannelStatus["projects"]) => void;
}) {
  const savedMode = status.projectMode ?? "selected";
  const [mode, setMode] = useState(savedMode);
  const selected = mode === "selected";
  const [rows, setRows] = useState<ProjectRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const hint = useId();
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (saveError) errorRef.current?.focus();
  }, [saveError]);
  // В all сервер показывает действующие права. Это не выбор владельца для ограниченного режима.
  const [grants, setGrants] = useState(
    () =>
      new Map<string, ProjectGrant>(
        savedMode === "all" ? [] : status.projects.map((p) => [p.path, p]),
      ),
  );
  useEffect(() => {
    if (!selected || rows) return;
    setFailed(false);
    let ignore = false;
    client.listProjects().then(
      (list) => {
        if (!ignore) setRows(list.filter((row) => row.kind === "project" && row.exists));
      },
      () => {
        if (!ignore) setFailed(true);
      },
    );
    return () => {
      ignore = true;
    };
  }, [client, selected, rows]);

  function update(path: string, grant: ProjectGrant | null) {
    const next = new Map(grants);
    if (grant) next.set(path, grant);
    else next.delete(path);
    onEdit();
    setGrants(next);
  }

  // Сохраняем весь снимок, включая разрешения временно недоступных папок.
  const modified =
    mode !== savedMode ||
    (selected &&
      (grants.size !== status.projects.length ||
        status.projects.some(({ path, access, chats }) => {
          const grant = grants.get(path);
          return grant?.access !== access || (grant.chats === true) !== (chats === true);
        })));
  const available = new Set(rows?.map(({ workdir }) => workdir));
  const missing = selected && rows ? [...grants.keys()].filter((path) => !available.has(path)) : [];
  return (
    <Card>
      {status.control && (
        <div className="st-field">
          <div className="st-actions">
            <span className="st-label">Подключение · {controls[status.control][0]}</span>
            <button type="button" className="btn" disabled={busy || modified} onClick={onControl}>
              Изменить режим
            </button>
          </div>
          <p className="st-hint">
            {modified
              ? "Сначала сохраните или отмените изменения доступа к проектам."
              : controls[status.control][1]}
          </p>
        </div>
      )}
      <div className="st-field">
        {status.projectMode === undefined ? (
          <>
            <p className="st-label">{modeLabels.selected}</p>
            <p className="st-hint">
              Личный чат с ботом доступен. Чаты из «Личного» останутся на компьютере.{" "}
              {editHint(status.control)}
            </p>
          </>
        ) : (
          <ProjectModes
            mode={mode}
            busy={busy}
            control={status.control}
            onChange={(next) => {
              onEdit();
              setMode(next);
            }}
          />
        )}
        {mode !== savedMode && (
          <p className="st-label" role="status">
            До сохранения действует режим «{modeLabels[savedMode]}».
          </p>
        )}
        {selected && !grants.size && (
          <p className="st-hint">
            {modified
              ? "После сохранения останется только переписка с ботом."
              : "Сейчас доступна только переписка с ботом."}
          </p>
        )}
        {selected &&
          (failed ? (
            <p className="st-outcome st-outcome--error" role="alert">
              Не удалось загрузить доверенные проекты. Откройте раздел ещё раз.
            </p>
          ) : !rows ? (
            <p role="status" className="st-hint">
              Загружаю проекты…
            </p>
          ) : !rows.length ? (
            <p className="st-hint">Нет доступных доверенных папок.</p>
          ) : (
            <ul className="st-list" aria-label="Доверенные проекты">
              {rows.map(({ name, workdir }) => {
                const grant = grants.get(workdir);
                return (
                  <li className="st-list__row st-project" key={workdir}>
                    <span className="st-project__text">
                      <strong>
                        {name}
                        {status.selected === workdir && " · выбран в боте"}
                      </strong>
                      <span className="st-list__text st-hint">{workdir}</span>
                    </span>
                    <div className="telegram-permissions">
                      <select
                        className="st-input"
                        aria-label={`Доступ · ${name} · ${workdir}`}
                        disabled={busy}
                        value={grant?.access ?? ""}
                        onChange={(event) => {
                          const access = event.currentTarget.value;
                          update(
                            workdir,
                            access === "read" || access === "edit"
                              ? { ...(grant ?? { chats: true }), path: workdir, access }
                              : null,
                          );
                        }}
                      >
                        <option value="">Нет доступа</option>
                        <option value="read">Только чтение</option>
                        <option value="edit">Чтение и правки</option>
                      </select>
                      {grant && (
                        <label className="st-check">
                          <input
                            type="checkbox"
                            aria-label={`Чаты проекта · ${name} · ${workdir}`}
                            aria-describedby={hint}
                            checked={grant.chats === true}
                            disabled={busy}
                            onChange={(event) =>
                              update(workdir, { ...grant, chats: event.currentTarget.checked })
                            }
                          />
                          Чаты проекта
                        </label>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ))}
        {(!selected || !!rows?.length) && (
          <p className="st-hint" id={hint}>
            {selected &&
              "При добавлении папки чаты включены. Чтобы скрыть их, снимите флажок и нажмите «Сохранить доступ». "}
            В боте выберите проект через <code>/projects</code> и чат через <code>/chats</code>. По
            запросу Луна учтёт последние текстовые сообщения без вложений. В ответах возможны
            выдержки из файлов.
          </p>
        )}
        {modified && (
          <p className="st-hint" role="status">
            {mode === savedMode && "Изменения вступят в силу после сохранения. "}
            Проверьте получателей связанных расписаний.
          </p>
        )}
        {missing.length > 0 && (
          <p className="st-hint">
            Часть разрешённых папок сейчас недоступна ({missing.length}).{" "}
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => {
                const next = new Map(grants);
                for (const path of missing) next.delete(path);
                onEdit();
                setGrants(next);
              }}
            >
              Снять доступ к этим папкам
            </button>
          </p>
        )}
        {saveError && (
          <p
            ref={errorRef}
            id={`${hint}-error`}
            className="st-outcome st-outcome--error"
            role="alert"
            tabIndex={-1}
          >
            {saveError}
          </p>
        )}
        <div className="st-actions">
          <button
            type="button"
            className="btn"
            disabled={busy || !modified}
            aria-describedby={saveError ? `${hint}-error` : undefined}
            onClick={() => save(mode, selected ? [...grants.values()] : [])}
          >
            Сохранить доступ
          </button>
          {selected && (
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy || !grants.size}
              onClick={() => {
                onEdit();
                setGrants(new Map());
              }}
            >
              Только переписка
            </button>
          )}
        </div>
      </div>
    </Card>
  );
}

export function Telegram({ client, bridge, channel, status }: Props) {
  const { busy, checking, failed, request } = channel;
  const { state, bot, account, link, expiresAt, binding } = status;
  const [outcome, setOutcome] = useState<ChannelOutcome>(null);
  const saveError =
    state === "connected" && binding && outcome?.action === "projects" && outcome.kind === "error"
      ? outcome.text
      : null;
  const [revoking, setRevoking] = useState<ChannelStatus>();
  const [choosing, setChoosing] = useState<ChannelStatus>();
  const [editing, setEditing] = useState<ChannelStatus>();
  const key = channelKey(status);
  const stale =
    (choosing && channelKey(choosing) !== key) ||
    (revoking && channelKey(revoking) !== key) ||
    (editing && channelKey(editing) !== key);
  useEffect(() => {
    if (!stale) return;
    setChoosing(undefined);
    setRevoking(undefined);
    setEditing(undefined);
    setOutcome((previous) => ({ ...previous, kind: "error", text: conflict }));
  }, [stale]);
  const [expiredAt, setExpiredAt] = useState<number>();
  const id = useId();
  const pending = state === "pairing" || state === "confirm";
  const expired = expiresAt !== undefined && (expiresAt <= Date.now() || expiredAt === expiresAt);
  const pairing = state === "pairing" && !expired;
  const start =
    pairing && link && /^https:\/\/t\.me\/([A-Za-z0-9_]+)\?start=([\w-]{1,64})$/.exec(link);
  const validLink =
    start && (!bot || start[1]?.toLowerCase() === bot.replace(/^@/, "").toLowerCase());

  useEffect(() => {
    if (!pending || !expiresAt || expired) return;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [pending, expiresAt, expired]);

  useEffect(() => {
    if (!pairing || busy || failed) return;
    // Только открытая привязка. Следующий запрос — после ответа предыдущего.
    let stopped = false;
    let checking = false;
    let timer: number;
    const check = async () => {
      if (document.hidden || checking) return;
      window.clearTimeout(timer);
      checking = true;
      const next = await request();
      checking = false;
      if (!stopped && (!next || next.state === "pairing")) timer = window.setTimeout(check, 2500);
    };
    timer = window.setTimeout(check, 2500);
    document.addEventListener("visibilitychange", check);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [pairing, busy, failed, request]);

  async function change(input: ChannelChange, seen = status) {
    setOutcome({ kind: "busy", text: "Выполняю…", action: input.action });
    const next = await request({ change: input, seen });
    if (next?.error && channelKey(next) !== channelKey(seen)) {
      setOutcome({ kind: "error", text: conflict, action: input.action });
    } else if (!next || next.state === "error" || next.error) {
      setOutcome({ kind: "error", text: failures[input.action], action: input.action });
    } else if (input.action === "test" && next.state === "connected") {
      setOutcome({ kind: "ok", text: "Тестовое сообщение отправлено." });
    } else if (input.action === "control") {
      setOutcome(
        next.state === "connected" &&
          next.binding === input.binding &&
          next.control === input.control
          ? { kind: "ok", text: "Режим подключения сохранён." }
          : { kind: "error", text: failures.control },
      );
    } else if (input.action === "projects") {
      setEditing(undefined);
      setOutcome(
        (next.projectMode ?? "selected") === input.projectMode
          ? { kind: "ok", text: "Доступ сохранён." }
          : {
              kind: "error",
              action: input.action,
              text: "Сервер не подтвердил выбранный режим. Проверьте доступ.",
            },
      );
    } else {
      setEditing(undefined);
      setOutcome(null);
    }
  }

  async function openLink() {
    if (!validLink || !link || (expiresAt !== undefined && expiresAt <= Date.now())) return;
    try {
      const result = await bridge.openExternal(link);
      setOutcome(result === "copied" ? { kind: "ok", text: "Ссылка скопирована." } : null);
    } catch {
      setOutcome({
        kind: "error",
        text: "Не удалось открыть ссылку. Отправьте команду боту вручную.",
      });
    }
  }

  return (
    <section className="st-panel telegram" aria-labelledby={id}>
      <SectionHead
        id={id}
        title="Telegram"
        lead="Пишите Луне в личном чате. Сообщения проходят через Telegram и выбранную модель. Для работы бота оставьте сервер Luna включённым."
      />
      <div className="st-fields">
        <Card>
          <div className="st-field">
            <p className="st-label" role="status">
              {pending && expired ? "Срок привязки истёк" : titles[state]}
              {bot && ` · ${bot.startsWith("@") ? bot : `@${bot}`}`}
              {account && !pending && ` · ${account}`}
            </p>
            {state === "error" && (
              <p className="st-hint">
                Проверьте, что бот доступен и не используется другим сервером или webhook.
              </p>
            )}
            {pairing && validLink && link && (
              <>
                <p className="st-hint">
                  Отсканируйте код или откройте ссылку и нажмите «Старт». Можно отправить боту
                  команду <code>/start {start[2]}</code>.
                </p>
                <QRCodeSVG
                  role="img"
                  title="Одноразовая ссылка Telegram"
                  aria-label="Код для привязки Telegram"
                  size={164}
                  marginSize={4}
                  value={link}
                />
                <div className="st-actions">
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={busy}
                    onClick={openLink}
                  >
                    Открыть в Telegram
                  </button>
                </div>
              </>
            )}
            {pending && !expired && expiresAt && (
              <p className="st-hint">
                Подтвердите до {new Date(expiresAt).toLocaleTimeString("ru")} по местному времени.
              </p>
            )}
            {state === "confirm" && !expired && account && (
              <p className="st-hint">
                Подтвердите только свой аккаунт <strong>{account}</strong>. Чтобы ограничить доступ,
                выберите «Выбранные проекты».
              </p>
            )}
            <div className="st-actions">
              {state === "confirm" && !expired && account && (
                <ConfirmAccount
                  key={account}
                  busy={busy || checking || failed}
                  confirm={(projectMode) => {
                    if (expiresAt === undefined || expiresAt > Date.now())
                      void change({
                        action: "confirm",
                        account,
                        ...(projectMode === "selected" && { projectMode }),
                      });
                  }}
                />
              )}
              {pending && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void change({ action: "pair" })}
                >
                  Новая ссылка
                </button>
              )}
              {(state === "off" || state === "error") && bot && !binding && !account && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void change({ action: "pair" })}
                >
                  Привязать аккаунт
                </button>
              )}
              {state === "connected" && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void change({ action: "test" })}
                >
                  Отправить тест
                </button>
              )}
              {state === "disabled" && (
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => void change({ action: "enable" })}
                >
                  Включить канал
                </button>
              )}
              {(state === "connected" || state === "error") && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void change({ action: "disable" })}
                >
                  Выключить канал
                </button>
              )}
              {(pending ||
                failed ||
                state === "error" ||
                state === "connected" ||
                outcome?.kind === "error") && (
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={busy}
                  onClick={() => {
                    setOutcome(null);
                    void request();
                  }}
                >
                  Обновить статус
                </button>
              )}
            </div>
            {failed && (
              <p className="st-outcome st-outcome--error" role="alert">
                Не удалось обновить статус.
              </p>
            )}
            {!saveError && <OutcomeLine outcome={outcome} />}
          </div>
          {(state === "off" || state === "error") && !bot && !binding && !account && (
            <TokenForm
              key={key}
              busy={busy || checking}
              setup={(token) => void change({ action: "setup", token })}
            />
          )}
        </Card>
        {state === "connected" && binding && (
          <ProjectAccess
            key={key}
            client={client}
            status={status}
            busy={busy || checking || failed || !!stale}
            saveError={saveError}
            onControl={() => setChoosing(status)}
            onEdit={() => {
              setOutcome(null);
              setEditing((seen) => seen ?? status);
            }}
            save={(projectMode, projects) =>
              void change({ action: "projects", binding, projectMode, projects }, editing ?? status)
            }
          />
        )}
        {(state !== "off" || bot || binding) && (
          <div className="st-danger">
            <p className="st-hint">
              Отзыв доступа разорвёт привязку. Локальная история сохранится.
            </p>
            <button
              type="button"
              className="btn btn--danger"
              disabled={busy}
              onClick={() => setRevoking(status)}
            >
              Отозвать доступ
            </button>
          </div>
        )}
      </div>
      {choosing?.control && binding && !stale && (
        <ControlDialog
          current={choosing.control}
          owner={choosing.account ?? choosing.bot ?? "Telegram"}
          busy={busy || checking || failed}
          cancel={() => setChoosing(undefined)}
          save={(control) => {
            setChoosing(undefined);
            setEditing(undefined);
            void change({ action: "control", binding, control }, choosing);
          }}
        />
      )}
      {revoking && !stale && (
        <ConfirmDialog
          title="Отвязать Telegram?"
          tone="danger"
          message={
            <>
              <strong style={{ overflowWrap: "anywhere" }}>
                {[revoking.bot, revoking.account].filter(Boolean).join(" · ")}
              </strong>
              <p>
                Ожидающие поручения и отправка в этот чат остановятся. Для расписаний с доставкой
                только в Telegram понадобится другой получатель. Доставка в Luna сохранится.
              </p>
            </>
          }
          confirmDisabled={busy || checking || failed}
          confirmLabel="Отвязать"
          onCancel={() => setRevoking(undefined)}
          onConfirm={() => {
            setRevoking(undefined);
            void change({ action: "unlink" }, revoking);
          }}
        />
      )}
    </section>
  );
}
