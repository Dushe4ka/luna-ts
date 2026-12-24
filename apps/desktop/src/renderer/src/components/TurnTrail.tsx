/** @jsxImportSource react */
import type { SessionStatusRow as Row } from "@luna/client";
import type { Item } from "@luna/react";
import { createContext, useContext } from "react";
import { displayTitle } from "../state/pending-titles.ts";
import type { OpenTask } from "../state/projects.ts";
import { Icon } from "./Icon.tsx";
import "../styles/turn-trail.css";

export interface ThreadNav {
  current: Row | undefined;
  rows: readonly Row[];
  branches: ReadonlyMap<string, Row[]>;
  open: (task: OpenTask) => void;
  jump: OpenTask["jump"];
}

export const ThreadContext = createContext<ThreadNav | null>(null);
export function origin(nav: ThreadNav) {
  const parent = nav.current?.thread?.parentId;
  return parent
    ? nav.rows.find((r) => r.id === parent && r.thread?.deletedAt === undefined)
    : undefined;
}
export function jumpTo(nav: ThreadNav, row: Row, jump?: OpenTask["jump"]) {
  nav.open({
    id: row.id,
    workdir: row.workdir,
    ...(row.projectRoot && { projectRoot: row.projectRoot }),
    ...(jump && { jump }),
  });
}
export function ParentLink({ nav, header = false }: { nav: ThreadNav; header?: boolean }) {
  const row = origin(nav);
  const turnId = nav.current?.thread?.forkTurnId;
  if (!row || !turnId) return header ? null : <span>Исходный чат недоступен</span>;
  return (
    <button
      className={header ? "info-toggle trail-parent" : "trail-link"}
      type="button"
      title={`К исходному ответу · ${displayTitle(row)}`}
      onClick={() => jumpTo(nav, row, { turnId })}
    >
      <Icon name="back" size={16} />
      <span>{header ? displayTitle(row) : "К исходному ответу"}</span>
    </button>
  );
}
export function TurnTrail({ user }: { user: Extract<Item, { kind: "user" }> }) {
  const nav = useContext(ThreadContext);
  const turnId = user.turnId;
  if (!turnId || !nav?.current) return null;
  const cut = nav.current.thread?.forkTurnId === turnId;
  const linked = nav.branches.get(turnId) ?? [];
  if (!cut && !linked.length) return null;
  const links = linked.map((row) => (
    <button type="button" key={row.id} className="trail-link" onClick={() => jumpTo(nav, row)}>
      <span>Ветка · {displayTitle(row)}</span>
      <span aria-hidden="true">›</span>
    </button>
  ));
  return (
    <div className="turn-trail">
      {linked.length > 1 ? (
        <details>
          <summary className="disclosure">Ветки от этого ответа · {linked.length}</summary>
          {links}
        </details>
      ) : (
        links
      )}
      {cut && (
        <div className="turn-cut">
          Начало ветки <ParentLink nav={nav} />
        </div>
      )}
    </div>
  );
}
