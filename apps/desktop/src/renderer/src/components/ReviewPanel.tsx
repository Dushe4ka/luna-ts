/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { Review, ReviewAction, ReviewFile } from "@luna/protocol";
import { Fragment, memo, useEffect, useRef, useState } from "react";
import type { OpenTask } from "../state/projects.ts";
import "../styles/review.css";

interface Props {
  client: LunaClient | null;
  task: OpenTask;
  locked: boolean;
  onComment: (text: string) => boolean | Promise<boolean>;
}

const errors = new Map([
  [
    "pr_failed_after_push",
    "Ветка уже отправлена. Не удалось подтвердить создание PR. Перед повтором проверьте PR на GitHub.",
  ],
  [
    "staged_conflict",
    "Подготовленная версия отличается от рабочей или файлы конфликтуют. Проверьте индекс Git и обновите список.",
  ],
  ["offline_pr", "В офлайн-режиме нельзя отправить ветку и создать PR."],
  ["not_git", "В этой папке нет репозитория Git."],
  ["git_failed", "Git не смог выполнить операцию. Проверьте состояние репозитория."],
  ["review_changed", "Изменения устарели. Обновите список и проверьте файлы заново."],
  ["session_busy", "Задача занята. Дождитесь завершения хода."],
  ["gh_unavailable", "Для создания PR установите GitHub CLI и войдите через gh auth login."],
  ["no_changes", "Нет изменений для этой операции."],
  ["unsafe_branch", "Операция запрещена для этой ветки."],
  ["worktree_failed", "Не удалось подготовить рабочую папку задачи."],
]);

function errorCode(error: unknown) {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string")
    return error.code;
  return error instanceof Error ? error.message : "";
}

// Заголовки ---/+++ до первого блока не являются строками файла.
function lines(diff: string) {
  let old = 0;
  let current = 0;
  let block = false;
  return diff.split(/\r?\n/).map((text, index) => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      old = Number(header[1]);
      current = Number(header[2]);
      block = true;
    }
    const kind = block ? text[0] : undefined;
    const before = kind === "-" || kind === " " ? old++ : null;
    const after = kind === "+" || kind === " " ? current++ : null;
    return { text, index, kind, number: after ?? before };
  });
}

interface DiffProps {
  file: ReviewFile;
  disabled: boolean;
  setCommentFile: (path: string | null) => void;
  onComment: Props["onComment"];
}

// Свёрнутые файлы не создают тысячи кнопок. После первого раскрытия сохраняем черновик.
const FileDetails = memo(function FileDetails(props: DiffProps) {
  const [visited, setVisited] = useState(false);
  const { file } = props;
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open) setVisited(true);
      }}
    >
      <summary>
        <span>{file.status}</span> {file.path}
      </summary>
      {file.truncated && <p role="note">Сравнение сокращено.</p>}
      {visited && <Diff {...props} />}
    </details>
  );
});

function Diff({ file, disabled, onComment, setCommentFile }: DiffProps) {
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const origin = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (editing !== null) field.current?.focus();
  }, [editing]);
  function close() {
    setNotice("");
    setCommentFile(null);
    setEditing(null);
    setDraft("");
    origin.current?.focus();
  }
  if (file.binary) return <p>Двоичный файл. Сравнение недоступно.</p>;
  if (!file.diff) return <p>Нет текстового сравнения.</p>;
  const rows = lines(file.diff);
  const first = rows.find((row) => row.number !== null);
  return (
    <>
      {rows.map(({ text, index, kind, number }) => {
        if (number === null) return text && <code key={index}>{text}</code>;
        const location = `${file.path}:${number}${kind === "-" ? " (до удаления)" : ""}`;
        return (
          <Fragment key={index}>
            <div className="review-line" data-sign={kind}>
              <button
                type="button"
                disabled={disabled && editing === null}
                className="review-number"
                aria-label={`Комментировать ${location}`}
                title="Добавить комментарий"
                tabIndex={index === first?.index ? 0 : -1}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const buttons = Array.from(
                    event.currentTarget
                      .closest("details")
                      ?.querySelectorAll<HTMLButtonElement>(".review-line button") ?? [],
                  );
                  buttons[
                    buttons.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1)
                  ]?.focus();
                }}
                onClick={(event) => {
                  if (editing !== null) {
                    field.current?.focus();
                    return;
                  }
                  origin.current = event.currentTarget;
                  setNotice("");
                  setCommentFile(file.path);
                  setEditing(index);
                }}
              >
                {number}
              </button>
              <code>{text}</code>
            </div>
            {editing === index && (
              <form
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    if (!pending.current) close();
                  }
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    event.currentTarget.requestSubmit();
                  }
                }}
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (disabled || pending.current || !draft.trim()) return;
                  pending.current = true;
                  setSending(true);
                  setNotice("");
                  let accepted = false;
                  try {
                    accepted = await onComment(`${location} — ${draft.trim()}`);
                  } catch {
                    // При разрыве соединения оставляем текст для повторной отправки.
                  } finally {
                    pending.current = false;
                    setSending(false);
                  }
                  if (accepted) {
                    close();
                    setNotice("Комментарий отправлен агенту.");
                  } else setNotice("Комментарий не отправлен. Повторите попытку.");
                }}
              >
                <label>
                  {location}
                  <textarea
                    ref={field}
                    aria-label="Комментарий"
                    readOnly={sending}
                    value={draft}
                    onInput={(event) => setDraft(event.currentTarget.value)}
                  />
                </label>
                {sending && <p role="status">Жду подтверждения сервера…</p>}
                {notice && <p role="status">{notice}</p>}
                <button type="submit" disabled={disabled || sending || !draft.trim()}>
                  Отправить агенту
                </button>
                <button type="button" disabled={sending} onClick={close}>
                  Отмена
                </button>
              </form>
            )}
          </Fragment>
        );
      })}
      {editing === null && notice && <p role="status">{notice}</p>}
    </>
  );
}

export function ReviewPanel(props: Props) {
  return <TaskReview key={props.task.id} {...props} />;
}

function TaskReview({ client, task: { id }, locked, onComment }: Props) {
  const [review, setReview] = useState<Review | null>(null);
  const [source, setSource] = useState({ client });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [mode, setMode] = useState<ReviewAction["action"] | null>(null);
  const [message, setMessage] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const [commentFile, setCommentFile] = useState<string | null>(null);
  const commenting = commentFile !== null;
  const needsRefresh = useRef(false);
  const previousClient = useRef(client);

  useEffect(() => {
    if (mode) field.current?.focus();
  }, [mode]);

  // Ход может начаться до подтверждения комментария. Не заменяем diff под черновиком.
  useEffect(() => {
    if (locked || client !== previousClient.current) needsRefresh.current = true;
    previousClient.current = client;
    if (!locked && !commenting && client && needsRefresh.current) {
      needsRefresh.current = false;
      setSource({ client });
    }
  }, [locked, commenting, client]);

  useEffect(() => {
    if (!source.client) return;
    const request = ++generation.current;
    setLoading(true);
    setSaving(false);
    setMode(null);
    setError(null);
    setNotice("");
    source.client.review(id).then(
      (data) => {
        if (request !== generation.current) return;
        setReview(data);
        setPaths([]);
        setLoading(false);
      },
      (reason) => {
        if (request !== generation.current) return;
        setReview(null);
        setError(errorCode(reason));
        setLoading(false);
      },
    );
    return () => {
      generation.current++;
    };
  }, [id, source]);

  const disabled = !client || locked || loading || saving || error === "review_changed";
  function cancel() {
    setMode(null);
    origin.current?.focus();
  }
  async function submit() {
    if (!client || !review || disabled || !mode) return;
    const request = generation.current;
    const revision = review.revision;
    const input: ReviewAction =
      mode === "commit"
        ? { action: mode, revision, paths, message: message.trim() }
        : { action: mode, revision, title: title.trim(), body };
    setSaving(true);
    setError(null);
    try {
      const next = await client.reviewAction(id, input);
      if (request !== generation.current) return;
      setReview(next);
      setNotice(mode === "commit" ? "Коммит создан." : "Ветка отправлена, черновик PR создан.");
      if (mode === "commit") setMessage("");
      else {
        setTitle("");
        setBody("");
      }
      setPaths([]);
      setMode(null);
    } catch (reason) {
      if (request === generation.current) setError(errorCode(reason));
    } finally {
      if (request === generation.current) setSaving(false);
    }
  }
  const commit = mode === "commit";
  const alert = error !== null && (
    <p role="alert">
      {errors.get(error) ?? "Не удалось выполнить запрос. Проверьте соединение и обновите список."}
    </p>
  );
  return (
    <section className="review" aria-label="Ревью изменений">
      <div className="review-tools">
        <strong>{review?.branch || (review ? "Без ветки" : "Изменения")}</strong>
        <button
          type="button"
          disabled={!client || locked || loading || saving || commenting}
          onClick={() => setSource({ client })}
        >
          Обновить
        </button>
      </div>
      <div role="status">
        {!client
          ? "Нет связи с сервером."
          : loading
            ? "Загружаю изменения…"
            : saving
              ? commit
                ? "Создаю коммит…"
                : "Отправляю ветку и создаю PR…"
              : locked
                ? "Задача занята. Действия временно недоступны."
                : notice}
      </div>
      {!mode && alert}
      {review && (
        <>
          <p>
            {review.isolated ? "Отдельная рабочая папка" : "Общая рабочая папка"} · Коммитов:{" "}
            {review.commits}
          </p>
          {review.prUrl && <p className="review-url">PR: {review.prUrl}</p>}
          {review.truncated && <p role="note">Показана только часть изменений.</p>}
          {!review.files.length && <p>Нет незакоммиченных изменений.</p>}
          {review.files.map((file) => (
            <div className="review-file" key={`${review.revision}:${file.path}`}>
              <label>
                <input
                  type="checkbox"
                  aria-label={`Включить в коммит ${file.path}`}
                  disabled={
                    disabled || !!mode || (!paths.includes(file.path) && paths.length >= 1000)
                  }
                  checked={paths.includes(file.path)}
                  onChange={() =>
                    setPaths((prev) =>
                      prev.includes(file.path)
                        ? prev.filter((p) => p !== file.path)
                        : [...prev, file.path],
                    )
                  }
                />
              </label>
              <FileDetails
                file={file}
                setCommentFile={setCommentFile}
                disabled={disabled || !!mode || (commenting && commentFile !== file.path)}
                onComment={onComment}
              />
            </div>
          ))}
          {!mode && (
            <div className="review-tools">
              {!!review.files.length && (
                <button
                  type="button"
                  disabled={disabled || commenting || !paths.length}
                  onClick={(event) => {
                    origin.current = event.currentTarget;
                    setMode("commit");
                    setNotice("");
                  }}
                >
                  Коммит ({paths.length})
                </button>
              )}
              {!review.prUrl && review.canPr && (
                <button
                  type="button"
                  disabled={disabled || commenting || !review.commits}
                  onClick={(event) => {
                    origin.current = event.currentTarget;
                    setMode("pr");
                    setNotice("");
                  }}
                >
                  Создать PR
                </button>
              )}
            </div>
          )}
          {mode && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  if (!saving) cancel();
                }
              }}
            >
              {commit ? (
                <>
                  <strong>Коммит в {review.branch}</strong>
                  <ul>
                    {paths.map((path) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                  <label>
                    Сообщение коммита
                    <textarea
                      ref={field}
                      required
                      maxLength={8192}
                      value={message}
                      onInput={(event) => setMessage(event.currentTarget.value)}
                    />
                  </label>
                </>
              ) : (
                <>
                  <strong>Отправить ветку {review.branch} в удалённый репозиторий?</strong>
                  {review.prTarget && (
                    <p>
                      Репозиторий: <bdi>{review.prTarget}</bdi>
                    </p>
                  )}
                  {review.baseBranch && (
                    <p>
                      Базовая ветка: <bdi>{review.baseBranch}</bdi>
                    </p>
                  )}
                  <p>
                    PR будет создан как черновик. В него войдут все коммиты ветки. Незакоммиченные
                    изменения останутся локально.
                  </p>
                  <label>
                    Заголовок PR
                    <textarea
                      rows={1}
                      ref={field}
                      required
                      maxLength={256}
                      value={title}
                      onInput={(event) => setTitle(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    Описание PR
                    <textarea
                      maxLength={65536}
                      value={body}
                      onInput={(event) => setBody(event.currentTarget.value)}
                    />
                  </label>
                </>
              )}
              {alert}
              <button type="submit" disabled={disabled || !(commit ? message : title).trim()}>
                {commit ? "Подтвердить коммит" : "Отправить ветку и создать черновик PR"}
              </button>
              <button type="button" disabled={saving} onClick={cancel}>
                Отмена
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}
