/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { Material } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/Icon.tsx";
import { FilePanel } from "../preview/FilePanel.tsx";
import { format, previewAccept } from "../preview/sources.ts";
import { CanvasPanel } from "./CanvasPanel.tsx";
import type { CanvasSession } from "./session.ts";
import "./workspace.css";

type Props = {
  session: CanvasSession;
  client: LunaClient | null;
  bridge: LunaBridge;
  busy: boolean;
};
function Picker({ client, session, bridge, busy, close }: { close: () => void } & Props) {
  const [files, setFiles] = useState<Material[]>([]);
  const [error, fail] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let current = true;
    void client?.listMaterials(session.sessionId).then(
      (list) => {
        if (current)
          setFiles(
            [...list.results, ...list.inputs].filter(
              (f) => f.status === "ready" && format(f.displayName),
            ),
          );
      },
      () => {
        if (current) fail(true);
      },
    );
    return () => {
      current = false;
    };
  }, [session, client]);
  return (
    <ConfirmDialog
      title="Открыть рядом"
      confirmLabel="Создать пустой холст"
      confirmDisabled={busy}
      onConfirm={() => {
        close();
        session.create();
      }}
      onCancel={close}
    >
      <div className="workspace-picker">
        <input
          hidden
          ref={input}
          type="file"
          accept={previewAccept}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              close();
              session.preview({ kind: "local", file });
            }
          }}
        />
        <button type="button" onClick={() => input.current?.click()}>
          <Icon name="paperclip" />
          Файл с компьютера
        </button>
        {bridge.preview && (
          <button
            type="button"
            onClick={() => {
              close();
              session.preview({ kind: "site", url: "" });
            }}
          >
            <TabIcon kind="site" />
            Локальный сайт
          </button>
        )}
        {session.get().docs.map((d) => (
          <button
            type="button"
            key={d.id}
            onClick={() => {
              close();
              session.open(d.id);
            }}
          >
            <Icon name="journal" />
            {d.title}
          </button>
        ))}
        {files.map((f) => (
          <button
            type="button"
            key={f.id}
            onClick={() => {
              close();
              session.preview({ kind: "material", material: f });
            }}
          >
            <TabIcon kind={format(f.displayName)} />
            {f.displayName}
          </button>
        ))}
        {error && <span>Не удалось загрузить материалы чата.</span>}
      </div>
    </ConfirmDialog>
  );
}

function TabIcon({ kind }: { kind: string | null }) {
  const path =
    kind === "site"
      ? "M2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0"
      : kind === "table"
        ? "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11"
        : kind === "html"
          ? "M3 3v18h18M6 15l5-6 4 3 6-8"
          : "M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h4";
  return (
    <svg
      aria-hidden="true"
      data-kind={kind}
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={path} />
    </svg>
  );
}

export function WorkspacePanel(props: Props) {
  const { session, bridge, busy } = props;
  const { focus, preview, tabs, docs, working } = session.get();
  const doc = session.doc;
  const [picker, setPicker] = useState(false);
  const current = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = bar.current;
    if (!nav || !tabs.length || typeof ResizeObserver !== "function") return;
    const update = () => {
      nav.dataset.before = String(nav.scrollLeft > 1);
      nav.dataset.after = String(nav.scrollWidth - nav.scrollLeft > nav.clientWidth + 1);
    };
    const resize = new ResizeObserver(update);
    resize.observe(nav);
    nav.addEventListener("scroll", update);
    update();
    return () => {
      resize.disconnect();
      nav.removeEventListener("scroll", update);
    };
  }, [tabs]);
  const active = session.tabKey;
  useEffect(() => {
    if (active)
      current.current?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);
  useEffect(() => {
    function exit(e: KeyboardEvent) {
      if (
        focus &&
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector('[aria-modal="true"],.settings-layer,dialog[open]')
      ) {
        e.preventDefault();
        session.setFocus(false);
      }
    }
    document.addEventListener("keydown", exit);
    return () => document.removeEventListener("keydown", exit);
  }, [focus, session]);
  return (
    <section className="canvas-panel" aria-label="Холст" data-focus={focus}>
      <header className="canvas-tabs">
        <nav
          ref={bar}
          aria-label="Документы на холсте"
          onWheel={(e) => {
            if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map((tab, i) => {
            const d = "docId" in tab ? docs.find((t) => t.id === tab.docId) : null;
            const title = "title" in tab ? tab.title || "Локальный сайт" : d?.title;
            const kind =
              "source" in tab
                ? tab.source.kind === "site"
                  ? "site"
                  : /\.xlsx$/i.test(tab.title)
                    ? "table"
                    : format(tab.title)
                : (d?.format ?? "text");
            return (
              <div key={tab.key} className="workspace-tab" data-active={active === tab.key}>
                <button
                  type="button"
                  ref={active === tab.key ? current : null}
                  aria-pressed={active === tab.key}
                  title={title}
                  onClick={() => session.switchTab(tab)}
                  onAuxClick={(e) => {
                    if (e.button === 1) session.closeTab(tab.key);
                  }}
                  onKeyDown={(e) => {
                    const index =
                      e.key === "ArrowRight"
                        ? i + 1
                        : e.key === "ArrowLeft"
                          ? i - 1
                          : e.key === "Home"
                            ? 0
                            : e.key === "End"
                              ? tabs.length - 1
                              : null;
                    if (index === null) return;
                    e.preventDefault();
                    const n = (index + tabs.length) % tabs.length;
                    const next = tabs[n];
                    if (next) {
                      session.switchTab(next);
                      e.currentTarget
                        .closest("nav")
                        ?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")
                        [n]?.focus();
                    }
                  }}
                >
                  <TabIcon kind={kind} />
                  <span>{title}</span>
                  {!!d?.changes.length && <b title="Есть правки">•</b>}
                </button>
                <button
                  type="button"
                  title="Закрыть вкладку"
                  aria-label={`Закрыть вкладку «${title}»`}
                  disabled={working}
                  onClick={() => session.closeTab(tab.key)}
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
            );
          })}
        </nav>
        <button
          type="button"
          title="Открыть файл, сайт или холст"
          aria-label="Новая вкладка"
          onClick={() => setPicker(true)}
        >
          <Icon name="plus" size={17} />
        </button>
        <button
          type="button"
          title={focus ? "Вернуться к чату (Esc)" : "Развернуть холст"}
          onClick={() => session.setFocus(!focus)}
        >
          <Icon name={focus ? "collapse" : "expand"} size={17} />
          {focus ? "К чату" : "Фокус"}
        </button>
        <button
          type="button"
          title="Закрыть холст"
          aria-label="Закрыть холст"
          onClick={session.close}
          disabled={working}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      {picker && <Picker {...props} close={() => setPicker(false)} />}
      {doc ? (
        <CanvasPanel
          client={props.client}
          key={doc.id}
          session={session}
          bridge={bridge}
          doc={doc}
          busy={busy}
        />
      ) : preview ? (
        <FilePanel
          {...props}
          tab={preview}
          key={JSON.stringify([preview.key, preview.target?.revision, preview.target?.raw])}
        />
      ) : null}
    </section>
  );
}
