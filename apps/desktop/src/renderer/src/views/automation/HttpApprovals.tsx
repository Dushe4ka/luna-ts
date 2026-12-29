/** @jsxImportSource react */
import type { AutomationsClient } from "@luna/client";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { useEffect, useRef, useState } from "react";

type Pending = Awaited<ReturnType<AutomationsClient["httpApprovals"]>>[number];
type Props = { store: AutomationsStore; id: string };
export function HttpApprovals({ store, id }: Props) {
  const { sessionId, enabled, selectedId, details, snapshot } = useAutomations(store);
  if (
    !enabled ||
    id !== selectedId ||
    details?.definition.state !== "active" ||
    !(
      details.published?.graph.nodes.some((n) => n.type === "request") ||
      details.published?.dependencies.length
    )
  )
    return null;
  return (
    <PendingRequests
      key={JSON.stringify([sessionId, id, details.definition.currentVersion])}
      store={store}
      id={id}
      seq={snapshot?.seq ?? 0}
    />
  );
}
function PendingRequests({ store, id, seq }: Props & { seq: number }) {
  const [items, setItems] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  const nodes = store.getSnapshot().details?.published?.graph.nodes;
  const expiry = items.reduce((min, item) => Math.min(min, item.expiresAt), Infinity);
  useEffect(() => {
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(
      () => {
        setItems((list) => list.filter((i) => i.expiresAt > Date.now()));
        setRefresh((r) => r + 1);
      },
      Math.min(2_147_483_647, Math.max(0, expiry - Date.now() + 1)),
    );
    return () => clearTimeout(timer);
  }, [expiry]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: обновлять при событии сервера или по кнопке повтора без опроса по таймеру
  useEffect(() => {
    const ctl = new AbortController();
    void store
      .inspect(id, (api, signal) => api.httpApprovals(id, signal), ctl.signal)
      .then((rows) => {
        if (!ctl.signal.aborted) {
          setItems(rows.filter((item) => item.expiresAt > Date.now()));
          setIssue("");
        }
      })
      .catch(() => {
        if (!ctl.signal.aborted) {
          setItems([]);
          setIssue("Не удалось проверить ожидающие запросы.");
        }
      });
    return () => ctl.abort();
  }, [store, id, seq, refresh]);
  async function decide(item: Pending, decision: "approve" | "reject") {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await store.command((api, signal) =>
        api.resolveApproval(
          item.runId,
          { reviewId: item.reviewId, revision: item.revision, stepId: item.stepId, decision },
          signal,
        ),
      );
      setItems((list) => list.filter((i) => i.reviewId !== item.reviewId));
    } catch {
      setIssue("Решение не принято. Обновите список.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (!items.length && !issue) return null;
  return (
    <div className="ae-approval-inbox" aria-busy={busy}>
      {issue && (
        <div role="alert">
          {issue}{" "}
          <button type="button" onClick={() => setRefresh((x) => x + 1)}>
            Обновить
          </button>
        </div>
      )}
      {items.map((item) => {
        const label = nodes?.find((n) => n.nodeId === item.nodeId)?.label || item.nodeId;
        const context = `${label} · запуск ${item.runId.slice(-8)} · шаг ${item.stepId.slice(-8)}`;
        return (
          <section key={item.reviewId} className="ae-row" aria-label={context}>
            <span title={`${item.runId} / ${item.stepId}`}>
              {context}
              <br />
              Разрешить {item.method} · {item.host ?? "Внутреннее подключение"}?
            </span>
            <button type="button" disabled={busy} onClick={() => decide(item, "reject")}>
              Отклонить
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={() => decide(item, "approve")}
            >
              Разрешить один раз
            </button>
          </section>
        );
      })}
    </div>
  );
}
