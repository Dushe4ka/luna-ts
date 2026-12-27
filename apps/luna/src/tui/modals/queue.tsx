import type { MessageQueue, QueueAction, QueueItem } from "@luna/protocol";
import { useTerminalDimensions } from "@opentui/react";
import { useRef, useState, useSyncExternalStore } from "react";
import { QUEUE_MODES, queueError, type TuiQueue } from "../queue.ts";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { type ChoiceItem, ChoiceModal } from "./choice.tsx";
import { ConfirmModal } from "./confirm.tsx";
import { FieldModal } from "./management.tsx";

const sources = { tui: "Терминал", desktop: "Desktop", orb: "Orb", telegram: "Telegram" };
const label = (item: QueueItem) =>
  `№${item.id} · ${sources[item.source]}${item.attachments ? ` · Вложений ${item.attachments}` : ""}`;

/** Текст для одной строки. В send и now это представление не попадает. */
function preview(item: QueueItem) {
  return literal(item.content).replace(/\s+/gu, " ").trim() || `Вложений · ${item.attachments}`;
}

export function QueueHint(props: {
  queue: MessageQueue | null;
  busy: boolean;
  showWorking?: boolean;
  hasDraft?: boolean;
  width: number;
}) {
  const { color } = useTheme();
  const { queue, width, busy, hasDraft } = props;
  const count = queue?.items.length ?? 0;
  const interrupt = queue?.mode === "interrupt";
  let hint: string;
  if (!queue || (!count && !queue.paused)) {
    if (props.showWorking) hint = "Luna работает";
    else if (queue && busy && hasDraft)
      hint = interrupt ? "Новое сообщение прервёт ответ" : "Ctrl+Enter · Отправить сейчас";
    else return null;
  } else {
    const mode = interrupt && width < 62 ? "Прерывать" : QUEUE_MODES[queue.mode];
    const prefix = count ? `/queue · ${count}` : "/queue";
    hint = `${prefix} · ${queue.paused ? "Пауза" : mode}`;
    if (props.showWorking) hint += " · Luna работает";
    if (hasDraft && width >= 50) {
      if (!interrupt) hint += " · Ctrl+Enter сейчас";
      else if (queue.paused && busy) hint += " · Enter прервёт ответ";
    }
  }
  return (
    <box height={1} paddingX={1} flexShrink={0}>
      <text
        fg={queue?.paused || (hasDraft && interrupt) ? color.warn : color.muted}
        wrapMode="none"
        truncate
      >
        {hint}
      </text>
    </box>
  );
}

type Page =
  | { kind: "list" | "mode" }
  | { kind: "clear"; items: QueueItem[] }
  | { kind: "item" | "edit" | "remove"; item: QueueItem };

function sameItem(a: QueueItem, b?: QueueItem) {
  return (
    a.id === b?.id &&
    a.source === b.source &&
    a.content === b.content &&
    a.attachments === b.attachments &&
    a.now === b.now
  );
}

/** Выбор привязан к id и показанному тексту. Изменение в другом клиенте отменяет старое решение. */
export function QueueModal(props: {
  store: TuiQueue;
  modeOnly: boolean;
  onClose(notice?: string): void;
}) {
  const { store, modeOnly, onClose } = props;
  const { queue, running } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [page, setPage] = useState<Page>({ kind: modeOnly ? "mode" : "list" });
  const [message, setMessage] = useState("");
  const saving = useRef(false);
  const { height } = useTerminalDimensions();

  function back(note = "") {
    if (modeOnly) return onClose(note);
    setMessage(note);
    setPage({ kind: "list" });
  }

  async function change(action: QueueAction, note: string) {
    if (saving.current) return;
    saving.current = true;
    try {
      await store.change(action);
      back(note);
    } catch (err) {
      setMessage(queueError(err));
      if (action.action !== "edit") setPage({ kind: modeOnly ? "mode" : "list" });
    } finally {
      saving.current = false;
    }
  }

  const stale =
    !queue ||
    ("item" in page &&
      !sameItem(
        page.item,
        queue.items.find((i) => i.id === page.item.id),
      )) ||
    (page.kind === "clear" &&
      (queue.items.length !== page.items.length ||
        !page.items.every((item, index) => sameItem(item, queue.items[index]))));
  // При внешней правке оставляем то же поле с локальным черновиком до явного выхода.
  if (page.kind === "edit") {
    const item = page.item;
    return (
      <FieldModal
        title={`Изменить · №${item.id}`}
        initial={item.content}
        hint={
          stale
            ? "Очередь изменилась.\nСкопируйте черновик до выхода."
            : message || (item.attachments ? "Вложения сохранятся." : "")
        }
        preserveWhitespace
        submitDisabled={stale}
        onDone={(content) => {
          if (content === null) return queue ? back() : onClose();
          const latest = store.getSnapshot().queue?.items.find((i) => i.id === item.id);
          if (!sameItem(item, latest)) return;
          if (content === item.content) return back();
          void change({ action: "edit", id: item.id, content }, "Сообщение изменено.");
        }}
      />
    );
  }
  if (!queue || stale) {
    return (
      <ChoiceModal
        key="stale"
        title="Очередь изменилась. Проверьте сообщения."
        items={[{ value: "back", label: queue ? "К очереди" : "Закрыть" }]}
        onPick={() => (queue ? back() : onClose())}
      />
    );
  }

  if (page.kind === "mode") {
    return (
      <ChoiceModal
        key={`mode-${queue.mode}`}
        title={`Когда Luna занята\nДля всех чатов · ${QUEUE_MODES[queue.mode]}${message ? `\n${message}` : ""}`}
        current={queue.mode}
        items={[
          {
            value: "queue",
            label: QUEUE_MODES.queue,
            detail: "Дождаться ответа. В Telegram сообщения уходят сразу.",
          },
          {
            value: "interrupt",
            label: QUEUE_MODES.interrupt,
            detail: "Каждое новое сообщение остановит текущую задачу.",
            warning: true,
          },
        ]}
        onPick={(mode) => {
          if (mode !== "queue" && mode !== "interrupt") return back();
          if (mode === queue.mode) return back();
          void change({ action: "mode", mode }, "Режим изменён для всех чатов.");
        }}
      />
    );
  }
  if (page.kind === "clear" || page.kind === "remove") {
    const remove = page.kind === "remove" ? page.item : null;
    return (
      <ConfirmModal
        key="confirm"
        question={
          remove
            ? `Удалить сообщение №${remove.id} из очереди?`
            : `Очистить очередь? Будет удалено сообщений · ${queue.items.length}.`
        }
        onAnswer={(yes) => {
          if (!yes) return back();
          if (remove) void change({ action: "remove", id: remove.id }, "Сообщение удалено.");
          else void change({ action: "clear" }, "Очередь очищена.");
        }}
      />
    );
  }
  if (page.kind === "item") {
    const item = page.item;
    return (
      <ChoiceModal
        key={item.id}
        title={`${label(item)}\n«Отправить сейчас» остановит текущую задачу.\n${item.content}`}
        items={[
          { value: "edit", label: "Изменить" },
          { value: "now", label: "Отправить сейчас" },
          { value: "remove", label: "Удалить" },
        ]}
        onPick={(action) => {
          if (action === "edit" || action === "remove") setPage({ kind: action, item });
          else if (action === "now")
            void change({ action, id: item.id }, "Сообщение отправится сейчас.");
          else back();
        }}
      />
    );
  }
  const items: ChoiceItem[] = queue.items.map((item) => ({
    value: String(item.id),
    label: `${item.now ? "Сейчас · " : ""}№${item.id} · ${preview(item)}`,
  }));
  if (running || queue.items.length || queue.paused)
    items.push(
      queue.paused
        ? { value: "resume", label: "Возобновить" }
        : { value: "pause", label: "Приостановить" },
    );
  items.push({ value: "mode", label: "Когда Luna занята" });
  if (queue.items.length) items.push({ value: "clear", label: "Очистить очередь" });
  const title = [
    queue.items.length ? `Очередь · ${queue.items.length}` : "Очередь пуста",
    queue.paused ? queue.reason || "Очередь на паузе" : QUEUE_MODES[queue.mode],
    message,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <ChoiceModal
      key={`list-${items.map((item) => item.value).join("-")}`}
      title={title}
      items={items}
      filter={items.length > 10 && height >= 20}
      onPick={(action) => {
        if (action === null) return onClose();
        setMessage("");
        if (action === "mode") return setPage({ kind: "mode" });
        if (action === "clear") return setPage({ kind: "clear", items: queue.items });
        if (action === "pause" || action === "resume") {
          void change({ action }, action === "pause" ? "" : "Очередь возобновлена.");
          return;
        }
        const item = queue.items.find((i) => i.id === Number(action));
        if (item) setPage({ kind: "item", item });
      }}
    />
  );
}
