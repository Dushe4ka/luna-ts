/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import {
  type ImportReview,
  type PluginCard,
  type PluginPart,
  type PluginSource,
  partId,
} from "@luna/protocol";
import { useState } from "react";
import { PluginProbe, publicAddress } from "./PluginProbe.tsx";

export const scopes = { user: "Личный", project: "Проектный", builtin: "Встроенный" };
export const kinds = { skill: "Навык", mcp: "MCP", unsupported: "Не поддерживается" };

function commandLine(server: NonNullable<PluginPart["server"]>) {
  let hide = false;
  return [server.command ?? "", ...(server.args ?? [])]
    .map((arg) => {
      const sensitive =
        hide ||
        /bearer\s|(?:token|key|password|secret|authorization|cookie)\s*[:=]|:\/\/[^/]*@|^sk-|https?:.*[?#]/i.test(
          arg,
        );
      hide = /^--?.*(?:token|key|password|secret|authorization|cookie|header)$|^-H$/i.test(arg);
      return sensitive ? "•••" : JSON.stringify(arg);
    })
    .join(" ");
}

export function CurrentLaunches({ card }: { card: PluginCard }) {
  return card.parts.map((part) =>
    part.server?.type === "stdio" ? (
      <p key={partId(part)}>
        Сейчас <bdi>{part.name}</bdi> запускается командой{" "}
        <code dir="ltr">{commandLine(part.server)}</code>
      </p>
    ) : null,
  );
}

export function LaunchChanges({
  card,
  review,
  parts,
}: {
  card: PluginCard;
  review: ImportReview;
  parts: string[];
}) {
  const before = new Map(card.parts.map((part) => [partId(part), part.server]));
  return review.parts.map((part) => {
    const id = partId(part);
    const from = before.get(id);
    const to = part.server;
    if (!parts.includes(id) || from?.type !== "stdio" || to?.type !== "stdio") return null;
    const oldLine = commandLine(from);
    const newLine = commandLine(to);
    if (oldLine === newLine) return null;
    return (
      <p key={id}>
        Запуск <bdi>{part.name}</bdi> ·{" "}
        <code dir="ltr">
          {oldLine} → {newLine}
        </code>
      </p>
    );
  });
}

export function PluginMetadata({ item }: { item: ImportReview | PluginCard }) {
  return (
    <div className="ext-copy">
      <h3>
        <bdi>{item.name}</bdi> · {item.version}
      </h3>
      <span className="st-hint">
        {scopes[item.scope]} · {item.origin} · {item.format}
      </span>
      {item.description && <p>{item.description}</p>}
      {item.issues.length > 0 && <p className="st-warn">{item.issues.join(" · ")}</p>}
    </div>
  );
}

function Part({ part }: { part: PluginPart }) {
  const server = part.server;
  return (
    <span className="ext-copy">
      <strong>
        {kinds[part.kind]} · <bdi>{part.name}</bdi>
      </strong>
      {part.description && <span>{part.description}</span>}
      {part.issue && <span className="st-warn">{part.issue}</span>}
      {part.kind === "skill" && (
        <span className="st-hint">
          Инструкция для модели. Запуск скриптов требует отдельного разрешения.
        </span>
      )}
      {server?.type === "stdio" && (
        <>
          <code>{commandLine(server)}</code>
          <span className="st-hint">
            После включения Luna сможет запустить эту программу на компьютере.
          </span>
        </>
      )}
      {server?.type === "http" && (
        <span>
          Получатель данных ·{" "}
          {publicAddress(server.url ?? "")?.href ?? "Проверьте адрес в источнике"}
          {server.oauth && " · OAuth"}
        </span>
      )}
    </span>
  );
}

export function InstalledParts({
  onCredentialChange,
  card,
  client,
  sessionId,
}: {
  card: PluginCard;
  client: LunaClient;
  sessionId: string;
  onCredentialChange?: (message: string) => void;
}) {
  return (
    <div className="pl-list">
      {card.parts.map((part) => (
        <div className="pl-part" key={partId(part)}>
          <Part part={part} />
          {part.server?.type === "http" && part.server.url && (
            <PluginProbe
              client={client}
              sessionId={sessionId}
              scope={card.scope}
              onCredentialChange={onCredentialChange}
              tokenAuth={!!part.connectionId?.startsWith("token:")}
              server={{
                packageId: card.id,
                name: part.name,
                url: part.server.url,
                oauth: !!part.server.oauth,
              }}
            />
          )}
        </div>
      ))}
    </div>
  );
}

export function PluginReview({
  client,
  sessionId,
  onInspect,
  review,
  previous,
  initialSkills,
  onInstall,
}: {
  review: ImportReview;
  client: LunaClient;
  sessionId: string;
  onInspect: (source: PluginSource) => void;
  previous: PluginCard | undefined;
  initialSkills: string[] | undefined;
  onInstall: (parts: string[]) => void;
}) {
  const [selection, setSelection] = useState<string[]>(initialSkills ?? []);
  const available = new Map(
    review.parts.filter((p) => !p.issue && p.kind !== "unsupported").map((p) => [partId(p), p]),
  );
  function validSelection(ids: string[]) {
    const servers = new Set(ids.filter((id) => available.get(id)?.kind === "mcp"));
    return ids.filter((id) => {
      const part = available.get(id);
      return part && (part.requiresParts ?? []).every((key) => servers.has(key));
    });
  }
  const chosen = validSelection(selection);
  const singleSkill = initialSkills?.length === 1;
  return (
    <>
      <PluginMetadata item={review} />
      {(previous || review.replacement) && (
        <p className="st-warn">
          Замена версии {previous?.version ?? review.replacement} → {review.version}. Права профилей
          нужно выдать заново.
        </p>
      )}
      <p>{!singleSkill && "Выберите компоненты. "}Установка не даёт профилям доступа.</p>
      <div className="pl-list">
        {review.parts.map((part) => {
          const id = partId(part);
          const checked = chosen.includes(id);
          const server = part.server;
          const missing = part.requiresParts?.filter((key) => !chosen.includes(key)) ?? [];
          return (
            <div className="pl-part" key={id}>
              <label className="pl-check">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={
                    !available.has(id) || missing.length > 0 || (!checked && chosen.length >= 128)
                  }
                  onChange={() =>
                    setSelection(
                      checked
                        ? validSelection(chosen.filter((key) => key !== id))
                        : [...chosen, id],
                    )
                  }
                />
                {singleSkill ? (
                  <span className="ext-copy">
                    <strong>Навык «{review.name}»</strong>
                    <span className="st-hint">
                      Инструкция для модели. Запуск скриптов требует отдельного разрешения.
                    </span>
                  </span>
                ) : (
                  <Part part={part} />
                )}
              </label>
              {!!missing.length && !part.issue && (
                <p className="st-hint">
                  Сначала выберите MCP · {missing.map((key) => key.replace(/^mcp:/, "")).join(", ")}
                </p>
              )}
              {checked &&
                part.kind === "mcp" &&
                !part.fingerprint &&
                server?.type === "http" &&
                server.url &&
                !Object.keys(server.headers ?? {}).length && (
                  <section aria-label={`Проверка MCP ${part.name}`}>
                    <PluginProbe
                      key={review.reviewId}
                      client={client}
                      sessionId={sessionId}
                      scope={review.scope}
                      tokenAuth={!!part.connectionId?.startsWith("token:")}
                      server={{ name: part.name, url: server.url, oauth: !!server.oauth }}
                      reviewId={review.reviewId}
                      onInspect={onInspect}
                    />
                  </section>
                )}
            </div>
          );
        })}
      </div>
      {!review.parts.length && <p>В пакете нет доступных компонентов.</p>}
      <button
        type="button"
        className="btn btn--primary"
        disabled={!chosen.length}
        onClick={() => onInstall(chosen)}
      >
        {previous ? "Сравнить версии" : "Добавить в библиотеку"}
      </button>
    </>
  );
}
