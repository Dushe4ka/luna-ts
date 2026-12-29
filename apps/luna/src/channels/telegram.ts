import { randomBytes, randomUUID } from "node:crypto";
import { defaultSleep, type FetchLike, SlotGate } from "@luna/core";
import type { ChannelChange, ChannelStatus } from "@luna/protocol";
import { type Button, inlineKeyboard } from "./buttons.ts";
import type { TelegramFile } from "./files.ts";
import {
  type Incoming,
  type MenuRegistration,
  MenuUnavailable,
  privateMessage,
  TelegramApi,
  type TelegramAttachment,
  TelegramError,
  TopicUnavailable,
} from "./telegram-api.ts";
import { formatTelegram } from "./telegram-format.ts";
import coverPath from "./telegram-menu.jpg" with { type: "file" };
import { type Bot, type Delivery, TelegramBusy, TelegramStore, validId } from "./telegram-store.ts";

/** at — миллисекунды Unix. У кнопки это получение callback, а не дата исходной реплики. */
export type TelegramEvent = {
  binding: string;
  id: string;
  text: string;
  at: number;
  singleButton?: boolean;
  questionReply?: string;
  threadId?: number;
  /** Текстом служит подпись. Скачивание выполняет только авторизованный обработчик. */
  attachment?: TelegramAttachment;
  photo?: boolean;
  callback?: boolean;
  decision?: boolean;
  /** Исходное сообщение для листания меню в личном чате владельца. */
  menuMessage?: number | undefined;
};

interface Options {
  sendClock?: () => number;
  closed: boolean;
  env: Record<string, string | undefined>;
  allowed: () => boolean;
  // biome-ignore lint/suspicious/noConfusingVoidType: совместимость с обработчиками Promise<void> без решения по клавиатуре.
  onMessage: (event: TelegramEvent) => Promise<void | { clear?: boolean }>;
  onRevoke: (binding: string) => void;
  onReady?: (binding: string) => void;
  trustedMenu?: (binding: string) => boolean;
  onLostTopic?: (binding: string, thread: number) => void;
  onPair?: (binding: string, mode: NonNullable<ChannelStatus["projectMode"]>) => void;
  fetch?: FetchLike;
}

type Pairing = {
  code: string;
  expiresAt: number;
  attempts: number;
  candidate?: Pick<Incoming, "from" | "account" | "messageId">;
};
type Destination = {
  threadId?: number | undefined;
  cover?: boolean;
  photo?: boolean | undefined;
  format?: boolean | "history" | "menu";
  topicLink?: number | undefined;
  file?: TelegramFile;
  signal?: AbortSignal;
};
const PAIR_MS = 5 * 60_000;
const EXPIRED = "Ссылка больше не действует. Создайте новую привязку.";
const STORAGE = "Не удалось сохранить или прочитать настройки Telegram. Проверьте права профиля.";
const CONNECT_FIRST = "Сначала привяжите личный чат Telegram.";

function testMessage(menu: MenuRegistration | undefined): string {
  const connected = "Luna подключена к Telegram.";
  if (menu?.setMyCommands === "ready" && menu.setChatMenuButton === "ready") return connected;
  const notice =
    menu?.setMyCommands === "failed"
      ? "Не удалось настроить список команд Telegram."
      : menu?.setChatMenuButton === "failed"
        ? "Не удалось настроить кнопку меню Telegram."
        : "Telegram пока не подтвердил настройку меню.";
  return `${connected}\n${notice} Нажмите «Меню» ниже или отправьте /menu.`;
}

function reason(error: unknown): string {
  if (error instanceof TelegramError) return error.message;
  if (error instanceof TelegramBusy) return "Бот уже обслуживается другим процессом Luna.";
  return STORAGE;
}

export class Telegram {
  private readonly api: TelegramApi;
  private store: TelegramStore | null = null;
  private verifying: Promise<Bot> | undefined;
  private verified = false;
  private menu: MenuRegistration | undefined;
  private menuRequest?: AbortController;
  refreshMenu() {
    const bot = this.bot;
    const binding = this.verifiedBinding();
    if (!binding || !bot?.owner || !this.allowed()) return;
    this.menuRequest?.abort();
    this.menuRequest = new AbortController();
    this.menu = this.api.installMenu(
      bot.token,
      bot.owner.id,
      AbortSignal.any([this.lifetime.signal, this.menuRequest.signal]),
      this.options.trustedMenu?.(binding) === true,
    );
  }
  private phase: "stopped" | "running" | "offline" = "stopped";
  private error: string | undefined;
  private pairing: Pairing | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private lifetime = new AbortController();
  private changeRequest: AbortController | undefined;
  private handling: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, Promise<Delivery>>();
  // Файлы загружаются по одному, не блокируя меню и подтверждения других чатов.
  private messages = new SlotGate(1);
  private files = new SlotGate(1);
  private nextSend = 0;
  private readonly sendClock: () => number;
  private coverId: string | undefined;
  private readonly openingTopics = new Set<string>();

  constructor(private readonly options: Options) {
    this.sendClock = options.sendClock ?? (() => performance.now());
    this.api = new TelegramApi(options.fetch ?? ((url, init) => fetch(url, init)), () =>
      this.allowed(),
    );
  }

  private allowed(): boolean {
    try {
      if (!this.options.closed && this.options.allowed()) return true;
    } catch {
      // Нечитаемая политика тоже запрещает сеть.
    }
    // Опрос может заметить смену политики раньше Gateway.refresh().
    // Следующий start должен заново проверить бота и открыть один новый опрос.
    if (this.phase === "running") {
      this.stop();
      this.phase = "offline";
    }
    return false;
  }

  private load(create = false): void {
    if (this.store) return;
    this.store = TelegramStore.open(this.options.env, create);
    if (this.store?.damaged)
      this.error = "Настройки Telegram повреждены. Отвяжите бота или введите токен заново.";
  }

  private get bot(): Bot | null {
    return this.store?.saved ?? null;
  }

  /** Стабильный адрес доставки на время проверки при старте и временного сбоя. */
  activeBinding(): string | undefined {
    if (!this.bot?.enabled || this.lifetime.signal.aborted || !this.allowed()) return;
    return this.bot.owner?.binding;
  }

  /** Для запуска работы требуется успешная проверка токена и webhook в этом цикле. */
  verifiedBinding(): string | undefined {
    return this.verified ? this.activeBinding() : undefined;
  }

  start(): void {
    if (this.phase === "running" || this.options.closed) return;
    this.phase = "running";
    if (!this.allowed()) return;
    try {
      this.load();
      if (this.bot?.enabled && this.bot.owner) this.run(this.bot, true);
    } catch (error) {
      this.error = reason(error);
    }
  }

  /** Любая смена адреса прерывает опрос, ожидание лимита и старую очередь. */
  private cancel(): void {
    this.lifetime.abort();
    this.verifying = undefined;
    this.verified = false;
    this.menu = undefined;
    this.pending.clear();
    this.coverId = undefined;
    this.messages = new SlotGate(1);
    this.files = new SlotGate(1);
    clearTimeout(this.expiry);
    this.pairing = undefined;
    this.error = undefined;
  }

  stop(): void {
    this.changeRequest?.abort();
    this.cancel();
    this.phase = "stopped";
    this.store?.close();
    this.store = null;
  }

  status(): ChannelStatus {
    if (
      this.options.closed ||
      this.phase === "offline" ||
      (this.phase === "running" && !this.allowed())
    )
      return { state: "closed", projects: [] };
    const bot = this.bot;
    const pair = this.pairing;
    const status: ChannelStatus = { state: "off", projects: [] };
    if (bot) {
      status.bot = bot.bot;
      if (bot.owner) {
        status.account = bot.owner.account;
        status.binding = bot.owner.binding;
        status.state = "connected";
      }
      if (!bot.enabled) status.state = "disabled";
      else if (pair && pair.expiresAt > Date.now()) {
        status.expiresAt = pair.expiresAt;
        if (pair.candidate) {
          status.state = "confirm";
          status.account = pair.candidate.account;
        } else {
          status.state = "pairing";
          status.link = `https://t.me/${bot.bot}?start=${pair.code}`;
        }
      }
    }
    if (this.error) {
      status.state = "error";
      status.error = this.error;
    }
    return status;
  }

  private replace(bot: Bot | null): void {
    const previous = this.store?.save(bot);
    this.cancel();
    if (previous && previous !== bot?.owner?.binding) this.options.onRevoke(previous);
    if (!bot) {
      this.stop();
      return;
    }
    if (!bot.enabled) return;
    if (!bot.owner) {
      this.pairing = {
        code: randomBytes(16).toString("base64url"),
        expiresAt: Date.now() + PAIR_MS,
        attempts: 5,
      };
      this.expiry = setTimeout(() => this.expire(), PAIR_MS);
      this.expiry.unref();
    }
    this.run(bot, false);
  }

  private expire(): void {
    this.cancel();
    this.error = EXPIRED;
  }

  async change(change: ChannelChange): Promise<ChannelStatus> {
    if (!this.allowed()) return { state: "closed", projects: [] };
    if (change.action === "projects") return this.status();
    if (this.phase !== "running" && change.action !== "disable" && change.action !== "unlink") {
      this.start();
      if (this.phase === "offline") return this.status();
    }
    this.phase = "running";
    this.changeRequest?.abort();
    this.changeRequest = new AbortController();
    const { signal } = this.changeRequest;
    try {
      this.load();
      const bot = this.bot;
      if (change.action === "setup") {
        // Проверка нового токена не прерывает работающий канал.
        const next = await this.api.verify(change.token.trim(), signal);
        if (signal.aborted || !this.allowed()) return this.status();
        this.load(true);
        this.replace(next);
      } else if (change.action === "unlink") {
        this.replace(null);
      } else if (!bot) {
        return { ...this.status(), error: CONNECT_FIRST };
      } else if (change.action === "disable") {
        this.replace({ ...bot, enabled: false });
      } else if (change.action === "confirm") {
        const pair = this.pairing;
        if (!pair?.candidate || pair.expiresAt <= Date.now())
          return { ...this.status(), error: EXPIRED };
        const { account, from, messageId } = pair.candidate;
        if (account !== change.account)
          return { ...this.status(), error: "Учётная запись не совпадает." };
        const binding = randomBytes(24).toString("hex");
        this.options.onPair?.(binding, change.projectMode ?? "all");
        if (signal.aborted || !this.allowed()) return this.status();
        this.replace({
          ...bot,
          owner: {
            account,
            id: from,
            binding,
            startMessage: messageId,
          },
        });
      } else if (change.action === "test") {
        if (!bot.enabled || !bot.owner) return { ...this.status(), error: CONNECT_FIRST };
        const result = await this.send(bot.owner.binding, randomUUID(), testMessage(this.menu), [
          { label: "Меню", data: "/menu" },
        ]);
        if (result !== "sent")
          return {
            ...this.status(),
            error:
              result === "unknown"
                ? "Доставка не подтверждена."
                : "Не удалось отправить проверочное сообщение.",
          };
      } else if (change.action === "pair" && bot.owner) {
        return { ...this.status(), error: "Сначала отвяжите текущий аккаунт." };
      } else if (change.action === "pair" || change.action === "enable") {
        const checked = await this.api.verify(bot.token, signal, bot.id);
        if (signal.aborted || !this.allowed()) return this.status();
        this.replace({ ...bot, ...checked });
      }
      return this.status();
    } catch (error) {
      if (signal.aborted || !this.allowed()) return this.status();
      return { ...this.status(), error: reason(error) };
    }
  }

  private run(bot: Bot, verify: boolean): void {
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    const store = this.store;
    if (!store) return;
    void this.poll(bot, store, signal, verify).catch((error) => {
      if (!signal.aborted) {
        this.cancel();
        this.error = reason(error);
      }
    });
  }

  private ready(): void {
    this.error = undefined;
    this.verified = true;
    const binding = this.verifiedBinding();
    if (binding) this.options.onReady?.(binding);
  }

  private async poll(bot: Bot, store: TelegramStore, signal: AbortSignal, verify: boolean) {
    let backoff = 500;
    while (!signal.aborted && this.allowed()) {
      try {
        if (verify) {
          this.verifying = this.api.verify(bot.token, signal, bot.id);
          await this.verifying;
          if (signal.aborted) return;
          this.verifying = undefined;
          verify = false;
        }
        if (!this.verified) {
          this.ready();
          if (bot.owner && !signal.aborted) this.refreshMenu();
          if (signal.aborted) return;
        }
        const offset = store.offset(bot.id);
        const updates = await this.api.request(
          bot.token,
          "getUpdates",
          {
            offset,
            limit: 32,
            timeout: 30,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
        );
        if (signal.aborted || !this.allowed()) return;
        if (!Array.isArray(updates)) throw new TelegramError("Некорректный ответ Telegram.");
        if (this.error) this.ready();
        if (signal.aborted) return;
        const advanced = await this.batch(updates, offset, bot, store, signal);
        if (signal.aborted) return;
        backoff = 500;
        // Защита от быстрого пустого ответа прокси.
        if (!advanced) await defaultSleep(250, signal);
      } catch (error) {
        if (signal.aborted || !this.allowed()) return;
        if (error instanceof TelegramError && error.fatal) throw error;
        this.error = reason(error);
        await defaultSleep(
          Math.max(this.api.retryAt(bot.token) - Date.now(), backoff) + Math.random() * 250,
          signal,
        );
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }

  private async batch(
    updates: unknown[],
    offset: number,
    bot: Bot,
    store: TelegramStore,
    signal: AbortSignal,
  ) {
    // Подтверждаем нажатия сразу для всей партии. Долгая команда может быть первой.
    const entries: { id: number; item: Incoming | null }[] = [];
    let cursor = offset;
    for (const value of updates) {
      if (signal.aborted) return;
      if (!value || typeof value !== "object") continue;
      const update = value as Record<string, unknown>;
      const id = update.update_id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < cursor) continue;
      cursor = id + 1;
      const item = privateMessage(update, bot);
      entries.push({ id, item });
      if (item?.callback && item.from === bot.owner?.id) {
        void this.api
          .request(
            bot.token,
            "answerCallbackQuery",
            { callback_query_id: item.callback.id },
            signal,
          )
          .catch(() => {});
      }
    }
    let next = offset;
    try {
      for (const { id, item } of entries) {
        if (signal.aborted || !this.allowed()) return;
        if (item && !item.text.includes(bot.token) && !item.attachment?.name?.includes(bot.token)) {
          if (!bot.owner) {
            // Последний неверный код тоже обработан, даже если он завершит опрос.
            next = id + 1;
            this.claim(item, bot);
          } else if (
            item.from === bot.owner.id &&
            (item.questionReply || !/^\s*\/start(?:@\w+)?\s/i.test(item.text))
          ) {
            await this.handling;
            if (signal.aborted || !this.allowed()) return;
            const event = {
              binding: bot.owner.binding,
              id: `${bot.id}:${id}`,
              text: item.text,
              at: item.at,
              ...(item.attachment && { attachment: item.attachment }),
              ...(item.threadId && { threadId: item.threadId }),
              ...(item.photo && { photo: true }),
              ...(item.questionReply && { questionReply: item.questionReply }),
              ...(item.callback && { callback: true }),
              ...(item.callback?.keyboard === "decision" && { decision: true }),
              ...(item.callback?.keyboard === "confirm" && { singleButton: true }),
              ...(item.callback?.keyboard === "menu" && { menuMessage: item.messageId }),
            };
            const accepted = this.options.onMessage(event);
            this.handling = accepted.catch(() => {});
            const decision = await accepted;
            const keyboard = item.callback?.keyboard;
            if (
              decision?.clear &&
              (keyboard === "confirm" ||
                keyboard === "decision" ||
                (keyboard === "menu" && item.text.startsWith("/pick ")) ||
                item.questionMessage) &&
              !signal.aborted
            ) {
              // Сбой косметической правки не должен повторно запускать принятое решение.
              void this.api
                .request(
                  bot.token,
                  "editMessageReplyMarkup",
                  {
                    chat_id: item.from,
                    message_id: item.questionMessage ?? item.messageId,
                    reply_markup: { inline_keyboard: [] },
                  },
                  signal,
                )
                .catch(() => {});
            }
          }
        }
        next = id + 1;
      }
      return next !== offset;
    } finally {
      // Один fsync на партию, включая отказы. При ошибке — только успешный префикс.
      if (next !== offset && !signal.aborted) store.advance(bot.id, next);
    }
  }

  private claim(item: Incoming, bot: Bot): void {
    const pair = this.pairing;
    if (!pair || pair.candidate || item.callback || item.threadId || item.attachment) return;
    if (pair.expiresAt <= Date.now()) throw new TelegramError(EXPIRED, true);
    const match = /^\/start(?:@(\w+))?\s+(\S+)$/i.exec(item.text.trim());
    if (!match || (match[1] && match[1].toLowerCase() !== bot.bot.toLowerCase())) return;
    if (match[2] === pair.code)
      pair.candidate = { account: item.account, from: item.from, messageId: item.messageId };
    else if (--pair.attempts === 0) throw new TelegramError(EXPIRED, true);
  }

  /** Смена владельца и отключение канала отменяют обе стадии загрузки. */
  async download(
    binding: string,
    fileId: string,
    limit: number,
    signal: AbortSignal,
    allowed: () => boolean,
    expected?: number,
  ): Promise<Uint8Array> {
    const bot = this.bot;
    const check = () => this.verifiedBinding() === binding && allowed();
    if (!bot || !check()) throw new TelegramError("Загрузка недоступна.");
    return this.api.download(
      bot.token,
      fileId,
      limit,
      AbortSignal.any([this.lifetime.signal, signal]),
      check,
      expected,
    );
  }

  /** Одна индикация без очереди доставки. Продление и отмена принадлежат вызывающему коду. */
  async typing(binding: string, signal: AbortSignal, threadId?: number): Promise<void> {
    const bot = this.bot;
    if (signal.aborted || !binding || !bot?.owner || this.verifiedBinding() !== binding) return;
    if (this.api.retryAt(bot.token, "sendChatAction") > Date.now()) return;
    await this.api
      .request(
        bot.token,
        "sendChatAction",
        {
          chat_id: bot.owner.id,
          action: "typing",
          ...(threadId && { message_thread_id: threadId }),
        },
        AbortSignal.any([signal, this.lifetime.signal]),
      )
      .catch(() => {});
  }

  /** Only an explicit owner action creates a topic. A new topic never receives previous messages. */
  async openTopic(binding: string, session: string, name: string, check: () => boolean) {
    const bot = this.bot;
    const { signal } = this.lifetime;
    if (
      !bot?.owner ||
      this.verifiedBinding() !== binding ||
      !check() ||
      this.openingTopics.has(session)
    )
      return;
    this.openingTopics.add(session);
    try {
      // The owner may have enabled topics in BotFather since the last connection.
      const me = (await this.api.request(bot.token, "getMe", {}, signal)) as {
        id?: number;
        has_topics_enabled?: boolean;
      };
      if (signal.aborted || bot !== this.bot || me.id !== bot.id || !check()) return;
      if (me.has_topics_enabled !== true) return "disabled" as const;
      const created = (await this.api.request(
        bot.token,
        "createForumTopic",
        { chat_id: bot.owner.id, name },
        signal,
      )) as { message_thread_id?: number };
      if (!signal.aborted && bot === this.bot && validId(created?.message_thread_id) && check())
        return created.message_thread_id;
    } catch {
      // No automatic retry: Telegram may already have created the topic.
    } finally {
      this.openingTopics.delete(session);
    }
  }

  async send(
    binding: string,
    key: string,
    text: string,
    buttons: Button[] = [],
    check?: () => boolean,
    menuMessage?: number,
    source?: () => string | undefined,
    destination: Destination = {},
  ): Promise<Delivery> {
    const bot = this.bot;
    const store = this.store;
    const signal = destination.signal
      ? AbortSignal.any([this.lifetime.signal, destination.signal])
      : this.lifetime.signal;
    if (
      !store ||
      !bot?.enabled ||
      !bot.owner ||
      bot.owner.binding !== binding ||
      (menuMessage !== undefined &&
        (!validId(menuMessage) || menuMessage <= bot.owner.startMessage)) ||
      signal.aborted ||
      !this.allowed() ||
      (destination.threadId !== undefined && !validId(destination.threadId)) ||
      (destination.topicLink !== undefined && !validId(destination.topicLink)) ||
      (destination.file && (!destination.file.name || destination.file.name.includes(bot.token))) ||
      !key ||
      key.length > 1024 ||
      !text.trim() ||
      text.includes(bot.token) ||
      buttons.length > 20 ||
      buttons.some(
        ({ label, data }) =>
          !label.trim() ||
          label.length > 128 ||
          !data ||
          Buffer.byteLength(data) > 64 ||
          label.includes(bot.token) ||
          data.includes(bot.token),
      )
    )
      return "failed";
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.pending.size >= 16) return "failed";
    const rows: unknown[] = inlineKeyboard(buttons);
    if (destination.topicLink)
      rows.unshift([
        {
          text: "Открыть тему ↗",
          url: `https://t.me/${bot.bot}/${destination.topicLink}`,
          style: "primary",
        },
      ]);
    const body = {
      chat_id: bot.owner.id,
      text: text.length <= 4096 ? text : `${text.slice(0, 4095).toWellFormed()}…`,
      link_preview_options: { is_disabled: true },
      ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
    };
    const lane = destination.file ? this.files : this.messages;
    const sending = lane.acquire(signal).then(
      async (release) => {
        try {
          return await this.deliver(
            bot,
            binding,
            key,
            body,
            store,
            signal,
            destination,
            check,
            menuMessage,
            source,
          );
        } finally {
          release();
        }
      },
      (): Delivery => "failed",
    );
    this.pending.set(key, sending);
    try {
      return await sending;
    } finally {
      if (this.pending.get(key) === sending) this.pending.delete(key);
    }
  }

  private async deliver(
    bot: Bot,
    binding: string,
    key: string,
    body: {
      chat_id: number;
      text: string;
      reply_markup?: { inline_keyboard: unknown[] };
      link_preview_options: { is_disabled: boolean };
    },
    store: TelegramStore,
    signal: AbortSignal,
    destination: Destination,
    check?: () => boolean,
    menuMessage?: number,
    source?: () => string | undefined,
  ): Promise<Delivery> {
    let reserved = false;
    try {
      if (signal.aborted) return "failed";
      const previous = store.result(binding, key);
      if (previous) return previous;
      if (this.verifying) await this.verifying;
      const { threadId, file } = destination;
      const target = { chat_id: body.chat_id, ...(threadId && { message_thread_id: threadId }) };
      const base = destination.format
        ? formatTelegram(
            body.text,
            typeof destination.format === "string" ? destination.format : "answer",
          )
        : { text: body.text };
      const swapMedia =
        menuMessage !== undefined &&
        ((destination.cover && !destination.photo) ||
          (destination.photo && base.text.length > 1024));
      let edit = menuMessage !== undefined && !swapMedia;
      let photo = base.text.length <= 1024 && (edit ? destination.photo : destination.cover);
      let formatted = !!destination.format;
      let result: Delivery = "failed";
      // Fallback only on definite rejection. A lost response must not duplicate a document.
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!this.verified || signal.aborted || this.api.retryAt(bot.token) > Date.now()) break;
        let media: string | TelegramFile | undefined;
        if (photo && !edit) {
          try {
            media = this.coverId ?? { name: "luna.jpg", bytes: await Bun.file(coverPath).bytes() };
          } catch {
            photo = false;
          }
        }
        // За время сна другая очередь могла начать отправку. Проверяем общий
        // интервал после каждого пробуждения, в том числе после сна компьютера.
        while (!signal.aborted) {
          const delay = this.nextSend - this.sendClock();
          if (delay <= 0) break;
          await defaultSleep(Math.ceil(delay), signal);
        }
        if (signal.aborted || !this.allowed() || this.bot !== bot || (check && !check())) break;
        const label = source?.();
        const raw = label ? `Из чата «${label}»\n\n${body.text}` : body.text;
        if (raw.length > 4096 || raw.includes(bot.token)) break;
        const parsed = label ? (destination.format ? formatTelegram(raw) : { text: raw }) : base;
        const message = formatted ? parsed : { text: parsed.text };
        if (
          !message.text.trim() ||
          message.text.includes(bot.token) ||
          JSON.stringify(message.entities ?? []).includes(bot.token)
        )
          break;
        const keyboard = body.reply_markup ?? (edit ? { inline_keyboard: [] } : undefined);
        const recipient = edit ? { chat_id: body.chat_id, message_id: menuMessage } : target;
        if (!reserved) {
          store.reserve(binding, key);
          reserved = true;
        }
        this.nextSend = this.sendClock() + 1000;
        try {
          if (file) {
            await this.api.request(
              bot.token,
              "sendDocument",
              { ...target, document: file },
              signal,
            );
          } else if (photo) {
            const sent = await this.api.request(
              bot.token,
              edit ? "editMessageCaption" : "sendPhoto",
              {
                ...recipient,
                ...(!edit && { photo: media }),
                caption: message.text,
                ...(message.entities && { caption_entities: message.entities }),
                ...(keyboard && { reply_markup: keyboard }),
              },
              signal,
            );
            if (!edit && !signal.aborted && bot === this.bot) {
              const id = (sent as { photo?: { file_id: string }[] }).photo?.at(-1)?.file_id;
              if (typeof id === "string" && id.length <= 1024) this.coverId = id;
            }
          } else {
            await this.api.request(
              bot.token,
              edit ? "editMessageText" : "sendMessage",
              {
                ...recipient,
                ...message,
                link_preview_options: body.link_preview_options,
                ...(keyboard && { reply_markup: keyboard }),
              },
              signal,
            );
          }
          result = "sent";
          if (swapMedia && !signal.aborted) {
            // Смена типа сообщения создаёт новую карточку. Убираем старые кнопки
            // только после успешной доставки, не повторяя отправку при сбое.
            void this.api
              .request(
                bot.token,
                "editMessageReplyMarkup",
                {
                  chat_id: body.chat_id,
                  message_id: menuMessage,
                  reply_markup: { inline_keyboard: [] },
                },
                signal,
              )
              .catch(() => {});
          }
        } catch (error) {
          if (error instanceof TopicUnavailable && threadId && !signal.aborted) {
            this.options.onLostTopic?.(binding, threadId);
            break;
          }
          if (error instanceof MenuUnavailable && edit) {
            edit = false;
            photo = false;
            continue;
          }
          if (error instanceof TelegramError && error.rejected && !error.fatal && !file) {
            if (formatted && message.entities?.length) {
              formatted = false;
              continue;
            }
            if (photo && !edit) {
              this.coverId = undefined;
              photo = false;
              continue;
            }
          }
          result = error instanceof TelegramError && error.rejected ? "failed" : "unknown";
        }
        break;
      }
      if (reserved && store === this.store && result !== "unknown")
        store.settle(binding, key, result);
      return result;
    } catch {
      return reserved ? "unknown" : "failed";
    }
  }
}
