/** @jsxImportSource react */
// Настройки → «Проекты»: доверенные папки и «Убрать из списка» (с подтверждением). Файлы и
// задачи на диске не трогаются; сервер снимает доверие и полный доступ папки.
import type { LunaClient, ProjectRow } from "@luna/client";
import { useCallback, useEffect, useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { shortPath } from "../../lib/paths.ts";
import { errorText } from "../../state/settings.ts";
import { Card, type Outcome, OutcomeLine, SectionHead } from "./controls.tsx";

export function Projects({ client }: { client: LunaClient | null }) {
  const ids = useId();
  const [rows, setRows] = useState<ProjectRow[] | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [removing, setRemoving] = useState<ProjectRow | null>(null);

  const load = useCallback(async () => {
    if (client === null) return;
    try {
      setRows(await client.listProjects());
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (row: ProjectRow) => {
    setRemoving(null);
    if (client === null) return;
    setOutcome({ kind: "busy", text: "Убираю…" });
    try {
      await client.removeProject(row.workdir);
      setOutcome({ kind: "ok", text: `«${row.name}» убран из списка` });
      await load();
    } catch (err) {
      setOutcome({ kind: "error", text: errorText(err) });
    }
  };

  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Проекты"
        lead="Папки, которым Luna доверяет. Новая папка добавляется кнопкой «+» или перетаскиванием в окно."
      />
      <div className="st-fields">
        {rows !== null && rows.length === 0 && <p className="st-hint">Проектов пока нет.</p>}
        {rows !== null && rows.length > 0 && (
          <Card>
            <ul className="st-list" aria-label="Проекты">
              {rows.map((row) => (
                <li key={row.workdir} className="st-list__row st-project">
                  <span className="st-project__text">
                    <span className="st-project__name" title={row.name}>
                      {row.name}
                    </span>
                    <span className="st-list__text st-project__path" title={row.workdir}>
                      {shortPath(row.workdir, 3)}
                    </span>
                    <span className="st-hint">
                      {row.exists ? "доверена" : "папка не найдена"}
                      {row.kind === "personal" ? " · беседы «Личного»" : ""}
                    </span>
                  </span>
                  {row.kind === "project" && (
                    <button
                      type="button"
                      className="btn btn--small"
                      disabled={client === null || outcome?.kind === "busy"}
                      aria-label={`Убрать из списка: ${row.name}`}
                      onClick={() => setRemoving(row)}
                    >
                      Убрать из списка
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}
        <OutcomeLine outcome={outcome} />
      </div>
      {removing !== null && (
        <ConfirmDialog
          title={`Убрать «${removing.name}» из списка?`}
          message="Файлы и задачи останутся на диске. Доверие к папке будет снято; полный доступ для неё — тоже."
          confirmLabel="Убрать"
          tone="danger"
          onCancel={() => setRemoving(null)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </section>
  );
}
