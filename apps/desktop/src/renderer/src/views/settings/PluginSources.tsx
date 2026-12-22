/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { PluginCard, PluginInspect, PluginPage, PluginRefresh } from "@luna/protocol";
import { useState } from "react";
import type { LunaBridge, PluginSourceKind } from "../../../../shared/bridge.ts";
import { PluginProbe, publicAddress } from "./PluginProbe.tsx";

const local = {
  folder: "Из папки",
  zip: "Из ZIP",
  catalog: "Локальный каталог",
  mcp: "Конфигурация MCP",
};
const example = `meeting-notes/plugin.json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "meeting-notes",
  "version": "1.0.0",
  "description": "Итоги встречи"
}

meeting-notes/skills/decisions/SKILL.md
---
name: decisions
description: Выделяет решения и сроки.
---
Выдели из заметок решения, ответственных и сроки.`;

type Props = {
  canProject: boolean;
  client: LunaClient;
  sessionId: string;
  bridge: LunaBridge | undefined;
  page: PluginPage;
  previous: PluginCard | undefined;
  inspect: (input: PluginInspect) => void;
  refresh: (input: PluginRefresh) => void;
  pick: (kind: PluginSourceKind, input: Omit<PluginInspect, "source">) => void;
};

export function ScopePicker({
  canProject,
  scope,
  change,
}: {
  canProject: boolean;
  scope: PluginInspect["scope"];
  change: (value: PluginInspect["scope"]) => void;
}) {
  if (!canProject) return <p className="st-hint">Личная библиотека</p>;
  return (
    <label className="st-field">
      Библиотека
      <select
        className="st-input"
        value={scope}
        onChange={(e) => change(e.currentTarget.value === "project" ? "project" : "user")}
      >
        <option value="user">Личная</option>
        <option value="project">Только этот проект</option>
      </select>
    </label>
  );
}

export function PluginSources({
  canProject,
  client,
  sessionId,
  bridge,
  page,
  previous,
  inspect,
  refresh,
  pick,
}: Props) {
  const [selectedScope, setScope] = useState<PluginInspect["scope"]>("user");
  const scope = previous?.scope ?? (canProject ? selectedScope : "user");
  const [claude, setClaude] = useState(false);
  const [source, setSource] = useState<"direct" | "index" | "zip">();
  const [url, setUrl] = useState("");
  const target = publicAddress(url);
  const base = { scope, ...(previous ? { replaceId: previous.id } : {}) };
  return (
    <>
      {previous ? (
        <p>
          Заменить «{previous.name}» · {previous.version}
        </p>
      ) : (
        <ScopePicker canProject={canProject} scope={scope} change={setScope} />
      )}
      <div className="pl-actions">
        {(Object.keys(local) as PluginSourceKind[])
          .filter((k) => !previous || k !== "catalog")
          .map((k) => (
            <button
              type="button"
              className="btn"
              key={k}
              disabled={!bridge?.choosePluginSource}
              onClick={() =>
                pick(k, {
                  ...base,
                  ...(claude && (k === "folder" || k === "zip") ? { hint: "claude" } : {}),
                })
              }
            >
              {local[k]}
            </button>
          ))}
      </div>
      {!bridge?.choosePluginSource ? (
        <p className="st-hint">Выбор файлов недоступен в этой версии приложения.</p>
      ) : (
        <label className="pl-check">
          <input
            type="checkbox"
            checked={claude}
            onChange={(e) => setClaude(e.currentTarget.checked)}
          />
          Папка или ZIP Claude Code без манифеста
        </label>
      )}
      <div className="pl-actions">
        <button
          type="button"
          className="btn"
          aria-pressed={source === "direct"}
          onClick={() => setSource("direct")}
        >
          По адресу MCP
        </button>
        {page.mode !== "local" && (
          <>
            {!previous && (
              <button
                type="button"
                className="btn"
                aria-pressed={source === "index"}
                onClick={() => setSource("index")}
              >
                Каталог по адресу
              </button>
            )}
            <button
              type="button"
              className="btn"
              aria-pressed={source === "zip"}
              onClick={() => setSource("zip")}
            >
              ZIP по адресу
            </button>
          </>
        )}
      </div>
      {source === "direct" ? (
        <PluginProbe
          key={scope}
          client={client}
          sessionId={sessionId}
          scope={scope}
          onInspect={(source) => inspect({ ...base, source })}
        />
      ) : (
        source &&
        page.mode !== "local" && (
          <>
            <label className="st-field">
              {source === "index" ? "Адрес каталога" : "Адрес ZIP"}
              <input
                className="st-input"
                type="url"
                maxLength={4096}
                value={url}
                onInput={(e) => setUrl(e.currentTarget.value)}
              />
            </label>
            <p className="st-hint">
              {target?.protocol === "https:"
                ? `Запрос к ${target.href}`
                : "Укажите адрес HTTPS без пароля и параметров."}
            </p>
            <button
              type="button"
              className="btn"
              disabled={target?.protocol !== "https:"}
              onClick={() =>
                source === "index"
                  ? refresh({ url: url.trim() })
                  : inspect({ ...base, source: { kind: "remote", index: false, url: url.trim() } })
              }
            >
              Загрузить и проверить
            </button>
          </>
        )
      )}
      <details>
        <summary>Как создать свой плагин</summary>
        <p>
          Создайте папку meeting-notes с двумя файлами по примеру. Выберите «Из папки» и укажите эту
          папку.
        </p>
        <pre>{example}</pre>
      </details>
    </>
  );
}
