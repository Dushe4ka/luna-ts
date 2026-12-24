/** @jsxImportSource react */
import type { Item } from "@luna/react";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import {
  DOCUMENT_BATCH,
  type DocumentAction,
  documentPath,
  type ProjectDocument,
} from "../../../shared/documents.ts";
import { MaterialDetails } from "./AttachmentCards.tsx";
import { Icon } from "./Icon.tsx";
import { type SourceLinks, SourceSummary } from "./SourceLink.tsx";
import "./documents.css";

export interface DocumentActions {
  openSource?: SourceLinks["onSource"];
  draft?: (text: string) => void;
  describe(paths: string[]): Promise<(ProjectDocument | null)[]>;
  open(path: string, action: DocumentAction): void;
}

export interface PreparedReply {
  body: ReactNode;
  paths: string[];
  onlyDocuments: boolean;
}

interface Mention {
  path: string;
  index: number;
}

interface ReadyDocument extends ProjectDocument {
  input: string;
}

interface ReplyContext {
  files: Map<string, ProjectDocument>;
  first: Map<string, number>;
  open: DocumentActions["open"];
}

const Reply = createContext<ReplyContext | null>(null);

export function localDocument(target: string): string | null {
  try {
    let value = decodeURIComponent(target.split(/[?#]/, 1)[0] ?? "").replaceAll("\\", "/");
    if (/^file:\/\/\//i.test(value)) value = value.slice(7).replace(/^\/(?=[a-z]:\/)/i, "");
    return documentPath(value, true);
  } catch {
    return null;
  }
}

function nameOf(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function DocumentMention({ path, index, children }: Mention & { children: ReactNode }) {
  const reply = useContext(Reply);
  const doc = reply?.files.get(path);
  const name = nameOf(path);
  const label = typeof children === "string" && /[\\/]/.test(children) ? name : children;
  if (!reply || !doc) return <span className="md-link-text">{label}</span>;
  if (reply.first.get(doc.path) === index) return <span className="doc-first">{label}</span>;
  return (
    <button
      type="button"
      className="doc-link"
      title={name}
      onClick={() => reply.open(path, "open")}
    >
      <Icon name="journal" size={14} />
      {label}
    </button>
  );
}

function DocumentList({ docs, open }: { docs: ReadyDocument[]; open: DocumentActions["open"] }) {
  const [expanded, setExpanded] = useState(false);
  const limit = 3;
  return (
    <section className="doc-list" aria-label="Документы">
      {docs.length > 1 && <h3 className="doc-heading">Документы · {docs.length}</h3>}
      {docs.slice(0, expanded ? docs.length : limit).map((doc) => {
        const name = nameOf(doc.path);
        const format = name.slice(name.lastIndexOf(".") + 1).toUpperCase();
        return (
          <div key={doc.path} className="doc-card">
            <button
              type="button"
              className="doc-open"
              aria-label={`Открыть ${name}`}
              onClick={() => open(doc.input, "open")}
            >
              <span aria-hidden="true" className="doc-format" data-format={format}>
                {format}
              </span>
              <MaterialDetails compact name={name} size={doc.size} />
            </button>
            <button
              type="button"
              className="doc-reveal"
              title="Показать в папке"
              aria-label={`Показать в папке ${name}`}
              onClick={() => open(doc.input, "reveal")}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M3 19V5h7l2 2h8v4M3 19l3-8h16l-3 8H3Z" />
              </svg>
            </button>
          </div>
        );
      })}
      {docs.length > limit && (
        <button
          type="button"
          className="doc-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Свернуть" : `Показать ещё (${docs.length - limit})`}
        </button>
      )}
    </section>
  );
}

// В потоке write_file даёт «wrote путь», в истории — «wrote путь (N lines)».
// Превью publish_file бывает обрезано. По одному имени без папки путь не угадываем.
function toolDocument(item: Extract<Item, { kind: "tool" }>) {
  if (item.status !== "ok") return null;
  if (item.documentPath !== undefined) return documentPath(item.documentPath, true);
  if (item.name === "write_file" && item.detail.startsWith("wrote ")) {
    return documentPath(item.detail.slice(6).replace(/ \(\d+ lines\)$/, ""), true);
  }
  if (item.name === "publish_file") return documentPath(item.preview, true);
  return null;
}

interface Entry {
  reply?: PreparedReply;
  item?: Extract<Item, { kind: "assistant" }>;
  outputs: string[];
}

/** Собираем документы по порядку ленты, независимо от порядка ответов IPC. */
export function useDocuments(
  items: readonly Item[],
  actions: DocumentActions | undefined,
  prepare: (text: string, links: SourceLinks) => PreparedReply,
  working: boolean,
) {
  const prepared = useMemo(() => {
    const cache = new WeakMap<Item, PreparedReply>();
    return (item: Extract<Item, { kind: "assistant" }>) => {
      const previous = cache.get(item);
      if (previous) return previous;
      const reply = prepare(item.text, {
        citations: item.citations,
        onSource: actions?.openSource,
      });
      cache.set(item, reply);
      return reply;
    };
  }, [prepare, actions?.openSource]);
  const entries = useMemo(() => {
    const rows = new Map<string, Entry>();
    if (!actions) return rows;
    let outputs: string[] = [];
    let lastTool = "";
    const flush = () => {
      if (outputs.length) rows.set(lastTool, { outputs });
      outputs = [];
    };
    for (const item of items) {
      if (item.kind === "user") flush();
      if (item.kind === "tool") {
        const path = toolDocument(item);
        if (path) outputs.push(path);
        lastTool = item.id;
      }
      if (item.kind !== "assistant" || !item.done || !item.text.trim()) continue;
      const sources =
        item.citations?.length ||
        item.coverage ||
        item.viewedSources?.length ||
        item.viewed?.length;
      if (!sources && !outputs.length && !item.text.includes("[")) continue;
      const reply = prepared(item);
      if (sources || reply.paths.length || outputs.length)
        rows.set(item.id, { item, reply, outputs });
      outputs = [];
    }
    if (!working) flush();
    return rows;
  }, [items, actions, working, prepared]);

  const key = JSON.stringify(
    [...entries].map(([id, row]) => [id, [...(row.reply?.paths ?? []), ...row.outputs]]),
  );
  const [files, setFiles] = useState(new Map<string, ProjectDocument>());
  useEffect(() => {
    if (!actions) return;
    let stale = false;
    const rows: [string, string[]][] = JSON.parse(key);
    const paths = [...new Set(rows.flatMap(([, paths]) => paths))];
    async function load(bridge: DocumentActions) {
      const ready = new Map<string, ProjectDocument>();
      for (let i = 0; i < paths.length; i += DOCUMENT_BATCH) {
        const batch = paths.slice(i, i + DOCUMENT_BATCH);
        const results = await bridge.describe(batch).catch(() => []);
        if (stale) return;
        batch.forEach((path, j) => {
          const doc = results[j];
          if (doc) ready.set(path, doc);
        });
      }
      if (!stale) setFiles(ready);
    }
    void load(actions);
    return () => {
      stale = true;
    };
  }, [key, actions]);

  const seen = new Set<string>();
  const content = new Map<string, ReactNode>();
  if (!actions) return content;
  for (const [id, { item, reply, outputs }] of entries) {
    const first = new Map<string, number>();
    const docs: ReadyDocument[] = [];
    const paths = [...(reply?.paths ?? []), ...outputs];
    paths.forEach((input, index) => {
      const doc = files.get(input);
      if (!doc || seen.has(doc.path)) return;
      first.set(doc.path, index);
      seen.add(doc.path);
      docs.push({ ...doc, input });
    });
    if (!reply && !docs.length) continue;
    const cardsOnly =
      reply?.onlyDocuments &&
      reply.paths.every((path, index) => {
        const doc = files.get(path);
        return doc && first.get(doc.path) === index;
      });
    const body = (
      <>
        {reply && !cardsOnly && (
          <Reply.Provider value={{ files, first, open: actions.open }}>
            <div className="md doc-body">{reply.body}</div>
          </Reply.Provider>
        )}
        {docs.length > 0 && <DocumentList docs={docs} open={actions.open} />}
        {item && <SourceSummary item={item} draft={actions.draft} open={actions.openSource} />}
      </>
    );
    // Ответы с автором и без него оформляет Bubble. Отдельный вывод инструмента стоит сам по себе.
    content.set(id, reply ? body : <div className="msg msg--luna">{body}</div>);
  }
  return content;
}
