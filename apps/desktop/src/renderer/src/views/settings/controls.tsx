/** @jsxImportSource react */
// Общие элементы разделов настроек: переключатель, итог действия, заголовок раздела.
import type { ReactNode } from "react";

interface SwitchProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
  /** Пояснение под подписью. */
  hint?: string;
  onChange: (checked: boolean) => void;
}

/** Переключатель «вкл/выкл»: настоящий флажок с ролью switch, дорожка — оформление. */
export function Switch({ label, checked, disabled = false, hint, onChange }: SwitchProps) {
  return (
    <label className="st-switch" data-disabled={disabled || undefined}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="st-switch__track" aria-hidden="true" />
      <span className="st-switch__text">
        <span>{label}</span>
        {hint !== undefined && <span className="st-hint">{hint}</span>}
      </span>
    </label>
  );
}

/** Итог последнего действия раздела. */
export type Outcome = { kind: "busy" | "ok" | "error"; text: string } | null;

/** Строка итога: «Сохраняю…», «Сохранено», ошибка — с ролью alert. */
export function OutcomeLine({ outcome }: { outcome: Outcome }) {
  if (outcome === null) return null;
  if (outcome.kind === "error") {
    return (
      <p className="st-outcome st-outcome--error" role="alert">
        {outcome.text}
      </p>
    );
  }
  return (
    <p className={`st-outcome st-outcome--${outcome.kind}`} role="status">
      {outcome.text}
    </p>
  );
}

/** Заголовок и вводная строка раздела. */
export function SectionHead({ id, title, lead }: { id: string; title: string; lead?: ReactNode }) {
  return (
    <header className="st-head">
      <h2 id={id} className="st-title">
        {title}
      </h2>
      {lead !== undefined && <p className="st-lead">{lead}</p>}
    </header>
  );
}
