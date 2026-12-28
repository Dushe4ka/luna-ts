/** @jsxImportSource react */
import { AutomationCapacity } from "@luna/protocol";
import type { AutomationsStore } from "@luna/react";
import { useEffect, useState } from "react";

/** Общая настройка сервера не входит в версию графа и историю редактора. */
export function Capacity({ store }: { store: AutomationsStore }) {
  const [saved, setSaved] = useState<AutomationCapacity>();
  const [mode, setMode] = useState<AutomationCapacity["mode"]>("balanced");
  const [limit, setLimit] = useState("");
  const [state, setState] = useState<
    "loading" | "unsupported" | "failed" | "idle" | "saving" | "saved" | "error"
  >("loading");

  useEffect(() => {
    if (state !== "loading") return;
    let active = true;
    store.capacity().then(
      (value) => {
        if (!active) return;
        if (!value) {
          setState("unsupported");
          return;
        }
        setSaved(value);
        setMode(value.mode);
        setLimit(value.mode === "custom" ? String(value.limit) : "");
        setState("idle");
      },
      () => {
        if (active) setState("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [store, state]);
  if (state === "unsupported") return null;
  if (state === "loading") return <small role="status">Читаю лимит сервера…</small>;
  if (state === "failed")
    return (
      <div className="ae-row">
        <span role="alert">Не удалось прочитать лимит сервера.</span>
        <button type="button" onClick={() => setState("loading")}>
          Загрузить лимит заново
        </button>
      </div>
    );
  const parsed = AutomationCapacity.safeParse(
    mode === "custom" ? { mode, limit: Number(limit) } : { mode },
  );
  const unchanged =
    saved?.mode === mode && (saved.mode !== "custom" || saved.limit === Number(limit));
  const busy = state === "saving";
  async function save() {
    if (busy || unchanged || !parsed.success) return;
    setState("saving");
    try {
      const result = await store.capacity(parsed.data);
      if (
        !result ||
        result.mode !== mode ||
        (result.mode === "custom" && result.limit !== Number(limit))
      )
        throw Error();
      setSaved(result);
      setState("saved");
    } catch {
      setState("error");
    }
  }
  return (
    <section
      aria-label="Общий лимит"
      style={{
        borderBottom: "1px solid var(--border)",
        paddingBottom: "var(--space-3)",
        marginBottom: "var(--space-3)",
      }}
    >
      <strong>Общий лимит для всех сценариев</strong>
      <small>
        Сколько тяжёлых задач сервер может выполнять одновременно. При высокой нагрузке сервер
        снижает лимит.
      </small>
      <div className="ae-row">
        <label>
          Нагрузка сервера
          <select
            disabled={busy}
            value={mode}
            onChange={(e) => {
              setMode(e.currentTarget.value as AutomationCapacity["mode"]);
              setState("idle");
            }}
          >
            <option value="eco">Экономный · 1</option>
            <option value="balanced">Сбалансированный · 3</option>
            <option value="performance">Производительный · 6</option>
            <option value="custom">Свой лимит</option>
          </select>
        </label>
        {mode === "custom" && (
          <label>
            Лимит тяжёлых задач
            <input
              type="number"
              disabled={busy}
              value={limit}
              min={1}
              max={32}
              step={1}
              aria-invalid={!parsed.success}
              onInput={(e) => {
                setLimit(e.currentTarget.value);
                setState("idle");
              }}
            />
          </label>
        )}
        <button type="button" disabled={busy || unchanged || !parsed.success} onClick={save}>
          {busy ? "Сохраняю…" : "Сохранить лимит"}
        </button>
      </div>
      {!parsed.success && <small role="alert">Введите целое число от 1 до 32.</small>}
      {state === "saved" && <small role="status">Лимит сервера сохранён</small>}
      {state === "error" && (
        <div className="ae-row">
          <span role="alert">Сохранение не подтверждено.</span>
          <button type="button" onClick={() => setState("loading")}>
            Сверить с сервером
          </button>
        </div>
      )}
    </section>
  );
}
