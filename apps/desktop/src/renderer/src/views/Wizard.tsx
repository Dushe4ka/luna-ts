/** @jsxImportSource react */
// Мастер первого запуска (спека «Мастер первого запуска»): модель → «Работать без интернета?»
// → «Открыть папку» или «Начать в Личном». Показывается вместо «Мастерской», пока модель не
// настроена; сам Esc его не закрывает.
import { type LunaClient, ServerError } from "@luna/client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { needsWizard, type StartTarget } from "../state/firstRun.ts";
import { errorText, useSettings } from "../state/settings.ts";
import { Planner } from "./Planner.tsx";
import { type Outcome, OutcomeLine } from "./settings/controls.tsx";
import { OFFLINE_EFFECTS } from "./settings/Offline.tsx";
import { ProviderForm } from "./settings/ProviderForm.tsx";

const PERSONAL_DIR_CHANGED = "Личная папка изменилась. Откройте планировщик ещё раз.";

const STEPS = [
  {
    name: "Модель",
    title: "Модель",
    lead: "Выберите облачного провайдера или подключите свой сервер с API, совместимым с OpenAI.",
  },
  {
    name: "Сеть",
    title: "Работать без интернета?",
    lead: "Можно использовать модель на этом компьютере или сервер в локальной сети. Режим можно изменить в настройках.",
  },
  {
    name: "Старт",
    title: "С чего начнём?",
    lead: "Выберите, где Luna будет работать с файлами.",
  },
] as const;

interface WizardProps {
  /** `null` — связь потеряна: действия недоступны. */
  client: LunaClient | null;
  bridge: LunaBridge;
  /** Мастер пройден: с чего начать «Мастерской». */
  onDone: (target: StartTarget) => void;
}

// Чат с черновиками без реплик отсутствует в общем списке сессий.
async function openPersonalPlanner(client: LunaClient, dir: string) {
  const key = `luna.planner.session:${dir}`;
  const id = window.localStorage.getItem(key);
  if (id && /^[a-zA-Z0-9_-]+$/.test(id)) {
    try {
      await client.sessionSchedules(id);
      return id;
    } catch (error) {
      if (!(error instanceof ServerError && error.status === 404)) throw error;
    }
  }
  const created = await client.createPersonalSession({ expectedPersonalDir: dir });
  window.localStorage.setItem(key, created.id);
  return created.id;
}

export function Wizard({ client, bridge, onDone }: WizardProps) {
  const { settings, error, patch } = useSettings(client);
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const [plannerSession, setPlannerSession] = useState<string | null>(null);
  const [configureModel, setConfigureModel] = useState(false);
  const plannerRoot = useRef<HTMLDivElement>(null);
  const plannerButton = useRef<HTMLButtonElement>(null);
  const lastSession = useRef<{ dir: string | null; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // «Сохранить и продолжить» нажато: шаг сменится, как только модель окажется настроенной
  // (ключ сохраняется отдельно, и настройки перечитываются уже после ответа на сохранение)
  const [advance, setAdvance] = useState(false);
  const viewport = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  // смена шага уводит фокус на заголовок: читалка экрана называет новый шаг
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
    if (plannerSession !== null) {
      plannerRoot.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
      return;
    }
    if (lastSession.current && step === 0) plannerButton.current?.focus();
    else title.current?.focus({ preventScroll: true });
  }, [step, plannerSession]);

  const go = (next: typeof step) => {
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

  async function openPlanner() {
    if (!client || busy) return;
    setBusy(true);
    setOutcome(null);
    try {
      // Папка могла смениться в другом окне, в том числе после отказа при создании.
      const dir = (await client.getSettings()).personal_dir ?? null;
      const id = dir
        ? await openPersonalPlanner(client, dir)
        : lastSession.current?.dir === dir
          ? lastSession.current.id
          : (await client.createPersonalSession()).id;
      // Пока проверяли сохранённый ID или ждали ответ о создании, папка могла смениться.
      const currentDir = (await client.getSettings()).personal_dir ?? null;
      if (currentDir !== dir) {
        setOutcome({ kind: "error", text: PERSONAL_DIR_CHANGED });
        return;
      }
      setConfigureModel(false);
      lastSession.current = { dir, id };
      setPlannerSession(id);
    } catch (error) {
      setOutcome({
        kind: "error",
        text:
          error instanceof ServerError && error.code === "personal_dir_changed"
            ? PERSONAL_DIR_CHANGED
            : "Не удалось открыть планировщик. Проверьте локальный сервер Luna.",
      });
    } finally {
      setBusy(false);
    }
  }
  // Не опрашивать сохранённый сервер до первого изменения формы. Сам клиент
  // общий с другими окнами, его методы и транспорт не изменяем.
  const formClient = useMemo(() => {
    if (!client || configureModel) return client;
    return new Proxy(client, {
      get(target, key) {
        if (key === "providerModels") return async () => null;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }, [client, configureModel]);
  const configured = settings !== null && !needsWizard(settings);

  useEffect(() => {
    if (!advance || !configured || step !== 0) return;
    setAdvance(false);
    setOutcome(null);
    setStep(1);
  }, [advance, configured, step]);

  if (plannerSession !== null) {
    const close = () => setPlannerSession(null);
    const setupChat = () => {
      setOutcome({ kind: "error", text: "Для работы в чате сначала настройте модель." });
      close();
    };
    return (
      <div ref={plannerRoot} className="wizard" data-platform={bridge.platform}>
        <div className="wizard-drag" aria-hidden="true" />
        {client ? (
          <Planner
            client={client}
            sessionId={plannerSession}
            onClose={close}
            onAsk={setupChat}
            onOpenChat={setupChat}
          />
        ) : (
          <div className="wizard__viewport">
            <p role="status">Связь с Luna прервана.</p>
            <button type="button" className="btn" onClick={close}>
              К настройке
            </button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="wizard" data-platform={bridge.platform}>
      <div className="wizard-drag" aria-hidden="true" />
      <main
        ref={viewport}
        className="wizard__viewport"
        aria-label="Настройка Luna"
        aria-busy={busy}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: область прокрутки доступна по Shift+Tab для PageUp, PageDown, Home и End.
        tabIndex={0}
      >
        <section className="wizard__card st-panel">
          <ol className="wizard__steps" aria-label="Этапы настройки">
            {STEPS.map(({ name }, index) => (
              <li key={name} aria-current={index === step ? "step" : undefined}>
                <span aria-hidden="true">{index < step ? "✓" : index + 1}</span>
                {name}
              </li>
            ))}
          </ol>
          <header className="st-head">
            <div className="wizard__heading">
              <h1
                key={step}
                ref={title}
                tabIndex={-1}
                className="st-title"
                aria-describedby="wizard-progress"
              >
                {STEPS[step].title}
              </h1>
              <span id="wizard-progress">
                Шаг {step + 1} из {STEPS.length}
              </span>
            </div>
            <p className="st-lead">{STEPS[step].lead}</p>
          </header>
          {step === 0 && (
            <>
              <div className="st-fields">
                <button
                  type="button"
                  className="btn"
                  ref={plannerButton}
                  style={{ minHeight: 44, height: "auto", whiteSpace: "normal" }}
                  disabled={busy || client === null || advance}
                  onClick={() => void openPlanner()}
                >
                  Открыть планировщик без модели
                </button>
                <OutcomeLine outcome={outcome} />
                <div className="st-fields" onChangeCapture={() => setConfigureModel(true)}>
                  <ProviderForm
                    client={busy ? null : formClient}
                    settings={settings}
                    patch={patch}
                    saveLabel="Сохранить и продолжить"
                    onSaved={() => setAdvance(true)}
                  />
                </div>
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
            <div className="st-fields">
              <div className="st-field wizard__effects">
                <p className="st-label">Без интернета недоступны</p>
                <ul className="st-bullets">
                  {OFFLINE_EFFECTS.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="st-actions">
                <button
                  type="button"
                  className={settings?.offline ? "btn btn--primary" : "btn"}
                  disabled={busy || client === null}
                  onClick={() => void chooseOffline(true)}
                >
                  Да, без интернета
                </button>
                <button
                  type="button"
                  className={settings?.offline ? "btn" : "btn btn--primary"}
                  disabled={busy || client === null}
                  onClick={() => void chooseOffline(false)}
                >
                  Нет, интернет есть
                </button>
              </div>
              <OutcomeLine outcome={outcome} />
            </div>
          )}

          {step === 2 && (
            <div className="st-fields">
              <div className="wizard__choices">
                <button
                  type="button"
                  className="btn wizard__choice"
                  disabled={busy || client === null}
                  aria-labelledby="wizard-project"
                  aria-describedby="wizard-project-hint"
                  onClick={() => void openFolder()}
                >
                  <strong id="wizard-project">Открыть папку</strong>
                  <span id="wizard-project-hint">Продолжить работу с файлами проекта</span>
                </button>
                <button
                  type="button"
                  className="btn wizard__choice"
                  disabled={busy || client === null}
                  aria-labelledby="wizard-personal"
                  aria-describedby="wizard-personal-hint"
                  onClick={() => void startPersonal()}
                >
                  <strong id="wizard-personal">Начать в Личном</strong>
                  <span id="wizard-personal-hint">Общаться с Luna без проекта</span>
                </button>
              </div>
              <OutcomeLine outcome={outcome} />
            </div>
          )}
          {step > 0 && (
            <div className="wizard__nav">
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => go(step === 2 ? 1 : 0)}
              >
                Назад
              </button>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
