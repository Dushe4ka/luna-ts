/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { ProjectRow, SessionStatusRow } from "@luna/protocol";
import { useEffect, useState } from "react";
import { accessLabel } from "../../lib/access.ts";
import { displayTitle } from "../../state/pending-titles.ts";

export type Target = { sessionId?: string; workdir: string | null };

type Project = Pick<ProjectRow, "workdir" | "kind" | "name">;
type Catalog = { projects: Project[]; sessions: SessionStatusRow[] };

export function ChatTarget({
  client,
  sessionId,
  onChange,
}: {
  client: LunaClient;
  sessionId: string | null;
  onChange: (target: Target | null) => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [folder, setFolder] = useState("");
  const [chat, setChat] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [retryCatalog, setRetryCatalog] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: повтор запроса по кнопке после ошибки.
  useEffect(() => {
    let ignore = false;
    setError("");
    onChange(null);
    Promise.all([client.listProjects(), client.listAllSessions()]).then(
      ([rows, all]) => {
        if (ignore) return;
        const projects: Project[] = rows.filter((row) => row.exists || row.kind === "personal");
        if (!projects.some((row) => row.kind === "personal"))
          projects.unshift({ name: "Личное", kind: "personal", workdir: "" });
        const sessions = all.filter(
          (row) => row.thread?.deletedAt === undefined && !row.thread?.editPending,
        );
        const current = sessions.find((row) => row.id === sessionId);
        const root = current?.projectRoot ?? current?.workdir;
        const project =
          projects.find((row) => row.workdir === root) ??
          projects.find((row) => row.kind === "personal");
        setCatalog({ projects, sessions });
        setFolder(project?.workdir ?? "");
        setChat(project?.workdir === root && current ? current.id : "");
      },
      () => {
        if (!ignore) setError("Не удалось получить список чатов.");
      },
    );
    return () => {
      ignore = true;
    };
  }, [client, sessionId, onChange, retryCatalog]);

  const project = catalog?.projects.find((row) => row.workdir === folder);
  const sessions =
    catalog?.sessions.filter((row) => (row.projectRoot ?? row.workdir) === folder) ?? [];
  const selected = sessions.find((row) => row.id === chat);

  // biome-ignore lint/correctness/useExhaustiveDependencies: повтор проверки выбранного чата.
  useEffect(() => {
    if (!project) return;
    let ignore = false;
    setError("");
    if (!selected) {
      setDescription(`Основной · ${accessLabel("ask")}`);
      onChange({ workdir: project.kind === "personal" ? null : project.workdir });
      return;
    }
    setDescription("Проверяю профиль чата…");
    onChange(null);
    client.state(selected.id, selected.workdir).then(
      (state) => {
        if (ignore) return;
        const access = typeof state.access === "string" ? state.access : selected.access;
        setDescription(
          [state.lead_profile?.name ?? "Основной", access && accessLabel(access)]
            .filter(Boolean)
            .join(" · "),
        );
        if (state.lead_profile?.status === "blocked") {
          setError("Проверьте профиль в чате или выберите другой чат.");
          return;
        }
        onChange({
          sessionId: selected.id,
          workdir: project.kind === "personal" ? null : selected.workdir,
        });
      },
      () => {
        if (ignore) return;
        setDescription("");
        setError("Не удалось проверить профиль и доступ чата.");
      },
    );
    return () => {
      ignore = true;
    };
  }, [project, selected, client, onChange, retry]);

  return (
    <>
      {catalog && (
        <>
          <label>
            Проект
            <select
              value={folder}
              onChange={(event) => {
                onChange(null);
                setFolder(event.target.value);
                setChat("");
              }}
            >
              {catalog.projects.map((row) => (
                <option key={row.workdir} value={row.workdir} title={row.workdir}>
                  {row.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Чат
            <select
              value={chat}
              onChange={(event) => {
                onChange(null);
                setChat(event.target.value);
              }}
            >
              <option value="">Новый чат</option>
              {sessions.map((row) => (
                <option key={row.id} value={row.id}>
                  {displayTitle(row)}
                  {row.id === sessionId ? " (текущий)" : ""}
                </option>
              ))}
            </select>
          </label>
          {description && <p className="planner-muted">Профиль и доступ · {description}</p>}
        </>
      )}
      {!catalog && !error && <p role="status">Загружаю чаты…</p>}
      {error && (
        <p className="planner-error" role="alert">
          {error}{" "}
          <button
            type="button"
            className="link"
            onClick={() => (catalog ? setRetry : setRetryCatalog)((n) => n + 1)}
          >
            Повторить
          </button>
        </p>
      )}
    </>
  );
}
