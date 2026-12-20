/** @jsxImportSource react */
// Форма провайдера модели: выбор (пресеты и свои серверы), свой сервер (название, адрес, ключ,
// «понимает картинки»), модель, «Сохранить», «Проверить подключение». Общая для «Настройки →
// Модель и сервер» и мастера первого запуска. Ключ после сохранения не показывается.
import {
  type LunaClient,
  type ProviderCheck,
  type ProviderCheckRequest,
  type ProviderEntry,
  type ProviderModelsRequest,
  ServerError,
  type Settings,
  type SettingsPatch,
} from "@luna/client";
import { readable } from "@luna/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { modelErrorText } from "../../lib/model-error.ts";
import { settingsChanged } from "../../state/settings.ts";
import { type Outcome, OutcomeLine } from "./controls.tsx";

import "./provider-form.css";

/** Пункт «новый свой сервер» в списке провайдеров. */
const NEW = "\u0000new";
const CHECK_FAILED = "Не удалось подключиться. Проверьте адрес сервера и доступ к сети.";
const SAVE_FAILED =
  "Не удалось подтвердить изменение настроек. Откройте настройки заново и проверьте значения.";
const INVALID_ADDRESS = "Укажите адрес сервера, который начинается с http:// или https://.";
const SAVE_OFFLINE_ADDRESS =
  "В режиме «Без интернета» сначала сохраните адрес внутреннего сервера в настройках.";

function saveFailure(error: unknown): string {
  if (!(error instanceof ServerError) || error.code !== "invalid_setting") return SAVE_FAILED;
  if (error.detail === "base_url must be an http(s) URL") return INVALID_ADDRESS;
  if (error.detail?.includes("would use the key variable")) {
    return "Другой сервер уже использует эту переменную ключа. Выберите другое название.";
  }
  return "Настройки отклонены. Проверьте название сервера, адрес и модель.";
}

function keyFailure(error: unknown): string {
  // readable сохраняет произвольную деталь ответа, поэтому передаём только известный код.
  if (
    error instanceof ServerError &&
    error.code &&
    error.status &&
    ["bad_key", "empty_key", "too_large", "cannot_store", "key_not_needed"].includes(error.code)
  ) {
    return readable(`HTTP ${error.status}: ${error.code}`);
  }
  return "Не удалось подтвердить сохранение ключа. Проверьте подключение.";
}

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

interface ProviderFormProps {
  client: LunaClient | null;
  settings: Settings | null;
  patch: (patch: SettingsPatch) => Promise<Settings>;
  /** Подпись главной кнопки (мастер: «Сохранить и продолжить»). */
  saveLabel?: string;
  /** Сохранение (и ключ, если вводили) прошло. */
  onSaved?: () => void;
}

/** Подсказка в поле ключа: облаку нужен ключ, своему серверу и ollama — не всегда. */
export function keyPlaceholder(hasKey: boolean, optional: boolean): string {
  if (hasKey) return "Новый ключ — чтобы заменить";
  return optional ? "Ключ, если сервер его требует" : "API-ключ";
}

/** Не подставляем первую модель автоматически: пользователь мог уже ввести свою. */
function useProviderModels(client: LunaClient | null, target: ProviderModelsRequest | null) {
  const [models, setModels] = useState<string[] | null | "loading" | undefined>(undefined);
  useEffect(() => {
    setModels(undefined);
    if (!client || !target) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setModels("loading");
      try {
        const ids = await client.providerModels(target, controller.signal);
        if (!controller.signal.aborted) setModels(ids);
      } catch {
        if (!controller.signal.aborted) setModels(null);
      }
    }, 500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, target]);
  return models;
}

export function ProviderForm({
  client,
  settings,
  patch,
  saveLabel = "Сохранить",
  onSaved,
}: ProviderFormProps) {
  const ids = useId();
  const providers = settings?.providers ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const choice = selected ?? settings?.provider ?? null;
  const entry = providers.find((p) => p.name === choice);
  const isNew = choice === NEW;
  const isCustom = isNew || entry?.kind === "custom";

  const [form, setForm] = useState<Form>(() => formOf(entry, settings));
  // выбор провайдера (или первые пришедшие настройки) заново заполняет форму
  const formKey = `${choice ?? ""}\n${settings === null ? "" : "loaded"}\n${entry?.base_url ?? ""}`;
  const [shownKey, setShownKey] = useState(formKey);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<ProviderCheck | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const checkVersion = useRef(0);
  const invalidateCheck = () => {
    checkVersion.current++;
    setChecking(false);
    setCheck(null);
    setCheckError(null);
  };
  if (shownKey !== formKey) {
    invalidateCheck();
    setShownKey(formKey);
    setForm(formOf(isNew ? undefined : entry, settings));
  }

  const set = (patchForm: Partial<Form>) => {
    if ("baseUrl" in patchForm || "key" in patchForm || "model" in patchForm) invalidateCheck();
    setForm((prev) => ({ ...prev, ...patchForm }));
  };
  const busy = outcome?.kind === "busy";
  const offline = client === null || settings === null;

  const base = form.baseUrl.trim();
  const apiKey = form.key.trim();
  const name = entry?.name;
  const changedUrl = isCustom && base !== (entry?.base_url ?? "");
  const savedKeyAtOtherUrl = changedUrl && entry?.has_key === true;
  const target = useMemo<ProviderModelsRequest | null>(() => {
    if (offline || busy) return null;
    if (isCustom) {
      if (!/^https?:\/\/[^/\s]+/i.test(base)) return null;
      if (apiKey || changedUrl || isNew) {
        return { base_url: base, ...(apiKey ? { key: apiKey } : {}) };
      }
    }
    if (!name) return null;
    if (!isCustom && name !== "ollama" && (settings?.offline || !apiKey)) return null;
    return { provider: name, ...(apiKey ? { key: apiKey } : {}) };
  }, [offline, busy, isCustom, base, changedUrl, apiKey, isNew, name, settings?.offline]);
  const discovered = useProviderModels(client, target);
  const models =
    (Array.isArray(discovered) && discovered.length ? discovered : check?.models) ?? [];
  const choose = (value: string) => {
    setSelected(value);
    setOutcome(null);
  };

  const save = async () => {
    if (client === null || settings === null || savedKeyAtOtherUrl) return;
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
      setOutcome({ kind: "error", text: saveFailure(err) });
      return;
    }
    if (isNew) setSelected(name);
    if (key !== "") {
      try {
        // без папки: ключ общий, сервер ищет провайдера в пользовательском конфиге
        await client.setKey(name, key);
      } catch (err) {
        setOutcome({
          kind: "error",
          text: `Настройки сохранены. ${keyFailure(err)}`,
        });
        return;
      } finally {
        // ключ не остаётся в окне ни при удаче, ни при ошибке
        set({ key: "" });
      }
      // `has_key` изменился — перечитать настройки
      settingsChanged();
    }
    setOutcome({ kind: "ok", text: "Сохранено" });
    onSaved?.();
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
      request = {
        provider: entry.name,
        ...(key ? { key } : {}),
        ...(model !== "" ? { model } : {}),
      };
    }
    const version = ++checkVersion.current;
    setChecking(true);
    setCheck(null);
    setCheckError(null);
    try {
      const result = await client.checkProvider(request);
      if (version !== checkVersion.current) return;
      setCheck(result);
      const first = result.models[0];
      if (model === "" && first !== undefined) setForm((prev) => ({ ...prev, model: first }));
    } catch {
      if (version === checkVersion.current) setCheckError(CHECK_FAILED);
    } finally {
      if (version === checkVersion.current) setChecking(false);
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
      setOutcome({ kind: "error", text: saveFailure(err) });
    }
  };

  const hasKey = !isNew && !changedUrl && entry?.has_key === true;
  const isCurrent = entry !== undefined && settings?.provider === entry.name;

  return (
    <>
      <div className="st-field">
        <label htmlFor={`${ids}-provider`}>Провайдер</label>
        <select
          id={`${ids}-provider`}
          className="st-input"
          value={choice ?? ""}
          disabled={offline || busy}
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
              className={isNew ? "st-input" : "st-input st-input--readonly"}
              value={form.name}
              readOnly={!isNew}
              placeholder="например, work"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set({ name: event.currentTarget.value })}
            />
            <p className="st-hint">
              {isNew
                ? "Латинские строчные буквы, цифры, «-» и «_»."
                : "Название сервера не меняется."}
            </p>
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
              disabled={busy}
              onChange={(event) => set({ baseUrl: event.currentTarget.value, key: "" })}
            />
            {savedKeyAtOtherUrl && (
              <p className="st-hint" role="status">
                Ключ сохранён для прежнего адреса. Добавьте новый адрес как отдельный сервер.
              </p>
            )}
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
          placeholder={keyPlaceholder(hasKey, isCustom || entry?.name === "ollama")}
          autoComplete="off"
          spellCheck={false}
          disabled={offline || busy}
          onChange={(event) => set({ key: event.currentTarget.value })}
        />
        {hasKey && <p className="st-hint st-hint--ok">{KEY_SAVED}</p>}
      </div>

      <div className="st-field provider-model-field">
        <label htmlFor={`${ids}-model`}>Модель</label>
        <div className="provider-model-input">
          <input
            id={`${ids}-model`}
            className="st-input st-input--mono"
            value={form.model}
            placeholder={entry?.default_model ?? "имя модели"}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => set({ model: event.currentTarget.value })}
          />
          {models.length > 0 && (
            <span className="provider-dropdown">
              <span aria-hidden="true">
                Выбрать <span className="provider-arrow" />
              </span>
              <select
                className="provider-models"
                aria-label="Доступные модели"
                value={models.includes(form.model) ? form.model : ""}
                onChange={(event) => set({ model: event.currentTarget.value })}
              >
                <option value="" disabled>
                  Выбрать из списка ({models.length})
                </option>
                {models.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </span>
          )}
        </div>
        <div role="status" className="st-hint provider-models-status">
          {discovered === "loading"
            ? "Получаю список моделей…"
            : models.length
              ? `Доступно моделей: ${models.length}. Можно ввести имя вручную.`
              : discovered === null
                ? "Не удалось получить список. Введите имя модели вручную."
                : discovered?.length === 0
                  ? "Список пуст. Введите имя модели вручную."
                  : null}
        </div>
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
          disabled={offline || busy || savedKeyAtOtherUrl || choice === null}
          onClick={() => void save()}
        >
          {saveLabel}
        </button>
        <button
          type="button"
          className="btn"
          disabled={offline || busy || checking || choice === null}
          aria-busy={checking}
          onClick={() => void runCheck()}
        >
          {checking ? "Проверяю…" : "Проверить подключение"}
        </button>
      </div>
      <OutcomeLine outcome={outcome} />
      <CheckResult check={check} error={checkError} />
      {entry?.kind === "custom" && (
        <div className="st-danger">
          <p className="st-hint">
            {isCurrent
              ? "Чтобы удалить этот сервер, сначала выберите другой провайдер."
              : "Адрес и ключ сервера будут удалены."}
          </p>
          <button
            type="button"
            className="btn btn--danger btn--small"
            disabled={offline || busy || isCurrent}
            onClick={() => setRemoving(true)}
          >
            Удалить сервер
          </button>
        </div>
      )}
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
    </>
  );
}

function checkFailure(check: ProviderCheck): string {
  const error = check.error ?? "";
  if (error === "invalid base_url") return INVALID_ADDRESS;
  if (error === SAVE_OFFLINE_ADDRESS) return SAVE_OFFLINE_ADDRESS;
  if (error.endsWith(" has no OpenAI-compatible address to check")) {
    return "У провайдера нет совместимого с OpenAI адреса для проверки подключения.";
  }
  if (error.startsWith("offline mode:"))
    return "В режиме «Без интернета» выберите внутренний сервер.";
  return (
    modelErrorText(error) ??
    (check.ok ? "Список моделей получен. Не удалось проверить ответ модели." : CHECK_FAILED)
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
  if (!check.ok || check.error) {
    return (
      <div className="st-check-result st-check-result--bad" role="status">
        <p>{checkFailure(check)}</p>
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
