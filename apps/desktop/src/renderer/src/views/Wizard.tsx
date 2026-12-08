/** @jsxImportSource react */
// Мастер первого запуска (спека «Мастер первого запуска»): модель → «Работать без интернета?»
// → «Открыть папку» или «Начать в Личном». Показывается вместо «Мастерской», пока модель не
// настроена; сам Esc его не закрывает.
import type { LunaClient } from "@luna/client";
import { useEffect, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { needsWizard, type StartTarget } from "../state/firstRun.ts";
import { errorText, useSettings } from "../state/settings.ts";
import { type Outcome, OutcomeLine } from "./settings/controls.tsx";
import { OFFLINE_EFFECTS } from "./settings/Offline.tsx";
import { ProviderForm } from "./settings/ProviderForm.tsx";

const STEPS = 3;

interface WizardProps {
  /** `null` — связь потеряна: действия недоступны. */
  client: LunaClient | null;
  bridge: LunaBridge;
  /** Мастер пройден: с чего начать «Мастерской». */
  onDone: (target: StartTarget) => void;
}

export function Wizard({ client, bridge, onDone }: WizardProps) {
  const { settings, error, patch } = useSettings(client);
  const [step, setStep] = useState(0);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  // «Сохранить и продолжить» нажато: шаг сменится, как только модель окажется настроенной
  // (ключ сохраняется отдельно, и настройки перечитываются уже после ответа на сохранение)
  const [advance, setAdvance] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);

  // смена шага уводит фокус на заголовок: читалка экрана называет новый шаг
  // biome-ignore lint/correctness/useExhaustiveDependencies: `step` — повод перенести фокус
  useEffect(() => {
    title.current?.focus();
  }, [step]);

  const go = (next: number) => {
    setOutcome(null);
    setStep(next);
  };

  const chooseOffline = async (offline: boolean) => {
    setBusy(true);
    setOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch({ offline });
      go(2);
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  // действие шага 3: любая ошибка — в строку итога, шаг остаётся
  const finish = async (action: () => Promise<StartTarget | null>) => {
    if (client === null || busy) return;
    setBusy(true);
    setOutcome(null);
    try {
      const target = await action();
      if (target !== null) onDone(target);
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const openFolder = () =>
    finish(async () => {
      const folder = await bridge.pickFolder();
      if (folder === null || client === null) return null;
      const added = await client.addProject(folder);
      return { kind: "project", workdir: added.workdir };
    });

  const startPersonal = () =>
    finish(async () => {
      if (client === null) return null;
      const made = await client.createPersonalSession();
      return { kind: "task", id: made.id, workdir: made.workdir };
    });

  const configured = settings !== null && !needsWizard(settings);
  const offlineNow = settings?.offline === true;

  useEffect(() => {
    if (!advance || !configured || step !== 0) return;
    setAdvance(false);
    setOutcome(null);
    setStep(1);
  }, [advance, configured, step]);

  return (
    <main className="wizard" data-platform={bridge.platform} aria-busy={busy}>
      <div className="wizard-drag" aria-hidden="true" />
      <section className="wizard__card st-panel">
        <p className="wizard__step">
          Шаг {step + 1} из {STEPS}
        </p>

        {step === 0 && (
          <>
            <header className="st-head">
              <h1 ref={title} tabIndex={-1} className="st-title">
                Модель
              </h1>
              <p className="st-lead">
                Облачный провайдер с ключом или свой сервер, совместимый с OpenAI. Luna работает с
                тем, что вы подключите.
              </p>
            </header>
            <div className="st-fields">
              <ProviderForm
                client={client}
                settings={settings}
                patch={patch}
                saveLabel="Сохранить и продолжить"
                onSaved={() => setAdvance(true)}
              />
              {advance && !configured && (
                <p className="st-hint" role="status">
                  Чтобы продолжить, сохраните ключ API — без него облачная модель не ответит.
                </p>
              )}
            </div>
            {error !== null && (
              <p className="st-outcome st-outcome--error" role="alert">
                {error}
              </p>
            )}
          </>
        )}

        {step === 1 && (
          <>
            <header className="st-head">
              <h1 ref={title} tabIndex={-1} className="st-title">
                Работать без интернета?
              </h1>
              <p className="st-lead">
                Для закрытого контура: Luna не ходит в интернет сама. Выбор можно поменять в
                настройках.
              </p>
            </header>
            <div className="st-fields">
              <div className="st-field">
                <p className="st-label">Что выключит режим</p>
                <ul className="st-bullets">
                  {OFFLINE_EFFECTS.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="st-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy || client === null}
                  aria-pressed={offlineNow}
                  onClick={() => void chooseOffline(true)}
                >
                  Да, без интернета
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || client === null}
                  onClick={() => void chooseOffline(false)}
                >
                  Нет, интернет есть
                </button>
              </div>
              <OutcomeLine outcome={outcome} />
            </div>
            <div className="wizard__nav">
              <button type="button" className="btn btn--ghost" onClick={() => go(0)}>
                Назад
              </button>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <header className="st-head">
              <h1 ref={title} tabIndex={-1} className="st-title">
                С чего начнём?
              </h1>
              <p className="st-lead">
                Откройте папку проекта — или поговорите с Luna в «Личном»: материалы лягут в
                отдельную папку.
              </p>
            </header>
            <div className="st-fields">
              <div className="st-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy || client === null}
                  onClick={() => void openFolder()}
                >
                  Открыть папку
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || client === null}
                  onClick={() => void startPersonal()}
                >
                  Начать в Личном
                </button>
              </div>
              <OutcomeLine outcome={outcome} />
            </div>
            <div className="wizard__nav">
              <button type="button" className="btn btn--ghost" onClick={() => go(1)}>
                Назад
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
