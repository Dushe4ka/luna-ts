/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { useEffect, useState } from "react";
import { Icon } from "./Icon.tsx";
import "../styles/sidebar-navigation.css";

interface Props {
  client: LunaClient | null;
  plannerOpen: boolean;
  automationsOpen: boolean;
  hidden: boolean;
  onPlanner: () => void;
  onAutomations: () => void;
  onPlugins: (() => void) | null;
}

/** Считаем только действующие расписания, включая временно приостановленные. */
function usePlannerSummary(client: LunaClient | null) {
  const [summary, setSummary] = useState<Awaited<ReturnType<LunaClient["plannerSummary"]>> | null>(
    null,
  );
  useEffect(() => {
    setSummary(null);
    if (!client?.plannerSummary) return;
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      try {
        const value = await client.plannerSummary();
        if (current === revision) setSummary(value);
      } catch {
        // Ошибку загрузки показывает сам планировщик. Не выдаём её за пустой список.
        if (current === revision) setSummary(null);
      }
    };
    void refresh();
    window.addEventListener("luna-planner-change", refresh);
    return () => {
      revision++;
      window.removeEventListener("luna-planner-change", refresh);
    };
  }, [client]);
  return summary;
}

export function SidebarNavigation({
  client,
  hidden,
  plannerOpen,
  automationsOpen,
  onPlanner,
  onAutomations,
  onPlugins,
}: Props) {
  const summary = usePlannerSummary(client);
  const count = summary?.count ?? null;
  const unavailable = !client ? "Нет связи с Luna" : undefined;
  return (
    <nav className="tasks__nav" aria-label="Разделы" aria-hidden={hidden || undefined}>
      <button
        type="button"
        className="btn"
        aria-label="Планировщик"
        aria-description={count === null ? undefined : `Расписаний: ${count}`}
        aria-current={plannerOpen ? "page" : undefined}
        disabled={!client}
        onClick={onPlanner}
      >
        <Icon name="calendar" size={17} />
        Планировщик
        {count !== null && <small>{count > 99 ? "99+" : count}</small>}
      </button>
      {(summary?.automationsV1 || automationsOpen) && (
        <button
          type="button"
          className="btn"
          aria-current={automationsOpen ? "page" : undefined}
          disabled={!client}
          onClick={onAutomations}
        >
          <Icon name="automation" size={17} />
          Автоматизации
        </button>
      )}
      <button
        type="button"
        className="btn"
        disabled={!client || !onPlugins}
        title={unavailable}
        aria-description={unavailable}
        onClick={onPlugins ?? undefined}
      >
        <Icon name="plugin" size={17} />
        Плагины
      </button>
    </nav>
  );
}
