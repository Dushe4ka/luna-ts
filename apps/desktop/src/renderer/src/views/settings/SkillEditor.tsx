/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { SkillDocument, SkillOperation } from "@luna/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";

export type SelectedSkill = {
  name: string;
  title: string;
  scope: SkillOperation["scope"];
  session: string;
};
export function SkillEditor({
  client,
  skill,
  close,
}: {
  client: LunaClient;
  skill: SelectedSkill;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [doc, setDoc] = useState<SkillDocument>();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"reset" | "discard" | null>(null);
  const { session, scope, name, title } = skill;
  const dirty = doc !== undefined && doc.body !== text;
  const ready = dirty && !busy && text.trim().length > 0;
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    let live = true;
    client.skillDocument(session, { action: "read", scope, name }).then(
      (result) => {
        if (live) {
          setDoc(result);
          setText(result.body);
        }
      },
      () => {
        if (live)
          setError("Не удалось открыть инструкции. Проверьте доступ к файлу и размер скила.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, session, scope, name]);
  function dismiss() {
    if (busy) return;
    if (confirm) setConfirm(null);
    else if (dirty) setConfirm("discard");
    else close();
  }
  async function store(reset = false) {
    if (!doc || busy || (!reset && !ready)) return;
    setBusy(true);
    setError("");
    setSaved("");
    setConfirm(null);
    try {
      const request: SkillOperation = reset
        ? { action: "reset", scope: "builtin", name, revision: doc.revision }
        : { action: "save", scope, name, revision: doc.revision, body: text };
      const next = await client.skillDocument(session, request);
      setDoc(next);
      setText(next.body);
      setSaved(reset ? "Оригинал восстановлен" : "Сохранено");
    } catch (e) {
      setError(
        e instanceof ServerError && e.status === 409
          ? "Скил уже изменён. Скопируйте свои правки и откройте его заново."
          : "Не удалось сохранить. Проверьте размер текста и доступ к файлу.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      className="skill-editor"
      ref={dialog}
      aria-labelledby="skill-title"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          dismiss();
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (!confirm) void store();
        }
      }}
    >
      <header>
        <div>
          <h2 id="skill-title">{title}</h2>
          <div className="st-hint">
            {scope === "project"
              ? "Только этот проект · SKILL.md"
              : scope === "user"
                ? "Все проекты · SKILL.md"
                : doc?.customized
                  ? "Все проекты · Ваша версия"
                  : "Все проекты · Встроенный скил"}
          </div>
        </div>
        <button
          className="btn btn--ghost"
          type="button"
          aria-label="Закрыть редактор"
          title="Закрыть редактор"
          disabled={busy}
          onClick={dismiss}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      {doc ? (
        <>
          <label htmlFor="skill-body">Инструкции для Luna</label>
          <textarea
            id="skill-body"
            spellCheck={false}
            value={text}
            readOnly={busy || !!confirm}
            maxLength={100000}
            onChange={(e) => {
              setText(e.currentTarget.value);
              setSaved("");
              setError("");
            }}
          />
        </>
      ) : (
        !error && <p role="status">Открываю инструкции…</p>
      )}
      {error && (
        <p role="alert" className="st-outcome st-outcome--error">
          {error}
        </p>
      )}
      {doc &&
        (confirm ? (
          <footer>
            <span role="alert">
              {confirm === "discard"
                ? "Закрыть без сохранения правок?"
                : "Заменить ваши инструкции оригиналом?"}
            </span>
            <button className="btn" type="button" onClick={() => setConfirm(null)}>
              Отмена
            </button>
            <button
              className="btn btn--primary"
              type="button"
              onClick={() => (confirm === "discard" ? close() : void store(true))}
            >
              {confirm === "discard" ? "Не сохранять" : "Восстановить"}
            </button>
          </footer>
        ) : (
          <footer>
            <span role="status" className="st-hint">
              {busy
                ? "Сохраняю…"
                : saved ||
                  (dirty
                    ? "Есть несохранённые изменения"
                    : "Изменения применятся со следующего хода")}
            </span>
            {scope === "builtin" && doc.customized && (
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => setConfirm("reset")}
              >
                Вернуть оригинал
              </button>
            )}
            <button
              type="button"
              className="btn btn--primary"
              disabled={!ready}
              onClick={() => void store()}
            >
              Сохранить
            </button>
          </footer>
        ))}
    </dialog>
  );
}
