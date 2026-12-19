/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { CanvasDoc, CanvasFormat } from "@luna/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/Icon.tsx";
import { LivePreview } from "../preview/LivePreview.tsx";
import { blocks } from "./bodyRanges.ts";
import { CanvasBody, type Props } from "./CanvasBody.tsx";
import { CanvasHistory } from "./CanvasHistory.tsx";
import type { CanvasSession } from "./session.ts";
import "./panel.css";

const formats = { markdown: "Markdown", html: "HTML", code: "Код", text: "Текст" };
export function NewCanvas({ session }: { session: CanvasSession }) {
  const [title, setTitle] = useState("Без названия");
  const [format, setFormat] = useState<CanvasFormat>("markdown");
  const { working, error } = session.get();
  const create = () => {
    if (!working) void session.createDoc(title, format);
  };
  return (
    <ConfirmDialog
      title="Новый холст"
      focusInput
      confirmLabel="Создать"
      confirmDisabled={working || !title.trim()}
      onConfirm={create}
      onCancel={() => {
        if (!working) session.cancelCreate();
      }}
    >
      <div className="canvas-form">
        <label>
          Название
          <input
            maxLength={200}
            value={title}
            onInput={(e) => setTitle(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                create();
              }
            }}
          />
        </label>
        <label>
          Формат
          <select value={format} onChange={(e) => setFormat(e.target.value as CanvasFormat)}>
            {Object.entries(formats).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
        </label>
        {error && <span role="alert">{error}</span>}
      </div>
    </ConfirmDialog>
  );
}

interface PanelProps {
  client: LunaClient | null;
  session: CanvasSession;
  bridge: LunaBridge;
  busy: boolean;
  doc: CanvasDoc;
}
export function CanvasPanel({ client, session, bridge, busy, doc }: PanelProps) {
  const state = session.get();
  const { focus, dirty, working, saving, error } = state;
  const value = session.value;
  const [mode, setMode] = useState<Props["view"]>(doc.format === "html" ? "preview" : "document");
  const [history, setHistory] = useState(false);
  const [dialog, setDialog] = useState<"ask" | "export" | "discard">();
  const [instruction, setInstruction] = useState("");
  const [pdf, setPdf] = useState(false);
  const [printing, setPrinting] = useState<ReactNode>();
  const [copied, setCopied] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const review = !!doc.changes.length && !dirty;
  const view = review ? "document" : mode;
  const interactive = doc.format === "html" && !!bridge.preview && state.live === "running";
  const headings =
    focus && doc.format === "markdown" && view !== "source"
      ? blocks(value).filter((h) => h.heading)
      : [];
  const title =
    value.match(/^ {0,3}#[ \t]+(.+)$/m)?.[1]?.trim() === doc.title &&
    doc.format === "markdown" ? null : (
      <h1>{doc.title}</h1>
    );
  const saveFile = async () => {
    const snapshot = pdf ? crypto.randomUUID() : undefined;
    setNotice("");
    flushSync(() => {
      setDialog(undefined);
      if (snapshot)
        setPrinting(
          <article className="canvas-print" data-snapshot={snapshot}>
            {title}
            <CanvasBody {...body} view="preview" />
          </article>,
        );
    });
    try {
      const ok = await bridge.exportCanvas?.({
        title: doc.title,
        content: value,
        ...(snapshot ? { format: "pdf" as const, snapshot } : { format: doc.format }),
      });
      if (ok) setNotice("Файл сохранён");
      else setNotice("Файл не сохранён");
    } catch {
      setNotice("Не удалось сохранить файл");
    } finally {
      setPrinting(undefined);
    }
  };
  const body = {
    doc,
    value,
    onChange: session.edit,
    onAsk: session.ask,
    onReview: session.review,
    busy,
    onLink: (url: string) => {
      void bridge.openExternal(url).catch(() => setNotice("Не удалось открыть ссылку"));
    },
  };
  return (
    <>
      <div className="canvas-tools">
        {(["undo", "redo"] as const).map((step) => {
          const undo = step === "undo";
          const label = undo ? "Отменить правку" : "Повторить правку";
          return (
            <button
              key={step}
              type="button"
              title={label}
              aria-label={label}
              disabled={
                busy || review || session.conflict || !(undo ? session.undoable : session.redoable)
              }
              onClick={() => void session.move(step)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                aria-hidden="true"
                style={{ transform: undo ? "" : "scaleX(-1)" }}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M9 5 4 10l5 5M4 10h10a5 5 0 1 1 0 10h-3" />
              </svg>
            </button>
          );
        })}
        <span className="canvas-save">
          {saving ? "Сохраняю…" : dirty ? "Черновик" : review ? "Правки Luna" : "Сохранено"}
        </span>
        {!review && (
          <button
            type="button"
            className="canvas-ask"
            title="Правки ко всему тексту"
            disabled={busy || !value.trim()}
            onClick={() => setDialog("ask")}
          >
            <Icon name="personal" size={16} />С Luna
          </button>
        )}
        {!review && (
          <select
            aria-label="Режим холста"
            value={mode}
            onChange={(e) => setMode(e.target.value as Props["view"])}
          >
            {doc.format === "markdown" && <option value="document">Документ</option>}
            <option value={doc.format === "markdown" ? "source" : "document"}>Исходник</option>
            <option value="preview">Просмотр</option>
          </select>
        )}
        <button
          type="button"
          title="История версий"
          aria-label="История версий"
          onClick={() => setHistory(true)}
          disabled={working}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 4v5h5M3 9a9 9 0 1 1 1 9M12 7v5l3 2" />
          </svg>
        </button>
        {doc.format === "html" && bridge.preview && view === "preview" && !interactive && (
          <button
            type="button"
            className="canvas-ask"
            title="Запустить скрипты в изолированном окне без сети"
            onClick={session.startLive}
          >
            Запустить
          </button>
        )}
        <button
          type="button"
          aria-label="Экспорт"
          title="Экспорт"
          disabled={!bridge.exportCanvas || !!printing}
          onClick={() => setDialog("export")}
        >
          <Icon name="download" size={16} />
          <span>Экспорт</span>
        </button>
      </div>
      {(error || notice || session.conflict) && (
        <div className="canvas-error" role="status">
          {session.conflict
            ? "Документ изменился. Скопируйте черновик перед загрузкой новой версии."
            : error || notice}
          {dirty && (
            <button
              type="button"
              onClick={() =>
                void navigator.clipboard.writeText(value).then(
                  () => setCopied("Скопировано"),
                  () => setCopied("Не удалось скопировать"),
                )
              }
            >
              {copied || "Копировать"}
            </button>
          )}
          {session.conflict ? (
            <button type="button" onClick={() => setDialog("discard")}>
              Загрузить новую версию
            </button>
          ) : dirty ? (
            <button type="button" onClick={() => void session.flush()}>
              Повторить
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                session.dismiss();
                setNotice("");
              }}
            >
              Скрыть
            </button>
          )}
        </div>
      )}
      {interactive && !review && view === "preview" ? (
        <LivePreview
          bridge={bridge}
          session={session}
          busy={busy}
          html={value}
          stop={session.stopLive}
        />
      ) : (
        <div className="canvas-page">
          {!!headings.length && (
            <nav aria-label="Содержание">
              <strong>Содержание</strong>
              {headings.map((h) => (
                <button
                  key={h.start}
                  type="button"
                  onClick={() => {
                    const change = doc.changes.findIndex(
                      (c) => c.start < h.end && c.end >= h.start,
                    );
                    const node =
                      change < 0
                        ? document.getElementById(`canvas-line-${h.start}`)
                        : document.querySelectorAll(".canvas-page .cvb-change")[change];
                    node?.scrollIntoView({ block: "start" });
                  }}
                >
                  {value
                    .slice(h.start, h.end)
                    .split("\n")[0]
                    ?.replace(/^\s*#+\s*/, "")}
                </button>
              ))}
            </nav>
          )}
          <article>
            {title}
            <CanvasBody {...body} session={session} view={view} />
          </article>
        </div>
      )}
      {dialog === "discard" && (
        <ConfirmDialog
          tone="danger"
          title="Загрузить новую версию?"
          message="Ваш несохранённый текст будет заменён версией с сервера."
          confirmLabel="Заменить"
          onCancel={() => setDialog(undefined)}
          onConfirm={() => {
            session.discard();
            setDialog(undefined);
          }}
        />
      )}
      {dialog === "ask" && (
        <ConfirmDialog
          title="Правки ко всему тексту"
          confirmLabel="Предложить правки"
          confirmDisabled={!instruction.trim() || busy}
          focusInput
          onCancel={() => setDialog(undefined)}
          onConfirm={() => {
            setDialog(undefined);
            void session.ask(instruction);
            setInstruction("");
          }}
        >
          <div className="canvas-form">
            <label>
              Что изменить?
              <input
                placeholder="Например, сократи текст вдвое"
                value={instruction}
                onInput={(e) => setInstruction(e.currentTarget.value)}
              />
            </label>
          </div>
        </ConfirmDialog>
      )}
      {dialog === "export" && (
        <ConfirmDialog
          title="Экспорт холста"
          message={review ? "В файл попадёт текст без предложенных правок." : doc.title}
          confirmLabel="Сохранить как…"
          onCancel={() => setDialog(undefined)}
          onConfirm={() => void saveFile()}
        >
          <div className="canvas-form">
            <label>
              Формат файла
              <select
                value={pdf ? "pdf" : "original"}
                onChange={(e) => setPdf(e.target.value === "pdf")}
              >
                <option value="original">
                  {formats[doc.format]} {doc.format === "code" && "(.txt)"}
                </option>
                <option value="pdf">PDF</option>
              </select>
            </label>
          </div>
        </ConfirmDialog>
      )}
      {printing && createPortal(printing, document.body)}
      {history && (
        <CanvasHistory
          key={doc.id}
          doc={doc}
          client={client}
          busy={busy}
          session={session}
          onClose={() => setHistory(false)}
        />
      )}
    </>
  );
}
