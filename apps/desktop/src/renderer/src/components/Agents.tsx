/** @jsxImportSource react */
import type { AgentRun } from "@luna/protocol";
import type { useAgentActivity } from "@luna/react";
import { createContext, useContext, useEffect, useState } from "react";

import { Icon } from "./Icon.tsx";

type Activity = ReturnType<typeof useAgentActivity> & {
  openChat?: (run: AgentRun, source: HTMLButtonElement) => void;
  selectedRun?: string | undefined;
};
export const Agents = createContext<Activity | null>(null);

export const agentStatus = {
  queued: "В очереди",
  running: "Работает",
  done: "Завершён",
  error: "Ошибка",
  cancelled: "Отменён",
};
const live = (run: AgentRun) => run.status === "queued" || run.status === "running";
const clock = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export function AgentCard({ run, locked }: { run: AgentRun; locked: boolean }) {
  const activity = useContext(Agents);
  const stopping = activity?.stopping.has(run.id);
  const name = run.assignment?.name ?? run.name;
  return (
    <div className="agent" data-status={run.status}>
      <button
        type="button"
        className="agent__open"
        aria-expanded={activity?.selectedRun === run.id}
        aria-label={`Открыть чат агента ${name}`}
        disabled={!activity?.openChat}
        title="Открыть чат агента"
        onClick={(e) => activity?.openChat?.(run, e.currentTarget)}
      >
        <span className="agent-symbol">
          <Icon name="chat" size={17} />
        </span>
        <span className="agent__summary">
          <span className="agent__title">
            <strong>{name}</strong>
            <span>{agentStatus[run.status]}</span>
          </span>
          <span>
            {run.assignment ? (
              <span className="agent__goal">{run.assignment.goal}</span>
            ) : run.dynamic ? (
              "Разовая сборка"
            ) : (
              "Сохранённый профиль"
            )}
            {run.background ? " · в фоне" : ""}
          </span>
        </span>
        <span className="agent__more">
          <Icon name="back" size={14} />
        </span>
      </button>
      {live(run) && activity && (
        <button
          type="button"
          className="agent__stop"
          title="Остановить агента"
          disabled={locked || stopping}
          aria-label={`Остановить агента ${name}`}
          onClick={() => void activity.stop(run.id)}
        >
          {stopping ? (
            <>
              <span className="agent__progress">Останавливаем…</span>…
            </>
          ) : (
            <Icon name="stop" size={17} />
          )}
        </button>
      )}
    </div>
  );
}

function Timeline({ runs, locked }: { runs: AgentRun[]; locked: boolean }) {
  const active = runs.some(live);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const ordered = [...runs].sort((a, b) => a.createdAt - b.createdAt);
  const start = ordered[0]?.createdAt ?? 0;
  const endOf = (run: AgentRun) =>
    run.endedAt ?? (live(run) ? now : (run.startedAt ?? run.createdAt));
  const span = ordered.reduce((end, r) => Math.max(end, endOf(r)), start + 1) - start;
  const children = new Map<string | null, AgentRun[]>();
  const ids = new Set(runs.map((r) => r.id));
  for (const run of ordered) {
    const parent = run.parentId && ids.has(run.parentId) ? run.parentId : null;
    const group = children.get(parent) ?? [];
    group.push(run);
    children.set(parent, group);
  }
  function branch(group: AgentRun[], depth: number) {
    return (
      <ul>
        {group.map((run) => {
          const from = run.startedAt ?? run.createdAt;
          const length = Math.max(0, endOf(run) - from);
          const nested = children.get(run.id);
          return (
            <li key={run.id}>
              <div className="agents__time">
                {clock.format(from)} ·{" "}
                {(length / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} с
                {run.startedAt === null ? " ожидания" : ""}
              </div>
              <div className="agents__track" aria-hidden="true">
                <i
                  style={{
                    marginLeft: `min(calc(100% - 3px), ${(100 * (from - start)) / span}%)`,
                    width: `${(100 * length) / span}%`,
                  }}
                />
              </div>
              <div style={{ paddingInlineStart: Math.min(depth, 4) * 10 }}>
                <AgentCard run={run} locked={locked} />
              </div>
              {nested && branch(nested, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }
  return branch(children.get(null) ?? [], 0);
}

export function AgentsPanel({ locked }: { locked: boolean }) {
  const activity = useContext(Agents);
  if (!activity) return null;
  const { data, error, refresh } = activity;
  return (
    <section className="agents" aria-label="Активность агентов">
      {error && (
        <div role="alert">
          {error}{" "}
          <button type="button" onClick={refresh}>
            Обновить
          </button>
        </div>
      )}
      {data ? (
        <>
          <div role="status">
            Работают {data.runs.filter((r) => r.status === "running").length} из {data.maxParallel}{" "}
            · в очереди {data.runs.filter((r) => r.status === "queued").length}
          </div>
          {data.runs.length === 0 ? (
            <p>В этой задаче ещё не запускали агентов.</p>
          ) : (
            <Timeline runs={data.runs} locked={locked} />
          )}
        </>
      ) : (
        !error && <p>{locked ? "Данные недоступны" : "Загружаем агентов…"}</p>
      )}
    </section>
  );
}
