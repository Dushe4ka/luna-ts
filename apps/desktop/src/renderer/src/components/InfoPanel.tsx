/** @jsxImportSource react */
// Правая панель D1: сведения о задаче — папка, модель, доступ, расход (`GET /state`).
import type { LunaClient } from "@luna/client";
import { useEffect, useId, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { accessLabel } from "../lib/access.ts";
import { shortPath } from "../lib/paths.ts";
import { usageText } from "../lib/usage.ts";
import { useTaskStateVersion } from "../state/commands.ts";
import type { OpenTask } from "../state/projects.ts";
import { AgentsPanel } from "./Agents.tsx";
import { Icon } from "./Icon.tsx";
import { MaterialsPanel } from "./MaterialsPanel.tsx";

interface InfoPanelProps {
  id?: string;
  /** Панель выехала поверх ленты в узком окне. */
  drawer?: boolean;
  /** Узкое окно: панель выехала поверх ленты — кнопка «Закрыть». */
  onClose?: () => void;
  /** `null` — связь потеряна: остаются последние сведения. */
  client: LunaClient | null;
  task: OpenTask | null;
  /** Статус задачи: после смены (например, ход закончился) сведения перечитываются. */
  status: string | null;
  readOnly: boolean;
  onReveal: (path: string) => void;
  bridge?: LunaBridge;
}

interface Info {
  model: string;
  access: string;
  usage: string;
}

type Loaded = { kind: "loading" } | { kind: "ok"; info: Info } | { kind: "failed" };

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function InfoPanel({
  id: panelId,
  drawer = false,
  onClose,
  client,
  task,
  status,
  readOnly,
  onReveal,
  bridge,
}: InfoPanelProps) {
  const [agents, setAgents] = useState(false);
  const contentId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (drawer) closeButton.current?.focus();
  }, [drawer]);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const id = task?.id ?? null;
  const workdir = task?.workdir ?? null;
  // поле ввода сменило уровень доступа или модель — сведения перечитываются
  const version = useTaskStateVersion(id);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `status` и `version` — поводы перечитать: после хода и команд меняются модель, доступ и расход
  useEffect(() => {
    if (client === null || id === null || workdir === null || readOnly) return;
    let alive = true;
    setLoaded({ kind: "loading" });
    client.state(id, workdir).then(
      (data) => {
        if (!alive) return;
        const model = str(data.model);
        const provider = str(data.provider);
        setLoaded({
          kind: "ok",
          info: {
            model: provider && model ? `${model} · ${provider}` : model || provider,
            access: str(data.access),
            usage: usageText(str(data.usage_summary)),
          },
        });
      },
      () => {
        if (alive) setLoaded({ kind: "failed" });
      },
    );
    return () => {
      alive = false;
    };
  }, [client, id, workdir, status, readOnly, version]);

  return (
    <aside id={panelId} className={drawer ? "info info--drawer" : "info"} aria-label="О задаче">
      <div className="info__head">
        {task === null ? (
          <h2 className="info__title">О задаче</h2>
        ) : (
          <div className="agent-tabs" role="tablist" aria-label="Раздел задачи">
            {["О задаче", "Агенты"].map((label, index) => {
              const selected = Number(agents) === index;
              return (
                <button
                  type="button"
                  key={label}
                  role="tab"
                  aria-controls={contentId}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setAgents(index === 1)}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const next =
                      event.key === "Home" ? false : event.key === "End" ? true : !agents;
                    setAgents(next);
                    event.currentTarget.parentElement
                      ?.querySelectorAll("button")
                      [Number(next)]?.focus();
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        {onClose !== undefined && (
          <button
            ref={closeButton}
            type="button"
            className="info__close"
            aria-label={drawer ? "Закрыть" : "Свернуть панель «О задаче»"}
            title={drawer ? "Закрыть" : "Свернуть панель"}
            onClick={onClose}
          >
            <Icon name={drawer ? "close" : "sidebar"} size={16} />
          </button>
        )}
      </div>
      <div
        className="info-content"
        id={contentId}
        role="tabpanel"
        aria-label={agents && task ? "Агенты" : "О задаче"}
      >
        {agents && task ? (
          <AgentsPanel locked={readOnly || client === null} />
        ) : (
          <>
            {task === null ? (
              <p className="info__empty">
                Откройте задачу, чтобы увидеть её папку, модель и расход.
              </p>
            ) : (
              <dl className="info__list">
                <div>
                  <dt>Папка</dt>
                  <dd>
                    <span className="info__path" title={task.workdir}>
                      {shortPath(task.workdir)}
                    </span>
                    {!readOnly && (
                      <button type="button" className="link" onClick={() => onReveal(task.workdir)}>
                        Показать в папке
                      </button>
                    )}
                  </dd>
                </div>
                {readOnly ? (
                  <div>
                    <dt>Состояние</dt>
                    <dd>Папка не найдена — история только для чтения</dd>
                  </div>
                ) : loaded.kind === "failed" ? (
                  <div>
                    <dt>Сведения</dt>
                    <dd>Не удалось получить сведения о задаче</dd>
                  </div>
                ) : (
                  <>
                    <div>
                      <dt>Модель</dt>
                      <dd>{loaded.kind === "ok" ? loaded.info.model || "—" : "…"}</dd>
                    </div>
                    <div>
                      <dt>Доступ</dt>
                      <dd
                        className={
                          loaded.kind === "ok" && loaded.info.access === "full"
                            ? "info__full"
                            : undefined
                        }
                      >
                        {loaded.kind === "ok" ? accessLabel(loaded.info.access) || "—" : "…"}
                      </dd>
                    </div>
                    <div>
                      <dt>Расход</dt>
                      <dd>
                        {loaded.kind === "ok" ? loaded.info.usage || "пока нет расхода" : "…"}
                      </dd>
                    </div>
                  </>
                )}
              </dl>
            )}
            {id !== null && bridge !== undefined && (
              <MaterialsPanel
                key={id}
                client={client}
                sessionId={id}
                status={status}
                bridge={bridge}
              />
            )}
          </>
        )}
      </div>
    </aside>
  );
}
