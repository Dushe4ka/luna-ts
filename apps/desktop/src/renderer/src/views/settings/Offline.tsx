/** @jsxImportSource react */
// Настройки → «Без интернета»: тумблер `[network] offline`, что он выключает (спека «Режим
// „Без интернета“») и предупреждения сервера из `/state.warnings` открытой задачи.
import type { LunaClient, Settings, SettingsPatch } from "@luna/client";
import { useEffect, useId, useState } from "react";
import type { OpenTask } from "../../state/projects.ts";
import { errorText, onSettingsChanged } from "../../state/settings.ts";
import { Card, type Outcome, OutcomeLine, SectionHead, Switch } from "./controls.tsx";

/** Что выключает режим (спека). */
export const OFFLINE_EFFECTS: readonly string[] = [
  "Поиск в интернете и другие сетевые инструменты агента",
  "Загрузка списка облачных моделей и установка расширений из интернета",
];

/** Предупреждение сервера по-русски; незнакомое — как есть. */
export function warningText(warning: string): string {
  const provider = /^provider "(.+)" is not on the local network/.exec(warning);
  if (provider !== null) {
    return `Провайдер «${provider[1]}» не в локальной сети — в офлайне не заработает.`;
  }
  const mcp = /^MCP server command "(.+)" needs the internet/.exec(warning);
  if (mcp !== null) {
    return `MCP-сервер «${mcp[1]}» — нужен интернет, если пакет не скачан заранее.`;
  }
  return warning;
}

/** Предупреждения `/state` открытой задачи; перечитываются после смены настроек. */
function useWarnings(client: LunaClient | null, task: OpenTask | null): string[] | null {
  const [warnings, setWarnings] = useState<string[] | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => onSettingsChanged(() => setVersion((v) => v + 1)), []);
  const id = task?.id ?? null;
  const workdir = task?.workdir ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` — повод перечитать
  useEffect(() => {
    if (client === null || id === null || workdir === null) {
      setWarnings(null);
      return;
    }
    let alive = true;
    client.state(id, workdir).then(
      (data) => {
        if (!alive) return;
        const list = Array.isArray(data.warnings) ? data.warnings : [];
        setWarnings(list.filter((w): w is string => typeof w === "string"));
      },
      () => {
        if (alive) setWarnings(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [client, id, workdir, version]);
  return warnings;
}

interface OfflineProps {
  client: LunaClient | null;
  settings: Settings | null;
  patch: (patch: SettingsPatch) => Promise<Settings>;
  /** Открытая задача: предупреждения сервера — для её проекта. */
  task: OpenTask | null;
}

export function Offline({ client, settings, patch, task }: OfflineProps) {
  const ids = useId();
  const [outcome, setOutcome] = useState<Outcome>(null);
  const warnings = useWarnings(client, task);
  const offline = settings?.offline === true;

  const toggle = async (next: boolean) => {
    setOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch({ offline: next });
      setOutcome(null);
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    }
  };

  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Без интернета"
        lead="Для закрытого контура: Luna не ходит в интернет сама. Настройка общая — действует и в окне, и в терминале."
      />
      <div className="st-fields">
        <Card>
          <Switch
            label="Работать без интернета"
            checked={offline}
            disabled={client === null || settings === null || outcome?.kind === "busy"}
            onChange={(next) => void toggle(next)}
          />
          <OutcomeLine outcome={outcome} />
        </Card>
        <Card>
          <div className="st-field">
            <p className="st-label">{offline ? "Выключено" : "Что выключится"}</p>
            <ul className="st-bullets">
              {OFFLINE_EFFECTS.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
          <p className="st-hint">
            Готовые навыки в разделе «Плагины» → «Каталог» доступны без интернета. Свои пакеты можно
            добавить из папки, ZIP или локального каталога.
          </p>
          {offline && (
            <div className="st-field">
              <p className="st-label">Предупреждения</p>
              {warnings === null ? (
                <p className="st-hint">Предупреждения для проекта видны, когда открыта задача.</p>
              ) : warnings.length === 0 ? (
                <p className="st-hint">Предупреждений нет.</p>
              ) : (
                <ul className="st-warnings">
                  {warnings.map((w) => (
                    <li key={w} className="st-warn">
                      {warningText(w)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Card>
      </div>
    </section>
  );
}
