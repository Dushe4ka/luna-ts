/** @jsxImportSource react */
import { AutomationPermission, type AutomationVersion } from "@luna/protocol";
import { type ReactElement, useState } from "react";
import { Capacity } from "./Capacity.tsx";
import { cardKey } from "./Catalog.tsx";
import type { EditorTools } from "./Editor.tsx";
import { PersonalBlocks } from "./PersonalBlocks.tsx";

export interface ReviewProps {
  review: { title: string; changes: string[]; conflict?: boolean | undefined };
  onDecision: (decision: "accept" | "reject") => void;
}
export function DraftReviewPanel({ review, onDecision }: ReviewProps): ReactElement {
  return (
    <section aria-label="Согласование изменений">
      <strong>{review.title}</strong>
      <ul>
        {review.changes.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {review.conflict && (
        <p role="alert">Черновик изменился. Отклоните предложение и сравните версии заново.</p>
      )}
      <div className="ae-row">
        <button
          type="button"
          className="btn btn--primary"
          disabled={review.conflict || !review.changes.length}
          onClick={() => onDecision("accept")}
        >
          Применить к черновику
        </button>
        <button type="button" onClick={() => onDecision("reject")}>
          Отклонить
        </button>
      </div>
    </section>
  );
}

const labels = {
  read: "Чтение",
  write: "Запись",
  model: "Модель",
  profile: "Профиль",
  tool: "Инструмент",
  connection: "Подключение",
  network: "Сеть",
  notify: "Уведомление",
};
function describe(p: AutomationPermission) {
  return `${labels[p.kind]}${p.kind === "notify" && p.target === "telegram" ? " в Telegram" : ""} · ${p.kind === "notify" ? p.recipient.ref : p.resource}`;
}
export function differences(before: AutomationVersion, after: AutomationVersion) {
  const changes: string[] = [];
  for (const n of before.graph.nodes)
    if (!after.graph.nodes.some((m) => m.nodeId === n.nodeId))
      changes.push(`− ${n.label ?? n.type} · ${n.nodeId}`);
  for (const n of after.graph.nodes) {
    const old = before.graph.nodes.find((m) => m.nodeId === n.nodeId);
    if (!old) changes.push(`+ ${n.label ?? n.type} · ${n.nodeId}`);
    else if (JSON.stringify(old) !== JSON.stringify(n)) {
      const fields = [...new Set([...Object.keys(old.config), ...Object.keys(n.config)])].filter(
        (k) => JSON.stringify(old.config[k]) !== JSON.stringify(n.config[k]),
      );
      changes.push(
        "Изменён шаг " +
          n.nodeId +
          " · " +
          (old.label ?? old.type) +
          " → " +
          (n.label ?? n.type) +
          (fields.length ? ` · ${fields.join(", ")}` : "") +
          (JSON.stringify(old.inputs) !== JSON.stringify(n.inputs) ? " · входы" : ""),
      );
    }
  }
  for (const [a, b, sign] of [
    [before, after, "−"],
    [after, before, "+"],
  ] as const) {
    for (const p of a.permissions)
      if (!b.permissions.some((q) => describe(q) === describe(p)))
        changes.push(`${sign} ${describe(p)}`);
    for (const e of a.graph.edges)
      if (!b.graph.edges.some((q) => JSON.stringify(q) === JSON.stringify(e)))
        changes.push(`${sign} ${e.from.nodeId}.${e.from.port} → ${e.to.nodeId}.${e.to.port}`);
  }
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings))
    changes.push("Изменены настройки сценария");
  if (JSON.stringify(before.dependencies) !== JSON.stringify(after.dependencies))
    changes.push("Изменены версии блоков");
  return [...new Set(changes)];
}

function Blocks({ draft, cards = [] }: Pick<EditorTools, "draft" | "cards">) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const matches = cards.filter((c) =>
    [c.title, c.category, c.type].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  function mark(add: boolean) {
    const key = `luna.blocks.${draft.sessionId}.stars`;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (!Array.isArray(value)) throw Error();
      const stars = new Set(value.filter((k) => typeof k === "string"));
      for (const id of selected)
        if (add) stars.add(id);
        else stars.delete(id);
      localStorage.setItem(key, JSON.stringify([...stars]));
      setMessage(add ? "Добавлено в избранное" : "Убрано из избранного");
      setSelected([]);
    } catch {
      setMessage("Не удалось сохранить избранное на устройстве.");
    }
  }
  return (
    <details>
      <summary>Блоки из каталога · {cards.length}</summary>
      <label>
        Найти блок
        <input
          type="search"
          value={query}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
            setSelected([]);
            setMessage("");
          }}
        />
      </label>
      <div className="ae-row">
        <button
          type="button"
          disabled={!matches.length}
          onClick={() =>
            setSelected(selected.length === matches.length ? [] : matches.map(cardKey))
          }
        >
          {selected.length && selected.length === matches.length
            ? "Снять выбор"
            : "Выбрать найденные"}
        </button>
        <button type="button" disabled={!selected.length} onClick={() => mark(true)}>
          В избранное · {selected.length}
        </button>
        <button type="button" disabled={!selected.length} onClick={() => mark(false)}>
          Убрать из избранного
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {!matches.length && <p>Нет подходящих блоков</p>}
      {matches.map((c) => {
        const key = cardKey(c);
        const uses = draft.content.graph.nodes.filter((n) => cardKey(n) === key);
        return (
          <label key={key} className="ae-row">
            <input
              type="checkbox"
              style={{ width: "auto" }}
              checked={selected.includes(key)}
              onChange={(e) => {
                setMessage("");
                setSelected(
                  e.currentTarget.checked ? [...selected, key] : selected.filter((k) => k !== key),
                );
              }}
            />
            <span>
              {c.title} · версия {c.version}
              <small>
                {c.category} · На верхнем уровне схемы — {uses.length}
                {c.unavailable && ` · ${c.unavailable}`}
              </small>
            </span>
          </label>
        );
      })}
    </details>
  );
}
export function Library(tools: EditorTools) {
  const { store, draft, apply, conflict, cards = [] } = tools;
  const { permissions, settings, dependencies } = draft.content;
  const [selected, setSelected] = useState<string[]>([]);
  const [kind, setKind] = useState("read");
  const [resource, setResource] = useState("");
  const [candidate, setCandidate] = useState<{
    before: AutomationVersion;
    next: AutomationPermission[];
  } | null>(null);
  const keys = permissions.map(describe);
  const chosen = keys.filter((k) => selected.includes(k));
  const value = resource.trim();
  const parsed = AutomationPermission.safeParse(
    kind === "notify"
      ? { kind, recipient: { kind: "recipient", ref: value } }
      : { kind, resource: value },
  );
  const addition = parsed.success && !keys.includes(describe(parsed.data)) ? parsed.data : null;
  function update(patch: AutomationVersion["settings"]) {
    apply({ kind: "options", options: { settings: { ...settings, ...patch } } });
  }
  return (
    <section aria-label="Библиотека и доступ">
      <Capacity store={store} />
      <PersonalBlocks key={JSON.stringify([draft.sessionId, draft.automationId])} {...tools} />
      <Blocks draft={draft} cards={cards} />
      <strong>Версии блоков</strong>
      {dependencies.length ? (
        dependencies.map((d) => (
          <p key={d.blockId}>
            {d.blockId} · версия {d.version} · {d.digest}
          </p>
        ))
      ) : (
        <p>В черновике нет закреплённых зависимостей.</p>
      )}
      <div className="ae-row">
        <label>
          История
          <select
            value={settings.history ?? "balanced"}
            onChange={(e) => update({ history: e.currentTarget.value as typeof settings.history })}
          >
            <option value="minimal">Минимальная</option>
            <option value="balanced">Сбалансированная</option>
            <option value="full">Расширенная</option>
          </select>
        </label>
        <label>
          Пропущенные сроки
          <select
            value={settings.miss ?? "once"}
            onChange={(e) => update({ miss: e.currentTarget.value as typeof settings.miss })}
          >
            <option value="once">Выполнить один раз</option>
            <option value="skip">Пропустить</option>
            <option value="queue">Поставить в очередь</option>
          </select>
        </label>
        <label>
          Параллельные запуски этого сценария
          <input
            type="number"
            min="1"
            placeholder="По умолчанию"
            value={settings.maxConcurrent ?? ""}
            onInput={(e) => {
              const n = e.currentTarget.valueAsNumber;
              if (Number.isSafeInteger(n) && n > 0) update({ maxConcurrent: n });
              else if (!e.currentTarget.value) update({ maxConcurrent: undefined });
            }}
          />
        </label>
      </div>
      <strong>Запрошенные разрешения</strong>
      <small>
        Изменения касаются черновика. Сервер определяет фактический доступ по шагам при публикации.
        Для остановки новых запусков приостановите расписание.
      </small>
      {keys.length > 0 && (
        <>
          <label className="ae-row">
            <input
              style={{ width: "auto" }}
              type="checkbox"
              checked={chosen.length === keys.length}
              onChange={(e) => setSelected(e.currentTarget.checked ? keys : [])}
            />
            Выбрать все разрешения
          </label>
          {[...new Set(keys)].map((k) => (
            <label key={k} className="ae-row">
              <input
                type="checkbox"
                style={{ width: "auto" }}
                checked={selected.includes(k)}
                onChange={(e) =>
                  setSelected(
                    e.currentTarget.checked ? [...selected, k] : selected.filter((s) => s !== k),
                  )
                }
              />
              {k}
            </label>
          ))}
          <button
            type="button"
            disabled={!chosen.length || !!candidate}
            onClick={() =>
              setCandidate({
                before: draft.content,
                next: permissions.filter((p) => !chosen.includes(describe(p))),
              })
            }
          >
            Убрать из черновика
          </button>
        </>
      )}
      <div className="ae-row">
        <label>
          Право
          <select value={kind} onChange={(e) => setKind(e.currentTarget.value)}>
            {Object.entries(labels).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          {kind === "notify" ? "Ссылка на получателя" : "Ресурс"}
          <input value={resource} onInput={(e) => setResource(e.currentTarget.value)} />
        </label>
        <button
          type="button"
          disabled={!addition || !!candidate}
          onClick={() =>
            addition && setCandidate({ before: draft.content, next: [...permissions, addition] })
          }
        >
          Добавить разрешение
        </button>
      </div>
      {candidate && (
        <DraftReviewPanel
          review={{
            title: "Изменить разрешения?",
            changes: differences(candidate.before, {
              ...candidate.before,
              permissions: candidate.next,
            }),
            conflict: conflict || candidate.before !== draft.content,
          }}
          onDecision={(d) => {
            if (d === "accept" && candidate.before === draft.content && !conflict) {
              apply({ kind: "options", options: { permissions: candidate.next } });
              setSelected([]);
              setResource("");
            }
            setCandidate(null);
          }}
        />
      )}
    </section>
  );
}
