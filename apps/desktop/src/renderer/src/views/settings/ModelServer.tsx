/** @jsxImportSource react */
// Настройки → «Модель и сервер»: провайдер (пресеты и свои серверы), свой сервер (название,
// адрес, ключ, «понимает картинки»), модель, «Проверить подключение», одновременные запросы к
// модели и лимит стоимости задачи. Ключ после сохранения не показывается — только «сохранён».
import type {
  LunaClient,
  ProviderCheck,
  ProviderCheckRequest,
  ProviderEntry,
  Settings,
  SettingsPatch,
} from "@luna/client";
import { useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { errorText, keyFolder, settingsChanged } from "../../state/settings.ts";
import { type Outcome, OutcomeLine, SectionHead } from "./controls.tsx";

/** Пункт «новый свой сервер» в списке провайдеров. */
const NEW = "\u0000new";

/** Имя своего сервера — как его принимает сервер Luna (`CUSTOM_NAME` в settings.ts сервера). */
const CUSTOM_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Ключ сохранён: само значение окно не знает и не показывает. */
export const KEY_SAVED = "•••• сохранён";

/** Текст спеки для модели без вызова инструментов (дословно). */
export const TOOLS_NO =
  "Модель отвечает, но не вызывает инструменты — Luna сможет только разговаривать";

const TOOLS_TEXT: Readonly<Record<ProviderCheck["tools"], string>> = {
  yes: "Модель вызывает инструменты",
  no: TOOLS_NO,
  unknown: "Не удалось проверить, вызывает ли модель инструменты",
};

interface Form {
  name: string;
  baseUrl: string;
  key: string;
  model: string;
  vision: boolean;
}

function formOf(entry: ProviderEntry | undefined, settings: Settings | null): Form {
  const current = entry !== undefined && settings?.provider === entry.name;
  return {
    name: entry?.name ?? "",
    baseUrl: entry?.base_url ?? "",
    key: "",
    model: (current ? settings?.model : entry?.default_model) ?? entry?.default_model ?? "",
    vision: entry?.vision === true,
  };
}

/** Целое ≥ 1 или пусто (по умолчанию); иначе `undefined` — ошибка ввода. */
function parseConcurrent(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  return /^\d+$/.test(t) && Number(t) >= 1 ? Number(t) : undefined;
}

/** Число ≥ 0 или пусто (без лимита); иначе `undefined`. */
function parseCost(text: string): number | null | undefined {
  const t = text.trim().replace(",", ".");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

interface ModelServerProps {
  client: LunaClient | null;
  settings: Settings | null;
  patch: (patch: SettingsPatch) => Promise<Settings>;
}

export function ModelServer({ client, settings, patch }: ModelServerProps) {
  const ids = useId();
  const providers = settings?.providers ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const choice = selected ?? settings?.provider ?? null;
  const entry = providers.find((p) => p.name === choice);
  const isNew = choice === NEW;
  const isCustom = isNew || entry?.kind === "custom";

  const [form, setForm] = useState<Form>(() => formOf(entry, settings));
  // выбор провайдера (или первые пришедшие настройки) заново заполняет форму
  const formKey = `${choice ?? ""}\n${settings === null ? "" : "loaded"}`;
  const [shownKey, setShownKey] = useState(formKey);
  if (shownKey !== formKey) {
    setShownKey(formKey);
    setForm(formOf(isNew ? undefined : entry, settings));
  }

  const [outcome, setOutcome] = useState<Outcome>(null);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<ProviderCheck | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const [concurrent, setConcurrent] = useState("");
  const [cost, setCost] = useState("");
  const [limitsOutcome, setLimitsOutcome] = useState<Outcome>(null);
  const loaded = settings !== null;
  // поля лимитов — из настроек, когда они пришли (дальше их правит человек)
  // biome-ignore lint/correctness/useExhaustiveDependencies: только при первой загрузке
  useEffect(() => {
    if (settings === null) return;
    setConcurrent(settings.max_concurrent === null ? "" : String(settings.max_concurrent));
    setCost(settings.max_cost === null ? "" : String(settings.max_cost));
  }, [loaded]);

  const set = (patchForm: Partial<Form>) => setForm((prev) => ({ ...prev, ...patchForm }));
  const busy = outcome?.kind === "busy";
  const offline = client === null || settings === null;

  const choose = (value: string) => {
    setSelected(value);
    setOutcome(null);
    setCheck(null);
    setCheckError(null);
  };

  const save = async () => {
    if (client === null || settings === null) return;
    const name = isNew ? form.name.trim() : (entry?.name ?? "");
    const model = form.model.trim();
    const key = form.key.trim();
    let body: SettingsPatch;
    if (isCustom) {
      if (isNew && !CUSTOM_NAME.test(name)) {
        setOutcome({
          kind: "error",
          text: "Название — латинские строчные буквы, цифры, «-» и «_» (до 32 знаков).",
        });
        return;
      }
      if (isNew && providers.some((p) => p.name === name)) {
        setOutcome({ kind: "error", text: `Провайдер «${name}» уже есть.` });
        return;
      }
      if (form.baseUrl.trim() === "") {
        setOutcome({ kind: "error", text: "Укажите адрес сервера." });
        return;
      }
      body = {
        custom: {
          name,
          base_url: form.baseUrl.trim(),
          ...(model !== "" ? { default_model: model } : {}),
          vision: form.vision,
        },
        provider: name,
        ...(model !== "" ? { model } : {}),
      };
    } else {
      body = { provider: name, ...(model !== "" ? { model } : {}) };
    }
    setOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch(body);
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
      return;
    }
    if (isNew) setSelected(name);
    if (key !== "") {
      try {
        const folder = await keyFolder(client, settings.personal_dir);
        await client.setKey(name, key, folder);
      } catch (err) {
        setOutcome({ kind: "error", text: `Настройки сохранены, а ключ — нет: ${errorText(err)}` });
        return;
      } finally {
        // ключ не остаётся в окне ни при удаче, ни при ошибке
        set({ key: "" });
      }
      // `has_key` изменился — перечитать настройки
      settingsChanged();
    }
    setOutcome({ kind: "ok", text: "Сохранено" });
  };

  const runCheck = async () => {
    if (client === null || checking) return;
    const model = form.model.trim();
    const key = form.key.trim();
    // несохранённый адрес (или ключ) проверяется как есть, сохранённый — по имени
    const unsaved =
      isCustom && (isNew || form.baseUrl.trim() !== (entry?.base_url ?? "") || key !== "");
    let request: ProviderCheckRequest;
    if (unsaved) {
      if (form.baseUrl.trim() === "") {
        setCheckError("Укажите адрес сервера.");
        return;
      }
      request = {
        base_url: form.baseUrl.trim(),
        ...(key !== "" ? { key } : {}),
        ...(model !== "" ? { model } : {}),
      };
    } else {
      if (entry === undefined) return;
      request = { provider: entry.name, ...(model !== "" ? { model } : {}) };
    }
    setChecking(true);
    setCheck(null);
    setCheckError(null);
    try {
      const result = await client.checkProvider(request);
      setCheck(result);
      if (model === "" && result.models[0] !== undefined) set({ model: result.models[0] });
    } catch (err) {
      setCheckError(errorText(err));
    } finally {
      setChecking(false);
    }
  };

  const remove = async () => {
    setRemoving(false);
    if (entry === undefined) return;
    setOutcome({ kind: "busy", text: "Удаляю…" });
    try {
      await patch({ custom: { name: entry.name, remove: true } });
      setSelected(null);
      setOutcome({ kind: "ok", text: `Сервер «${entry.name}» удалён` });
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    }
  };

  const saveLimits = async () => {
    const maxConcurrent = parseConcurrent(concurrent);
    const maxCost = parseCost(cost);
    if (maxConcurrent === undefined) {
      setLimitsOutcome({ kind: "error", text: "Одновременных запросов — целое число от 1." });
      return;
    }
    if (maxCost === undefined) {
      setLimitsOutcome({ kind: "error", text: "Лимит стоимости — число от 0 или пусто." });
      return;
    }
    setLimitsOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch({ max_concurrent: maxConcurrent, max_cost: maxCost });
      setLimitsOutcome({ kind: "ok", text: "Сохранено" });
    } catch (err) {
      setLimitsOutcome({ kind: "error", text: errorText(err) });
    }
  };

  const hasKey = !isNew && entry?.has_key === true;
  const modelsId = `${ids}-models`;
  const isCurrent = entry !== undefined && settings?.provider === entry.name;

  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Модель и сервер"
        lead="Облачный провайдер с ключом или свой сервер, совместимый с OpenAI."
      />
      <div className="st-fields">
        <div className="st-field">
          <label htmlFor={`${ids}-provider`}>Провайдер</label>
          <select
            id={`${ids}-provider`}
            className="st-input"
            value={choice ?? ""}
            disabled={offline}
            onChange={(event) => choose(event.currentTarget.value)}
          >
            {choice === null && <option value="">—</option>}
            <optgroup label="Провайдеры">
              {providers
                .filter((p) => p.kind === "preset")
                .map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))}
            </optgroup>
            <optgroup label="Свои серверы">
              {providers
                .filter((p) => p.kind === "custom")
                .map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))}
              <option value={NEW}>+ Свой сервер…</option>
            </optgroup>
          </select>
          {isCurrent && <p className="st-hint">Сейчас используется</p>}
        </div>

        {isCustom && (
          <>
            <div className="st-field">
              <label htmlFor={`${ids}-name`}>Название</label>
              <input
                id={`${ids}-name`}
                className="st-input"
                value={form.name}
                disabled={!isNew}
                placeholder="work"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => set({ name: event.currentTarget.value })}
              />
              {isNew && <p className="st-hint">Латинские строчные буквы, цифры, «-» и «_».</p>}
            </div>
            <div className="st-field">
              <label htmlFor={`${ids}-url`}>Адрес</label>
              <input
                id={`${ids}-url`}
                className="st-input st-input--mono"
                value={form.baseUrl}
                placeholder="http://192.168.1.20:8000/v1"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => set({ baseUrl: event.currentTarget.value })}
              />
            </div>
          </>
        )}

        <div className="st-field">
          <label htmlFor={`${ids}-key`}>Ключ API</label>
          <input
            id={`${ids}-key`}
            className="st-input st-input--mono"
            type="password"
            value={form.key}
            placeholder={hasKey ? "Новый ключ — чтобы заменить" : "Ключ, если сервер его требует"}
            autoComplete="off"
            spellCheck={false}
            disabled={offline}
            onChange={(event) => set({ key: event.currentTarget.value })}
          />
          {hasKey && <p className="st-hint st-hint--ok">{KEY_SAVED}</p>}
        </div>

        <div className="st-field">
          <label htmlFor={`${ids}-model`}>Модель</label>
          <input
            id={`${ids}-model`}
            className="st-input st-input--mono"
            value={form.model}
            list={modelsId}
            placeholder={entry?.default_model ?? "имя модели"}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => set({ model: event.currentTarget.value })}
          />
          <datalist id={modelsId}>
            {(check?.models ?? []).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </div>

        {isCustom && (
          <label className="st-check">
            <input
              type="checkbox"
              checked={form.vision}
              onChange={(event) => set({ vision: event.currentTarget.checked })}
            />
            Модель понимает картинки
          </label>
        )}

        <div className="st-actions">
          <button
            type="button"
            className="btn btn--primary"
            disabled={offline || busy || choice === null}
            onClick={() => void save()}
          >
            Сохранить
          </button>
          <button
            type="button"
            className="btn"
            disabled={offline || checking || choice === null}
            aria-busy={checking}
            onClick={() => void runCheck()}
          >
            {checking ? "Проверяю…" : "Проверить подключение"}
          </button>
          {entry?.kind === "custom" && (
            <button
              type="button"
              className="btn btn--danger"
              disabled={offline || busy || isCurrent}
              title={isCurrent ? "Сначала выберите другой провайдер" : undefined}
              onClick={() => setRemoving(true)}
            >
              Удалить сервер
            </button>
          )}
        </div>
        <OutcomeLine outcome={outcome} />
        <CheckResult check={check} error={checkError} />

        <div className="st-divider" />

        <div className="st-row">
          <div className="st-field">
            <label htmlFor={`${ids}-concurrent`}>Одновременных запросов к модели</label>
            <input
              id={`${ids}-concurrent`}
              className="st-input st-input--short"
              inputMode="numeric"
              value={concurrent}
              placeholder={
                settings === null ? "" : `по умолчанию ${settings.max_concurrent_effective}`
              }
              onChange={(event) => setConcurrent(event.currentTarget.value)}
            />
          </div>
          <div className="st-field">
            <label htmlFor={`${ids}-cost`}>Лимит стоимости задачи, $</label>
            <input
              id={`${ids}-cost`}
              className="st-input st-input--short"
              inputMode="decimal"
              value={cost}
              placeholder="без лимита"
              onChange={(event) => setCost(event.currentTarget.value)}
            />
          </div>
        </div>
        <div className="st-actions">
          <button
            type="button"
            className="btn"
            disabled={offline || limitsOutcome?.kind === "busy"}
            onClick={() => void saveLimits()}
          >
            Сохранить лимиты
          </button>
        </div>
        <OutcomeLine outcome={limitsOutcome} />
      </div>
      {removing && entry !== undefined && (
        <ConfirmDialog
          title={`Удалить сервер «${entry.name}»?`}
          message="Адрес и сохранённый ключ этого сервера будут удалены."
          confirmLabel="Удалить"
          tone="danger"
          onCancel={() => setRemoving(false)}
          onConfirm={() => void remove()}
        />
      )}
    </section>
  );
}

/** Итог «Проверить подключение»: задержка, инструменты, окно контекста. */
function CheckResult({ check, error }: { check: ProviderCheck | null; error: string | null }) {
  if (error !== null) {
    return (
      <p className="st-outcome st-outcome--error" role="alert">
        {error}
      </p>
    );
  }
  if (check === null) return null;
  if (!check.ok) {
    return (
      <div className="st-check-result st-check-result--bad" role="status">
        <p>Не удалось подключиться{check.error ? `: ${check.error}` : "."}</p>
      </div>
    );
  }
  return (
    <div className="st-check-result" role="status">
      <p>
        Подключено
        {check.latency_ms !== null ? ` · задержка ${Math.round(check.latency_ms)} мс` : ""}
        {check.models.length > 0 ? ` · моделей: ${check.models.length}` : ""}
      </p>
      <p className={check.tools === "no" ? "st-check-result__warn" : undefined}>
        {TOOLS_TEXT[check.tools]}
      </p>
      <p>
        {check.context !== null
          ? `Окно контекста: ${check.context.toLocaleString("ru-RU")} токенов`
          : "Окно контекста сервер не сообщил — Luna возьмёт значение по умолчанию."}
      </p>
    </div>
  );
}
