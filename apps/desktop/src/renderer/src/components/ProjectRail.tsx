/** @jsxImportSource react */
// Полоса проектов: «Личное», проекты двумя буквами, «+». На значке — сколько задач ждут
// решения и идёт ли работа; то же текстом в подписи кнопки.
import { initials, type RailItem } from "../state/projects.ts";
import { Icon } from "./Icon.tsx";

interface ProjectRailProps {
  onCollapse?: () => void;
  items: readonly RailItem[];
  selected: string | null;
  onSelect: (key: string) => void;
  onAdd: () => void;
  /** Папки добавляются: «+» показывает ожидание. */
  adding?: boolean;
  /** Шестерёнка внизу полосы: открыть настройки. */
  onSettings?: () => void;
}

/** Подпись кнопки: полное имя и состояние словами. */
export function railLabel(item: RailItem): string {
  const parts: string[] = [];
  if (item.waiting > 0) parts.push(`${item.waiting} ждут решения`);
  if (item.running) parts.push("идёт работа");
  if (!item.exists) parts.push("папка не найдена");
  return parts.length === 0 ? item.name : `${item.name}: ${parts.join(", ")}`;
}

export function ProjectRail({
  items,
  selected,
  onSelect,
  onAdd,
  adding = false,
  onSettings,
  onCollapse,
}: ProjectRailProps) {
  return (
    <nav className="rail" aria-label="Проекты">
      {items.map((item) => {
        const current = item.key === selected;
        const classes = ["rail-item"];
        if (item.kind === "personal") classes.push("rail-item--personal");
        if (!item.exists) classes.push("rail-item--missing");
        return (
          <button
            key={item.key}
            type="button"
            className={classes.join(" ")}
            aria-label={railLabel(item)}
            aria-current={current ? "true" : undefined}
            title={railLabel(item)}
            onClick={() => onSelect(item.key)}
          >
            {item.kind === "personal" ? (
              <Icon name="personal" size={18} />
            ) : (
              <span aria-hidden="true">{initials(item.name)}</span>
            )}
            {item.waiting > 0 && (
              <span className="rail-count" aria-hidden="true">
                {item.waiting > 99 ? "99+" : item.waiting}
              </span>
            )}
            {item.running && <span className="rail-run" aria-hidden="true" />}
          </button>
        );
      })}
      <button
        type="button"
        className="rail-item rail-item--add"
        aria-label="Открыть папку"
        aria-busy={adding || undefined}
        title="Открыть папку"
        onClick={onAdd}
      >
        <Icon name="plus" size={18} />
      </button>
      {onCollapse && (
        <button
          className="rail-item rail-item--settings"
          type="button"
          title="Свернуть в Луну"
          aria-label="Свернуть в Луну"
          onClick={onCollapse}
        >
          <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            aria-hidden="true"
          >
            <path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9Z" />
          </svg>
        </button>
      )}
      {onSettings !== undefined && (
        <button
          type="button"
          className="rail-item rail-item--settings"
          style={onCollapse ? { marginTop: 0 } : undefined}
          aria-label="Настройки"
          title="Настройки"
          onClick={onSettings}
        >
          <Icon name="settings" size={18} />
        </button>
      )}
    </nav>
  );
}
