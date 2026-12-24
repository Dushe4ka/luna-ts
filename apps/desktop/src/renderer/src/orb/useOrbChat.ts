import { type LunaClient, ServerError } from "@luna/client";
import type { SessionStore } from "@luna/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { OrbStatus } from "../../../shared/orb.ts";
import { taskErrorText } from "../../../shared/server-errors.ts";
import { cancellationText } from "../lib/model-error.ts";
import { rememberTitle } from "../state/pending-titles.ts";
import {
  type OpenTask,
  PERSONAL_KEY,
  type ProjectsApi,
  WORKING_STATUSES,
} from "../state/projects.ts";
import { type SessionCache, sessionKey } from "../state/session-cache.ts";
import { deleteDrafts, invalidFile, prepareMaterials, sameFiles } from "./orbMaterial.ts";
import { useOrbProfiles } from "./useOrbProfiles.ts";

interface Options {
  client: LunaClient | null;
  sessions: SessionCache | null;
  projects: ProjectsApi;
}

interface OrbTask extends OpenTask {
  project: string;
}

const empty = () => null;
const noop = () => () => {};

/** Одна лента для сферы и Chat. Не оставляем фоновую задачу текущей в кэше. */
function backgroundStore(cache: SessionCache, task: OrbTask, projects: ProjectsApi) {
  const existing = cache.peek(sessionKey(task.id, task.workdir));
  if (existing) return existing;
  const store = cache.open(task.id, task.workdir, false);
  const active = projects.openedTask;
  if (active?.id !== task.id) {
    cache.leave(task.id, task.workdir);
    if (active && cache.has(sessionKey(active.id, active.workdir)))
      cache.open(active.id, active.workdir, projects.isReadOnly(active.workdir));
  }
  return store;
}

export function useOrbChat({ client, sessions, projects }: Options) {
  // Пока создаётся сессия, пользователь может открыть другой чат.
  const latestProjects = useRef(projects);
  latestProjects.current = projects;
  const [task, setTask] = useState<OrbTask | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const sending = useRef<SessionStore | null>(null);
  const pending = useRef<{
    id: string;
    key: string;
    text: string;
    files: File[];
    materialIds: string[];
  } | null>(null);
  const cache = sessions && !sessions.disposed && sessions.client === client ? sessions : null;
  const key = task && sessionKey(task.id, task.workdir);
  const store = key && cache ? cache.peek(key) : null;
  const shown = store ?? (key ? (sessions?.peek(key) ?? sessions?.fallback(key)) : null);
  const view = useSyncExternalStore(shown?.subscribe ?? noop, shown?.getSnapshot ?? empty);
  const row = task && projects.sessions[task.workdir]?.find((item) => item.id === task.id);
  const active = !!row && WORKING_STATUSES.has(row.status);
  // Фоновые уведомления не меняют исход последнего хода.
  const last = view?.items.findLast(
    (item) => item.kind === "assistant" || item.kind === "user" || cancellationText(item) !== null,
  );
  const answer = last?.kind === "assistant" ? last.text : "";
  const cancelled = cancellationText(last);
  const waiting = !!view?.approvals.length || row?.status === "waiting";
  const busy = working || !!view?.busy || active;
  const failure =
    error ||
    (view?.error ? taskErrorText(view.error) : "") ||
    (row?.status === "error" ? taskErrorText(row.error ?? "") : "");
  const project = projects.selectedItem ?? projects.rail.find((item) => item.kind === "personal");
  const profile = useOrbProfiles(
    cache ? client : null,
    project,
    task?.project === project?.key ? task : null,
    projects.openedTask,
    !failure && last?.kind === "assistant" && answer ? last.author : undefined,
    busy || waiting,
  );
  const status: OrbStatus = waiting
    ? "waiting"
    : busy
      ? "working"
      : failure
        ? "error"
        : !cancelled && (answer || row?.status === "done")
          ? "done"
          : "idle";

  useEffect(() => {
    if (!cache) return;
    return () => operation.current?.abort();
  }, [cache]);

  // После переподключения или вытеснения из кэша перечитываем историю по окончании хода.
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!cache || !task || store || active) return;
    backgroundStore(cache, task, projects);
    refresh((n) => n + 1);
  }, [cache, task, store, active, projects]);

  // POST /sessions может опередить появление строки в /stream.
  useEffect(() => {
    if (!task || opening !== task.id) return;
    if (projects.selected !== task.project) {
      setOpening(null);
    } else if (projects.tasks.some((item) => item.id === task.id)) {
      projects.openTask(task.id);
      setOpening(null);
    }
  }, [opening, projects, task]);

  function openTask() {
    if (!task) return;
    if (task.project === PERSONAL_KEY) projects.openPersonal(task);
    else if (
      projects.selected === task.project &&
      projects.tasks.some((item) => item.id === task.id)
    )
      projects.openTask(task.id);
    else {
      if (projects.selected !== task.project) projects.select(task.project);
      setOpening(task.id);
    }
  }

  async function run(
    message: { text: string; files: File[] } | null,
    accepted: () => void,
  ): Promise<boolean> {
    if (operation.current || profile.applying.current || busy || waiting) return false;
    if (!client || !cache || !project?.exists || (project.kind === "project" && !project.workdir)) {
      setError("Для отправки нужен доступный проект и подключение к Luna.");
      return false;
    }
    if (message) {
      if (!message.text.trim() && !message.files.length) return false;
      for (const file of message.files) {
        const invalid = invalidFile(file);
        if (invalid) {
          setError(invalid);
          return false;
        }
      }
    }
    const controller = new AbortController();
    const { signal } = controller;
    operation.current = controller;
    setWorking(true);
    setError("");
    let problem = "Не удалось создать задачу.";
    try {
      let target = task;
      if (!message || !target || target.project !== project.key) {
        const options = profile.choice ? { profile: profile.choice } : {};
        let made: OpenTask;
        if (project.kind === "personal") made = await client.createPersonalSession(options);
        else if (project.workdir)
          made = {
            id: await client.createSession(project.workdir, options),
            workdir: project.workdir,
          };
        else return false;
        if (cache.disposed || signal.aborted) return false;
        target = { ...made, project: project.key };
        profile.created(project.key, target.id);
        setTask(target);
        setOpening(null);
        pending.current = null;
      }
      if (!message || signal.aborted) return false;
      const { text, files } = message;
      const { id } = target;
      const feed = backgroundStore(cache, target, latestProjects.current);
      if (feed.getSnapshot().busy) return false;
      problem = "Не удалось подтвердить отправку. Проверьте задачу.";
      const previous = pending.current;
      if (previous?.id === id) {
        const check = await client.getSubmission(id, previous.key).catch((err) => {
          if (err instanceof ServerError && err.status === 404) return null;
          throw err;
        });
        if (check && check.status !== "accepted" && check.status !== "interrupted") {
          setError(problem);
          return false;
        }
        if (check?.status === "accepted") {
          await feed.loadHistory();
          const duplicate = previous.text === text && (await sameFiles(previous.files, files));
          pending.current = null;
          if (duplicate) return true;
        } else {
          pending.current = null;
          await deleteDrafts(client, id, previous.materialIds);
        }
      }
      signal.throwIfAborted();
      problem = "Не удалось загрузить или обработать файл.";
      const materials = await prepareMaterials(client, id, files, signal);
      const materialIds = materials.map((m) => m.id);
      if (signal.aborted || cache.disposed) {
        await deleteDrafts(client, id, materialIds);
        return false;
      }
      problem = "Не удалось подтвердить отправку. Проверьте задачу.";
      const clientMessageId = crypto.randomUUID();
      pending.current = { id, key: clientMessageId, text, files, materialIds };
      sending.current = feed;
      const confirm = () => {
        pending.current = null;
        rememberTitle(id, text.trim() || files[0]?.name || "");
        accepted();
      };
      const result = await feed.send(text, {
        clientMessageId,
        expectedProfile: profile.expected,
        onAccepted: confirm,
        ...(materials.length ? { materialIds, materials } : {}),
      });
      if (!pending.current) return true;
      if (result.status === "accepted") {
        confirm();
        return true;
      }
      if (result.status === "rejected") {
        pending.current = null;
        await deleteDrafts(client, id, materialIds);
        if (result.error?.code === "profile_conflict") {
          await profile.refreshProfile();
          problem = "Профиль изменился. Проверьте, кто ответит, и отправьте ещё раз.";
        } else if (result.error?.code?.startsWith("profile_")) {
          problem = "Профиль недоступен. Выберите другой профиль.";
        } else
          problem =
            result.error?.status === 422
              ? "Эта модель не принимает изображения."
              : "Не удалось отправить сообщение.";
      }
      setError(problem);
      return false;
    } catch {
      if (!signal.aborted) setError(problem);
      return false;
    } finally {
      sending.current = null;
      operation.current = null;
      setWorking(false);
    }
  }

  // Подтверждение освобождает черновик, пока ответ продолжает поступать в общую ленту.
  function send(text: string, files: File[]): Promise<boolean> {
    return new Promise((resolve) => {
      void run({ text, files: [...files] }, () => resolve(true)).then(resolve, () =>
        resolve(false),
      );
    });
  }

  async function stop() {
    if (sending.current) await sending.current.cancel();
    else if (operation.current) operation.current.abort();
    else if (task && client && (active || view?.busy)) {
      try {
        await client.cancel(task.id);
      } catch {
        setError("Не удалось остановить задачу.");
      }
    }
  }

  async function newTask() {
    await run(null, () => {});
  }

  return {
    status,
    speakers: profile.speakers,
    profiles: profile.profiles,
    refreshProfile: profile.refreshProfile,
    answer: busy || waiting ? answer : failure || cancelled || answer,
    viewedSources:
      status === "done" && last?.kind === "assistant" && last.done ? last.viewedSources : undefined,
    citations:
      status === "done" && last?.kind === "assistant" && last.done ? last.citations : undefined,
    taskId: task?.id ?? null,
    send,
    stop,
    openTask,
    newTask,
  };
}
