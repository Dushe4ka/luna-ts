/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { useEffect, useState } from "react";
import { Icon } from "./Icon.tsx";
import "../styles/sidebar-navigation.css";

interface Props {
  client: LunaClient | null;
  plannerOpen: boolean;
  hidden: boolean;
  onPlanner: () => void;
  onPlugins: (() => void) | null;
}

/** Считаем только действующие расписания, включая временно приостановленные. */
function useScheduleCount(client: LunaClient | null) {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    setCount(null);
    if (!client?.scheduleCount) return;
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      try {
        const value = await client.scheduleCount();
        if (current === revision) setCount(value);
      } catch {
        // Ошибку загрузки показывает сам планировщик. Не выдаём её за пустой список.
        if (current === revision) setCount(null);
      }
    };
    void refresh();
    window.addEventListener("luna-planner-change", refresh);
    return () => {
      revision++;
      window.removeEventListener("luna-planner-change", refresh);
    };
  }, [client]);
  return count;
}

export function SidebarNavigation({ client, hidden, plannerOpen, onPlanner, onPlugins }: Props) {
  const count = useScheduleCount(client);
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
