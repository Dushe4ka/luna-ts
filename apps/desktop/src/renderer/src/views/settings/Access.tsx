/** @jsxImportSource react */
// Настройки → «Доступ»: уровень по умолчанию (`full` — только через диалог подтверждения и
// `confirm_full`) и правила «разрешено / спрашивать / запрещено» (`/permissions`). При первом
// включении полного доступа — необязательное предложение добавить безопасные запреты.
import type { LunaClient, Permissions, Settings, SettingsPatch } from "@luna/client";
import { useEffect, useId, useRef, useState } from "react";
import { FullAccessDialog } from "../../components/FullAccessDialog.tsx";
import { ACCESS_LABELS } from "../../lib/access.ts";
import { ACCESS_ORDER, type AccessLevel } from "../../state/commands.ts";
import { errorText, onSettingsChanged } from "../../state/settings.ts";
import { Card, type Outcome, OutcomeLine, SectionHead } from "./controls.tsx";

/** Что разрешает уровень (спека «Уровни доступа»). */
const LEVEL_HINTS: Readonly<Record<AccessLevel, string>> = {
  ask: "Без спроса — только чтение и поиск. Правки, удаление и команды — с вопросом.",
  edits: "Без спроса — ещё и правки файлов внутри проекта.",
  auto: "Без спроса — всё внутри проекта, кроме правил «Спрашивать».",
  full: "Без спроса — всё, включая файлы вне проекта. Запреты действуют.",
};

/** Безопасные запреты, которые предлагаются при первом включении полного доступа. */
export const SAFE_DENIES: readonly string[] = ["fs:.env", "fs:~/.ssh/**", "execute:rm -rf *"];

/** Предложение запретов уже показывали (localStorage окна). */
const OFFERED_KEY = "luna.safeDeniesOffered";

function wasOffered(): boolean {
  try {
    return window.localStorage.getItem(OFFERED_KEY) === "1";
  } catch {
    return false;
  }
}

function markOffered(): void {
  try {
    window.localStorage.setItem(OFFERED_KEY, "1");
  } catch {
    // не сохранилось — предложение может появиться ещё раз
  }
}

const KINDS = [
  { kind: "allow", title: "Разрешено", hint: "Без спроса на любом уровне, кроме запретов." },
  { kind: "ask", title: "Спрашивать", hint: "Всегда с вопросом (кроме полного доступа)." },
  { kind: "deny", title: "Запрещено", hint: "Никогда, даже при полном доступе." },
] as const;

type Kind = (typeof KINDS)[number]["kind"];

interface AccessProps {
  client: LunaClient | null;
  settings: Settings | null;
  patch: (patch: SettingsPatch) => Promise<Settings>;
}

export function Access({ client, settings, patch }: AccessProps) {
  const ids = useId();
  const [asking, setAsking] = useState(false);
  const [levelOutcome, setLevelOutcome] = useState<Outcome>(null);
  const [rules, setRules] = useState<Permissions | null>(null);
  const [rulesOutcome, setRulesOutcome] = useState<Outcome>(null);
  const [offer, setOffer] = useState(false);
  // правила перечитываются на `settings_changed` (их мог поменять TUI или другой экран):
  // запись целиком поверх устаревшего списка потеряла бы чужую правку
  const [version, setVersion] = useState(0);
  useEffect(() => onSettingsChanged(() => setVersion((v) => v + 1)), []);
  // номер записи: чтение, начатое до записи, не затирает её ответ
  const saves = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` — повод перечитать
  useEffect(() => {
    if (client === null) return;
    let alive = true;
    const started = saves.current;
    client.getPermissions().then(
      (got) => {
        if (alive && saves.current === started) setRules(got);
      },
      (err: unknown) => {
        // уже показанное сообщение (итог записи и т. п.) не затираем
        if (alive && saves.current === started) {
          setRulesOutcome((prev) => prev ?? { kind: "error", text: errorText(err) });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [client, version]);

  const level = settings?.access ?? null;

  const setLevel = async (next: AccessLevel) => {
    setLevelOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch(next === "full" ? { access: "full", confirm_full: true } : { access: next });
      setLevelOutcome(null);
    } catch (err) {
      setLevelOutcome({ kind: "error", text: errorText(err) });
      return;
    }
    if (next === "full" && !wasOffered()) {
      // правила неизвестны (не прочитались) — не предлагаем и не отмечаем «показано»:
      // предложение появится, когда правила будут известны
      if (rules === null) {
        setRulesOutcome({
          kind: "error",
          text: "Не удалось прочитать правила — безопасные запреты предложим позже.",
        });
        return;
      }
      if (SAFE_DENIES.some((rule) => !rules.deny.includes(rule))) setOffer(true);
      else markOffered();
    }
  };

  const choose = (next: AccessLevel) => {
    if (next === level) return;
    if (next === "full") setAsking(true);
    else void setLevel(next);
  };

  /** Записать правила целиком; ответ сервера — новые правила. */
  const save = async (next: Permissions): Promise<boolean> => {
    if (client === null) return false;
    saves.current += 1;
    setRulesOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      setRules(await client.putPermissions(next));
      setRulesOutcome(null);
      return true;
    } catch (err) {
      setRulesOutcome({ kind: "error", text: errorText(err) });
      return false;
    }
  };

  const addRule = (kind: Kind, rule: string) => {
    if (rules === null) return Promise.resolve(false);
    if (rules[kind].includes(rule)) return Promise.resolve(true);
    return save({ ...rules, [kind]: [...rules[kind], rule] });
  };

  const removeRule = (kind: Kind, rule: string) => {
    if (rules === null) return;
    void save({ ...rules, [kind]: rules[kind].filter((r) => r !== rule) });
  };

  const acceptOffer = async () => {
    setOffer(false);
    markOffered();
    if (rules === null) return;
    const deny = [...rules.deny, ...SAFE_DENIES.filter((rule) => !rules.deny.includes(rule))];
    await save({ ...rules, deny });
  };

  const busy = levelOutcome?.kind === "busy";

  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Доступ"
        lead="Что Luna делает без спроса. Уровень можно сменить и для одной задачи — бейджем над полем ввода."
      />
      <div className="st-fields">
        <Card>
          <fieldset className="st-group" disabled={settings === null || client === null || busy}>
            <legend className="st-label">Уровень по умолчанию</legend>
            <div className="st-radios">
              {ACCESS_ORDER.map((value) => (
                <label
                  key={value}
                  className={value === "full" ? "st-radio st-radio--full" : "st-radio"}
                >
                  <input
                    type="radio"
                    name={`${ids}-level`}
                    value={value}
                    checked={level === value}
                    onChange={() => choose(value)}
                  />
                  <span className="st-radio__text">
                    <span>{ACCESS_LABELS[value]}</span>
                    <span className="st-hint">{LEVEL_HINTS[value]}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <OutcomeLine outcome={levelOutcome} />
        </Card>

        {offer && (
          <section className="st-offer" aria-labelledby={`${ids}-offer`}>
            <p id={`${ids}-offer`} className="st-offer__title">
              Добавить безопасные запреты?
            </p>
            <p className="st-hint">
              Даже с полным доступом Luna не тронет файлы .env и ключи ~/.ssh и не выполнит rm -rf.
              Это необязательно.
            </p>
            <ul className="st-list">
              {SAFE_DENIES.map((rule) => (
                <li key={rule} className="st-list__text">
                  {rule}
                </li>
              ))}
            </ul>
            <div className="st-actions">
              <button type="button" className="btn btn--primary" onClick={() => void acceptOffer()}>
                Добавить запреты
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setOffer(false);
                  markOffered();
                }}
              >
                Не нужно
              </button>
            </div>
          </section>
        )}

        <p className="st-hint">
          Правило — инструмент или группа и шаблон: <code>fs:.env</code>, <code>write:src/**</code>,{" "}
          <code>execute:git status</code>. Запреты действуют на любом уровне, даже при полном
          доступе. Правила применяются к новым задачам; открытые задачи увидят их после{" "}
          <code>/reload</code>.
        </p>
        <Card>
          {KINDS.map(({ kind, title, hint }) => (
            <RuleList
              key={kind}
              title={title}
              hint={hint}
              rules={rules?.[kind] ?? null}
              disabled={client === null || rules === null || rulesOutcome?.kind === "busy"}
              onAdd={(rule) => addRule(kind, rule)}
              onRemove={(rule) => removeRule(kind, rule)}
            />
          ))}
          <OutcomeLine outcome={rulesOutcome} />
        </Card>
      </div>
      {asking && (
        <FullAccessDialog
          initialScope="always"
          hideScope
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            void setLevel("full");
          }}
        />
      )}
    </section>
  );
}

interface RuleListProps {
  title: string;
  hint: string;
  /** `null` — правила ещё не загружены. */
  rules: readonly string[] | null;
  disabled: boolean;
  onAdd: (rule: string) => Promise<boolean>;
  onRemove: (rule: string) => void;
}

/** Один список правил: строки с «Удалить» и поле «Добавить». */
function RuleList({ title, hint, rules, disabled, onAdd, onRemove }: RuleListProps) {
  const [draft, setDraft] = useState("");
  const add = async () => {
    const rule = draft.trim();
    if (rule === "") return;
    // неверное правило остаётся в поле — его можно поправить
    if (await onAdd(rule)) setDraft("");
  };
  return (
    <fieldset className="st-group st-field">
      <legend className="st-label">{title}</legend>
      <p className="st-hint">{hint}</p>
      {rules !== null && rules.length > 0 && (
        <ul className="st-list" aria-label={title}>
          {rules.map((rule) => (
            <li key={rule} className="st-list__row">
              <span className="st-list__text">{rule}</span>
              <button
                type="button"
                className="btn btn--small"
                disabled={disabled}
                aria-label={`Удалить правило ${rule}`}
                onClick={() => onRemove(rule)}
              >
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="st-inline"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <input
          className="st-input st-input--mono"
          value={draft}
          aria-label={`Новое правило: ${title.toLowerCase()}`}
          placeholder="инструмент:шаблон"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <button type="submit" className="btn" disabled={disabled || draft.trim() === ""}>
          Добавить
        </button>
      </form>
    </fieldset>
  );
}
