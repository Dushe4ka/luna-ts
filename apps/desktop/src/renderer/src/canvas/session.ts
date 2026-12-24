import type { LunaClient } from "@luna/client";
import {
  CANVAS_DOC_LIMIT,
  CANVAS_TEXT_LIMIT,
  type CanvasAction,
  type CanvasDoc,
  type CanvasFormat,
  type SourceOrigin,
} from "@luna/protocol";
import { TableReadings } from "../preview/readings.ts";
import type { SourceTarget } from "../preview/source-target.ts";
import {
  type FileTab,
  fileTab,
  type PreviewSource,
  type WorkspaceTab,
} from "../preview/sources.ts";
import { sendReviewComment } from "../state/review-comment.ts";

type Client = Pick<LunaClient, "canvases" | "canvasAction" | "canvasHistory">;
interface Snapshot {
  // Только для активного HTML. Пока есть предложения, гостевое окно размонтировано.
  live: "running" | "pending" | "accepted" | null;
  tabs: WorkspaceTab[];
  preview: FileTab | null;
  docs: CanvasDoc[];
  id: string | null;
  focus: boolean;
  creating: boolean;
  saving: boolean;
  working: boolean;
  error: string;
  dirty: boolean;
}
interface Draft {
  base: number;
  text: string;
}
type Entry = { undo: string[]; redo: string[] };
function push(history: string[], content: string) {
  if (history.at(-1) !== content) history.push(content);
  let budget = 1024 * 1024;
  for (let i = history.length - 1; i >= 0; i--) {
    budget -= history[i]?.length ?? 0;
    if (budget < 0 || history.length - i > 32) {
      history.splice(0, i + 1);
      break;
    }
  }
}

/** Один контроллер на задачу. Поздний ответ сервера не попадает в соседний чат. */
export class CanvasSession {
  readonly readings = new TableReadings();
  private snapshot: Snapshot = {
    live: null,
    tabs: [],
    preview: null,
    docs: [],
    id: null,
    focus: false,
    creating: false,
    saving: false,
    working: false,
    error: "",
    dirty: false,
  };
  private listeners = new Set<() => void>();
  private loaded = false;
  private switchId = 0;
  private readonly positions = new Map<string, number>();
  private readonly liveDocs = new Map<string, NonNullable<Snapshot["live"]>>();
  private readonly previewClosers = new Map<string, () => void>();

  onPreviewClose(key: string, fn: () => void): void {
    this.previewClosers.set(key, fn);
  }
  private closePreview(key: string) {
    const close = this.previewClosers.get(key);
    this.previewClosers.delete(key);
    close?.();
  }
  dispose() {
    this.cancelList();
    this.liveDocs.clear();
    for (const key of this.previewClosers.keys()) this.closePreview(key);
  }

  setPosition(key: string, top: number) {
    if (this.snapshot.tabs.some((t) => t.key === key)) this.positions.set(key, top);
  }
  position(key: string) {
    return this.positions.get(key) ?? 0;
  }
  get tabKey() {
    return this.snapshot.preview?.key ?? (this.snapshot.id ? `doc:${this.snapshot.id}` : null);
  }
  private sequence = 0;
  private listing?: AbortController;
  private client: Client | null = null;
  private writable = false;
  private timer?: ReturnType<typeof setTimeout>;
  private pending: Promise<boolean> | null = null;
  private edits = new Map<string, Draft>();
  private steps = new Map<string, Entry>();
  private readonly knownTurns = new Set<string>();
  private turnSwitch: number | null = null;
  private autoSwitch: number | null = null;
  constructor(readonly sessionId: string) {}
  get = () => this.snapshot;
  private get recoveryKey() {
    return `luna.canvas.pending.${this.sessionId}`;
  }
  // На выходе Electron может остановить локальный сервер до завершения POST.
  // Сохраняем только незавершённую правку. В штатном режиме документ живёт в SQLite.
  checkpoint() {
    const id = this.snapshot.id;
    const draft = id ? this.edits.get(id) : undefined;
    if (!draft) return true;
    try {
      window.localStorage.setItem(this.recoveryKey, JSON.stringify({ ...draft, id }));
      return true;
    } catch {
      return false;
    }
  }
  clearCheckpoint() {
    try {
      window.localStorage.removeItem(this.recoveryKey);
    } catch {
      /* Хранилище может быть недоступно. */
    }
  }
  private recover(docs: CanvasDoc[]) {
    if (this.edits.size || !this.writable) return;
    try {
      const data = JSON.parse(window.localStorage.getItem(this.recoveryKey) ?? "null");
      if (!data) return;
      const doc = docs.find((d) => d.id === data.id);
      if (
        !doc ||
        !Number.isSafeInteger(data.base) ||
        data.base < 1 ||
        typeof data.text !== "string" ||
        data.text.length > CANVAS_TEXT_LIMIT ||
        data.text === doc.content
      ) {
        this.clearCheckpoint();
        return;
      }
      this.liveDocs.delete(doc.id);
      this.edits.set(doc.id, { text: data.text, base: data.base });
      this.update({ docs, id: doc.id, error: "Восстановлен несохранённый текст." });
      if (doc.version === data.base && !doc.changes.length) void this.flush();
    } catch {
      /* Обрабатываем только локальную копию известной версии. */
    }
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(part: Partial<Snapshot>) {
    const next = { ...this.snapshot, ...part, dirty: !!this.edits.size };
    if (part.docs)
      next.tabs = next.tabs.filter(
        (t) => !("docId" in t) || next.docs.some((d) => d.id === t.docId),
      );
    if (next.id) {
      const key = `doc:${next.id}`;
      next.preview = null;
      if (!next.tabs.some((t) => t.key === key))
        next.tabs = [...next.tabs, { key, docId: next.id }];
    }
    // При возврате в чат ждём подтверждения версии, даже если вкладка уже открыта.
    // Несохранённый текст можно запустить вручную, но не возобновлять автоматически.
    const canResume = this.loaded && (!next.dirty || next.live === "running");
    next.live = canResume && next.id ? (this.liveDocs.get(next.id) ?? null) : null;
    const previous = this.snapshot.tabs;
    this.snapshot = next;
    if (previous !== next.tabs) {
      for (const tab of previous) {
        if (next.tabs.some((t) => t.key === tab.key)) continue;
        this.positions.delete(tab.key);
        if ("docId" in tab) this.liveDocs.delete(tab.docId);
        this.closePreview(tab.key);
      }
    }
    for (const f of this.listeners) f();
  }
  get doc() {
    return this.snapshot.docs.find((d) => d.id === this.snapshot.id) ?? null;
  }
  get value() {
    const d = this.doc;
    return d ? (this.edits.get(d.id)?.text ?? d.content) : "";
  }
  get conflict() {
    const d = this.doc;
    if (!d) return false;
    const edit = this.edits.get(d.id);
    return !!edit && d.version !== edit.base;
  }
  get undoable() {
    return this.snapshot.dirty || !!this.stack()?.undo.length;
  }
  get redoable() {
    return !this.snapshot.dirty && !!this.stack()?.redo.length;
  }
  private stack(id = this.snapshot.id) {
    if (!id) return;
    let s = this.steps.get(id);
    if (!s) {
      s = { undo: [], redo: [] };
      this.steps.set(id, s);
    }
    return s;
  }
  connect(client: Client | null, writable: boolean) {
    this.cancelList();
    this.client = client;
    this.writable = writable;
    if (client) this.refresh(false);
  }
  cancelList() {
    this.sequence++;
    this.listing?.abort();
    this.autoSwitch = this.turnSwitch = null;
    this.loaded = false;
    if (this.snapshot.live) this.update({});
  }
  // Изменение статуса задачи само по себе не подтверждает вызов инструмента canvas.
  setRunning(running: boolean) {
    if (running) {
      this.turnSwitch = this.switchId;
    } else if (this.turnSwitch !== null) {
      this.turnSwitch = null;
      if (this.autoSwitch === null) this.refresh(false);
    }
  }
  startLive = () => {
    const doc = this.doc;
    if (!this.loaded || doc?.format !== "html" || doc.changes.length || this.conflict) return;
    this.liveDocs.set(doc.id, "running");
    this.update({ live: "running" });
  };
  stopLive = () => {
    if (this.snapshot.id && this.liveDocs.delete(this.snapshot.id)) this.update({});
  };
  private canOpen() {
    return !this.edits.size && !this.snapshot.working && !this.snapshot.creating;
  }
  refresh = (autoOpen: boolean) => {
    const c = this.client;
    if (!c?.canvases || !this.sessionId) return;
    this.listing?.abort();
    this.listing = new AbortController();
    const seq = ++this.sequence;
    // Запоминаем выбор пользователя до асинхронного чтения списка.
    if (autoOpen && this.loaded && this.canOpen()) {
      this.autoSwitch ??= this.turnSwitch ?? this.switchId;
    } else this.autoSwitch = null;
    void c.canvases(this.sessionId, this.snapshot.docs, this.listing.signal).then(
      (list) => {
        if (seq !== this.sequence) return;
        const prev = this.snapshot.docs;
        const old = new Map(prev.map((d) => [d.id, d]));
        const docs = list.map((d) => {
          const known = old.get(d.id);
          if (known && known.version >= d.version) return known;
          if (known && known.content !== d.content) this.steps.delete(d.id);
          // Новая версия отзывает запуск и у фоновой вкладки. Предложения
          // к прежнему HTML могут вернуть его только через явное принятие.
          if (this.liveDocs.has(d.id)) {
            if (
              d.format === "html" &&
              d.changes.length &&
              known?.content === d.content &&
              !this.edits.has(d.id)
            ) {
              this.liveDocs.set(d.id, "pending");
            } else this.liveDocs.delete(d.id);
          }
          return d;
        });
        const auto = this.autoSwitch === this.switchId && this.canOpen();
        this.autoSwitch = null;
        const first =
          auto &&
          docs.find((d) => !old.has(d.id) && d.turnId?.trim() && !this.knownTurns.has(d.turnId));
        for (const d of docs) if (d.turnId) this.knownTurns.add(d.turnId);
        const changed =
          auto &&
          docs.find(
            (d) => d.changes.length && old.has(d.id) && d.version !== old.get(d.id)?.version,
          );
        const target = first || changed;
        const id = target ? target.id : this.snapshot.id;
        const current = docs.find((d) => d.id === id);
        const active = current?.id ?? null;
        if (
          first &&
          first.format === "html" &&
          first.version === 1 &&
          !first.changes.length &&
          this.writable
        ) {
          this.liveDocs.set(first.id, "running");
        }
        const initial = !this.loaded;
        this.loaded = true;
        this.update({
          docs,
          id: active,
          focus: (!!active || !!this.snapshot.preview) && this.snapshot.focus,
        });
        if (initial) this.recover(docs);
      },
      () => {
        if (seq !== this.sequence) return;
        this.autoSwitch = null;
        if (this.doc) this.fail("Не удалось обновить холст. Проверьте соединение.");
      },
    );
  };
  private fail(error: string) {
    this.update({ error });
    return false;
  }
  dismiss = () => this.update({ error: "" });
  setFocus = (focus: boolean) => this.update({ focus });
  create = () => {
    if (this.writable) this.update({ creating: true, error: "" });
  };
  cancelCreate = () => this.update({ creating: false, error: "" });
  open = (id: string) => {
    void this.activate(id);
  };
  dismissSource = (sourceId: string, origin?: SourceOrigin) => {
    const key =
      origin && (origin.kind === "project" ? `project:${origin.path}` : `material:${origin.id}`);
    const tab = this.snapshot.tabs.find(
      (t) => "source" in t && t.target && (t.target.sourceId === sourceId || t.key === key),
    );
    if (tab) this.closeTab(tab.key);
  };
  preview = (source: PreviewSource, target?: SourceTarget) => {
    if (source.kind === "material" && source.material.sessionId !== this.sessionId) return;
    const tab = fileTab(source);
    if (target) tab.target = target;
    void this.activate(null, tab);
  };
  switchTab = (tab: WorkspaceTab) => {
    if (!this.snapshot.tabs.includes(tab)) return;
    if ("docId" in tab) this.open(tab.docId);
    else void this.activate(null, tab);
  };
  closeTab = (key: string) => {
    const index = this.snapshot.tabs.findIndex((t) => t.key === key);
    if (index < 0) return;
    if (key !== this.tabKey) {
      this.update({ tabs: this.snapshot.tabs.filter((t) => t.key !== key) });
      return;
    }
    void this.activate(null, null, key);
  };
  private async activate(id: string | null, preview: FileTab | null = null, remove?: string) {
    const request = ++this.switchId;
    const target = this.snapshot.tabs.find((t) => t.key === (id ? `doc:${id}` : preview?.key));
    if (this.snapshot.working || !(await this.flush())) return;
    if (request !== this.switchId || this.snapshot.working || this.snapshot.dirty) return;
    if (target && !this.snapshot.tabs.includes(target)) return;
    if (remove) {
      // За время сохранения пользователь мог закрыть соседнюю вкладку.
      const current = this.snapshot.tabs;
      const index = current.findIndex((tab) => tab.key === remove);
      if (index < 0) return;
      const next = current[index + 1] ?? current[index - 1];
      id = next && "docId" in next ? next.docId : null;
      preview = next && "source" in next ? next : null;
    }
    if (id && !this.snapshot.docs.some((d) => d.id === id)) return;
    let tabs = this.snapshot.tabs.filter((t) => t.key !== remove);
    if (preview) {
      const found = tabs.find((t) => t.key === preview?.key);
      const { source } = preview;
      if (source.kind === "material" && preview !== found) {
        // При отправке File получает ID. Имя и содержимое не определяют вкладку.
        const local = tabs.find(
          (tab) =>
            "source" in tab &&
            tab.source.kind === "local" &&
            this.readings.getId(tab.source.file) === source.material.id,
        );
        if (local) {
          const materialTab = preview;
          tabs = found
            ? tabs.filter((tab) => tab !== local)
            : tabs.map((tab) => (tab === local ? materialTab : tab));
        }
      }
      if (found && "source" in found) {
        if (preview !== found && (preview.target || found.target)) {
          if (
            preview.target &&
            found.target?.revision === preview.target.revision &&
            found.target.raw === preview.target.raw
          ) {
            preview = { ...found, target: preview.target };
          }
          const updated = preview;
          tabs = tabs.map((t) => (t === found ? updated : t));
        } else preview = found;
      }
    }
    if (preview && !tabs.some((t) => t.key === preview.key)) {
      // Храним лишь ссылки на файлы. Закрытие вкладки не удаляет документ.
      if (tabs.filter((t) => "source" in t).length >= 12) {
        const victim = tabs.find((t) => "source" in t);
        if (victim) tabs = tabs.filter((t) => t !== victim);
      }
      tabs.push(preview);
    }
    this.update({
      id,
      preview,
      tabs,
      focus: !!(id || preview) && this.snapshot.focus,
      error: "",
    });
  }
  close = () => {
    void this.activate(null);
  };
  async createDoc(title: string, format: CanvasFormat, content = "") {
    if (this.snapshot.docs.length >= CANVAS_DOC_LIMIT) {
      this.fail("В задаче уже 16 холстов. Создайте новую задачу.");
      return;
    }
    if (!title.trim() || this.snapshot.working || !(await this.flush())) return;
    await this.write({ kind: "create", title: title.trim(), format, content });
  }
  edit = (text: string) => {
    const d = this.doc;
    if (!d || !this.writable || this.snapshot.working || d.changes.length) return;
    if (text.length > CANVAS_TEXT_LIMIT || text.includes("\0")) {
      this.fail(
        "Изменение не внесено. Вставьте текст без нулевых символов, до 262 144 знаков на документ.",
      );
      return;
    }
    this.autoSwitch = null;
    this.edits.set(d.id, { base: this.edits.get(d.id)?.base ?? d.version, text });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.flush();
    }, 650);
    this.liveDocs.delete(d.id);
    this.update({ error: "" });
  };
  discard = () => {
    if (this.doc) {
      this.edits.delete(this.doc.id);
      this.liveDocs.delete(this.doc.id);
    }
    this.clearCheckpoint();
    this.update({ error: "" });
  };
  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.pending) return this.pending;
    if (!this.edits.size) return true;
    this.pending = this.saveLoop().finally(() => {
      this.pending = null;
      if (!this.edits.size) this.clearCheckpoint();
      this.update({ saving: false });
    });
    return this.pending;
  }
  private async saveLoop() {
    const c = this.client;
    if (!c || !this.writable) return this.fail("Сохранение недоступно. Черновик оставлен в окне.");
    this.update({ saving: true });
    while (this.edits.size) {
      const d = this.doc;
      if (!d) return this.fail("Откройте исходный документ.");
      const edit = this.edits.get(d.id);
      if (!edit || this.conflict)
        return this.fail("Версия изменилась. Скопируйте черновик перед загрузкой новой версии.");
      if (d.content === edit.text) {
        this.edits.delete(d.id);
        continue;
      }
      try {
        const next = await c.canvasAction(this.sessionId, {
          kind: "save",
          id: d.id,
          version: edit.base,
          content: edit.text,
        });
        const latest = this.edits.get(d.id);
        // Ручной запуск черновика не прерывается сохранением того же HTML.
        const live =
          latest && (latest !== edit || next.content === latest.text)
            ? this.liveDocs.get(d.id)
            : null;
        if (latest === edit) this.edits.delete(d.id);
        else if (latest) latest.base = next.version;
        this.record(d, next);
        this.merge(next, live);
      } catch {
        this.refresh(false);
        return this.fail("Не удалось сохранить текст. Черновик оставлен в окне.");
      }
    }
    return true;
  }
  private record(d: CanvasDoc, next: CanvasDoc) {
    const stack = this.stack(d.id);
    if (stack && next.content !== d.content) {
      push(stack.undo, d.content);
      stack.redo = [];
    }
  }
  private merge(next: CanvasDoc, live: Snapshot["live"] = null) {
    const docs = this.snapshot.docs;
    const found = docs.find((d) => d.id === next.id);
    if (found && found.version > next.version) return;
    if (live) this.liveDocs.set(next.id, live);
    else this.liveDocs.delete(next.id);
    this.update({
      error: "",
      docs: found ? docs.map((d) => (d.id === next.id ? next : d)) : [...docs, next],
    });
  }
  private async write(action: CanvasAction, step?: "undo" | "redo") {
    if (this.snapshot.working || !this.client || !this.writable) return false;
    const d = this.doc;
    this.update({ working: true, error: "" });
    try {
      const next = await this.client.canvasAction(this.sessionId, action);
      if (action.kind === "create") {
        ++this.sequence;
        this.merge(next);
        this.update({ creating: false, id: next.id });
        this.refresh(false);
      } else {
        if (d && step) {
          const s = this.stack(d.id);
          if (s) {
            s[step].pop();
            push(step === "undo" ? s.redo : s.undo, d.content);
          }
        } else if (d) this.record(d, next);
        let live: Snapshot["live"] = null;
        const previous = this.liveDocs.get(next.id);
        if (
          action.kind === "review" &&
          previous &&
          next.format === "html" &&
          this.doc?.id === next.id &&
          this.doc.version === action.version
        ) {
          // Можно принять часть предложений и отклонить оставшиеся.
          const accepted = action.accept || previous === "accepted";
          if (next.changes.length) live = accepted ? "accepted" : "pending";
          else if (accepted) live = "running";
        }
        this.merge(next, live);
      }
      return true;
    } catch {
      this.refresh(false);
      return this.fail("Изменение не сохранено. Проверьте версию и подключение.");
    } finally {
      this.update({ working: false });
    }
  }
  review = (ids: string[], accept: boolean, text?: string) => {
    const d = this.doc;
    if (d && !this.snapshot.dirty)
      void this.write({ kind: "review", id: d.id, version: d.version, ids, accept, text });
  };
  async restore(content: string, version: number) {
    const d = this.doc;
    if (!d || d.version !== version || this.snapshot.dirty)
      return this.fail("Документ изменился. Откройте историю ещё раз.");
    return this.write({ kind: "save", id: d.id, version, content });
  }
  async move(step: "undo" | "redo") {
    if (!(await this.flush())) return;
    const d = this.doc;
    const content = this.stack()?.[step].at(-1);
    if (d && !d.changes.length && content !== undefined)
      await this.write({ kind: "save", id: d.id, version: d.version, content }, step);
  }
  private async instruction(text: string, range?: { start: number; end: number }) {
    const id = this.doc?.id;
    if (!id || !(await this.flush()) || this.doc?.id !== id)
      throw Error("Сначала сохраните холст.");
    const d = this.doc;
    if (d.changes.length) throw Error("Сначала разберите предложенные правки.");
    const target = range ? `только фрагмент UTF-16 [${range.start},${range.end})` : "весь документ";
    return `${text.trim()}\n\n[Холст Luna · id=${id} · version=${d.version} · ${target}. Используй canvas read, затем canvas suggest для правок. Не перезаписывай файлы.]`;
  }
  prepare = (text: string) => this.instruction(text);
  ask = async (text: string, start?: number, end?: number) => {
    if (!text.trim() || this.snapshot.working) return;
    this.update({ working: true, error: "" });
    try {
      const message = await this.instruction(
        text,
        start !== undefined && end !== undefined ? { start, end } : undefined,
      );
      if (!(await sendReviewComment(this.sessionId, message)))
        this.fail("Не удалось отправить запрос. Дождитесь готовности чата.");
      else this.setFocus(false);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : "Не удалось отправить запрос.");
    } finally {
      this.update({ working: false });
    }
  };
}
