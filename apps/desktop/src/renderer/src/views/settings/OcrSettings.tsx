/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { OcrSettings, OcrStatus } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import { Card, OutcomeLine, Switch } from "./controls.tsx";

const reasons = {
  missing:
    "Для сканов нужен локальный комплект с языками. Его можно установить из файла без интернета.",
  incompatible: "Комплект предназначен для другой версии Luna или другой системы.",
  untrusted: "Luna не может подтвердить происхождение комплекта. Уточните версию у администратора.",
  invalid_pack: "Файл комплекта повреждён. Выберите другую копию.",
};

export function RecognitionSettings({ client }: { client: LunaClient }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, set] = useState<OcrStatus>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [confirm, ask] = useState(false);
  useEffect(() => {
    let current = true;
    void client.ocrStatus().then(
      (value) => {
        if (current) set(value);
      },
      () => {
        if (current) fail("Не удалось проверить локальный комплект.");
      },
    );
    return () => {
      current = false;
    };
  }, [client]);
  async function update(run: () => Promise<OcrStatus>) {
    if (busy) return;
    wait(true);
    fail("");
    ask(false);
    try {
      set(await run());
    } catch (e) {
      fail(e instanceof ServerError && e.detail ? e.detail : "Не удалось изменить настройки.");
    } finally {
      wait(false);
    }
  }
  function change(patch: Partial<OcrSettings>) {
    if (!status) return;
    const { enabled, languages, save } = status;
    void update(() => client.configureOcr({ enabled, languages, save, ...patch }));
  }
  return (
    <div className="st-field" aria-busy={busy}>
      <h3 className="st-label">Распознавание документов</h3>
      {status && (
        <Card>
          {status.pack === "ready" ? (
            <Switch
              disabled={busy}
              checked={status.enabled}
              onChange={(enabled) => change({ enabled })}
              label="Распознавать сканы по запросу"
              hint="Откройте PDF или изображение и выберите страницы. Распознавание выполняется на этом компьютере."
            />
          ) : (
            <p className="st-hint">{reasons[status.pack]}</p>
          )}
          {status.pack === "ready" && status.enabled && (
            <div className="st-field">
              <span className="st-label">Языки текста</span>
              <div className="st-actions">
                {(["rus", "eng"] as const).map((lang) => {
                  const checked = status.languages.includes(lang);
                  return (
                    <label className="st-switch" key={lang}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || (checked && status.languages.length === 1)}
                        onChange={() =>
                          change({
                            languages: checked
                              ? status.languages.filter((x) => x !== lang)
                              : [...status.languages, lang],
                          })
                        }
                      />
                      <span className="st-switch__track" aria-hidden="true" />
                      {lang === "rus" ? "Русский" : "Английский"}
                    </label>
                  );
                })}
              </div>
              <Switch
                label="Сохранять текст в чате"
                checked={status.canSave && status.save}
                disabled={busy || !status.canSave}
                hint={
                  status.canSave
                    ? "Готовые страницы можно использовать повторно. При удалении чата текст удалится."
                    : "Сохранение отключено для этой установки."
                }
                onChange={(save) => change({ save })}
              />
            </div>
          )}
          <div className="st-actions">
            <input
              hidden
              ref={input}
              type="file"
              aria-label="Файл комплекта распознавания"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (!file) return;
                if (file.size > 96 * 1024 * 1024) {
                  fail("Выберите комплект до 96 МиБ.");
                  return;
                }
                void update(() => client.installOcrPack(file));
              }}
            />
            {!confirm && (
              <button
                type="button"
                className="btn btn--small"
                disabled={busy}
                onClick={() => input.current?.click()}
              >
                {status.pack === "ready" ? "Заменить комплект" : "Установить из файла"}
              </button>
            )}
            {status.pack !== "missing" && (
              <button
                type="button"
                className="btn btn--small"
                disabled={busy}
                onClick={() => (confirm ? void update(() => client.removeOcrPack()) : ask(true))}
              >
                {confirm ? "Подтвердить удаление" : "Удалить комплект"}
              </button>
            )}
            {confirm && (
              <button type="button" className="btn btn--small" onClick={() => ask(false)}>
                Отмена
              </button>
            )}
          </div>
        </Card>
      )}
      {((!status && !error) || busy) && (
        <span role="status" className="st-hint">
          Проверяю комплект…
        </span>
      )}
      {error && <OutcomeLine outcome={{ kind: "error", text: error }} />}
    </div>
  );
}
