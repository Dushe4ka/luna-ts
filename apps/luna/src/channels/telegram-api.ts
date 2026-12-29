import { defaultSleep, type FetchLike } from "@luna/core";
import { readBounded } from "../config/model-discovery.ts";
import { commandsFor, historyRequest } from "./menu.ts";
import { pickPattern, questionHint } from "./questions.ts";
import { TELEGRAM_DOCUMENT_LIMIT } from "./telegram-limits.ts";
import { type Bot, validId, validName, validToken } from "./telegram-store.ts";

const TOKEN_ERROR = "Проверьте токен бота в BotFather.";
const NETWORK_ERROR = "Нет ответа от Telegram. Проверьте соединение.";
const CONFLICT = "Бот уже используется. Остановите другой опрос или выберите отдельного бота.";
const RATE_ERROR = "Telegram ограничил частоту запросов. Повторите позже.";
export const INCOMING_LIMIT = 20 * 1024 * 1024;
const DOWNLOAD_ERROR = "Не удалось получить файл из Telegram. Пришлите его заново.";
const SIZE_ERROR = "Вложение превышает допустимый размер.";

/** Только собственные тексты. Ошибки fetch, description и URL могут содержать токен. */
export class TelegramError extends Error {
  constructor(
    message: string,
    readonly fatal = false,
    readonly rejected = false,
  ) {
    super(message);
  }
}

/** Только однозначный отказ в правке конкретного сообщения разрешает новую отправку. */
export class MenuUnavailable extends TelegramError {
  constructor() {
    super("Это меню больше нельзя изменить.", false, true);
  }
}

/** Только явный отказ Telegram. Не подменяем тему основным чатом. */
export class TopicUnavailable extends TelegramError {
  constructor() {
    super("Тема Telegram недоступна.", false, true);
  }
}

export type VerifiedBot = Bot & {
  hasTopicsEnabled: boolean;
  allowsUsersToCreateTopics: boolean;
  hasTopicSidebar: boolean;
};

type ObjectData = Record<string, unknown>;
function object(value: unknown): ObjectData {
  return value && typeof value === "object" ? (value as ObjectData) : {};
}

type MenuMethod = "setMyCommands" | "setChatMenuButton";
export type MenuRegistration = Record<MenuMethod, "pending" | "failed" | "ready">;
const MENU_DELAYS = [0, 1000, 30_000, 5 * 60_000, 30 * 60_000];
type Method =
  | MenuMethod
  | "sendChatAction"
  | "getMe"
  | "getWebhookInfo"
  | "getUpdates"
  | "getFile"
  | "sendMessage"
  | "sendDocument"
  | "sendPhoto"
  | "editMessageText"
  | "editMessageCaption"
  | "createForumTopic"
  | "answerCallbackQuery"
  | "editMessageReplyMarkup";

// Telegram также принимает URL и attach://. Здесь разрешены только file_id и байты.
function validFileId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && !/[\s:/\\\p{Cc}]/u.test(value);
}

/** Заголовок с границей multipart выставляет fetch. Сам файл не попадает в JSON. */
function encode(method: Method, body: ObjectData): string | FormData {
  if (body.message_thread_id !== undefined && !validId(body.message_thread_id))
    throw new Error("message_thread_id");
  if (method === "createForumTopic") {
    const { name } = body;
    if (typeof name !== "string" || !name.trim() || [...name].length > 128) throw new Error("name");
  }
  if (method !== "sendDocument" && method !== "sendPhoto") return JSON.stringify(body);

  const field = method === "sendPhoto" ? "photo" : "document";
  if (validFileId(body[field])) return JSON.stringify(body);
  const { name, bytes } = object(body[field]);
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name === "." ||
    name === ".." ||
    /[/\\\p{Cc}]/u.test(name) ||
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    bytes.byteLength > (field === "photo" ? 10 * 1024 * 1024 : TELEGRAM_DOCUMENT_LIMIT)
  )
    throw new Error(field);
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (key === field || value == null) continue;
    form.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  const type =
    field === "photo" && /\.jpe?g$/i.test(name)
      ? "image/jpeg"
      : field === "photo" && /\.png$/i.test(name)
        ? "image/png"
        : "application/octet-stream";
  form.set(field, new Blob([bytes], { type }), name);
  return form;
}

/** Проверяем поля, по которым вызывающий код определяет доставку и кэширует файл. */
function validResult(method: Method, body: ObjectData, result: unknown): boolean {
  const data = object(result);
  if (method === "getMe")
    return [
      data.has_topics_enabled,
      data.allows_users_to_create_topics,
      data.has_topic_sidebar,
    ].every((flag) => flag === undefined || typeof flag === "boolean");
  if (method === "createForumTopic") return validId(data.message_thread_id);
  if (method === "editMessageText" || method === "editMessageCaption") {
    if (result === true) return method === "editMessageText" || !!body.inline_message_id;
    if (data.message_id !== body.message_id) return false;
  } else if (method !== "sendMessage" && method !== "sendPhoto" && method !== "sendDocument") {
    return true;
  }
  if (!validId(data.message_id)) return false;
  if (
    data.chat !== undefined &&
    typeof body.chat_id === "number" &&
    object(data.chat).id !== body.chat_id
  )
    return false;
  if (
    data.message_thread_id !== undefined &&
    (!validId(data.message_thread_id) ||
      (body.message_thread_id !== undefined && data.message_thread_id !== body.message_thread_id))
  )
    return false;
  if (method === "sendDocument") return validFileId(object(data.document).file_id);
  if (method === "sendPhoto")
    return (
      Array.isArray(data.photo) &&
      data.photo.length > 0 &&
      data.photo.every((size) => validFileId(object(size).file_id))
    );
  return true;
}

// В лимитах нужен только числовой ID до двоеточия. Секретную часть не сохраняем.
const botId = (token: string) => token.slice(0, token.indexOf(":"));

// Ограничение вспомогательного метода не должно останавливать доставку и опрос.
function limitKey(token: string, method: Method): string {
  const id = botId(token);
  return method === "setMyCommands" || method === "setChatMenuButton" || method === "sendChatAction"
    ? `${id}/${method}`
    : id;
}

export class TelegramApi {
  private readonly limits = new Map<string, number>();

  constructor(
    private readonly fetch: FetchLike,
    private readonly allowed: () => boolean,
    private readonly sleep = defaultSleep,
  ) {}

  retryAt(token: string, method?: Method): number {
    const common = this.limits.get(botId(token)) ?? 0;
    return method ? Math.max(common, this.limits.get(limitKey(token, method)) ?? 0) : common;
  }

  /** getFile и сам GET требуют одной действующей привязки. URL не покидает транспорт. */
  async download(
    token: string,
    fileId: string,
    limit: number,
    signal: AbortSignal,
    allowed: () => boolean,
    expected?: number,
  ): Promise<Uint8Array> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const check = () => {
      if (stop.aborted || !this.allowed() || !allowed()) throw new TelegramError(DOWNLOAD_ERROR);
    };
    try {
      limit = Math.min(limit, INCOMING_LIMIT);
      if (!validId(limit) || !validFileId(fileId) || fileId.length > 512)
        throw new TelegramError(DOWNLOAD_ERROR);
      const size = (value: unknown) => {
        if (value === undefined) return;
        if (!validId(value)) throw new TelegramError(DOWNLOAD_ERROR);
        if (value > limit) throw new TelegramError(SIZE_ERROR);
        if (expected !== undefined && value !== expected) throw new TelegramError(DOWNLOAD_ERROR);
        expected = value;
      };
      size(expected);
      check();
      const data = object(await this.request(token, "getFile", { file_id: fileId }, stop));
      const path = data.file_path;
      if (
        typeof path !== "string" ||
        path.length > 512 ||
        !/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(path)
      )
        throw new TelegramError(DOWNLOAD_ERROR);
      size(data.file_size);
      check();
      const response = await this.fetch(`https://api.telegram.org/file/bot${token}/${path}`, {
        method: "GET",
        redirect: "manual",
        signal: stop,
      });
      if (!response.body) throw new TelegramError(DOWNLOAD_ERROR);
      const reader = response.body.getReader();
      const cancel = () => void reader.cancel().catch(() => {});
      stop.addEventListener("abort", cancel, { once: true });
      try {
        check();
        if (response.status !== 200) throw new TelegramError(DOWNLOAD_ERROR);
        const header = response.headers.get("content-length");
        if (header !== null) size(Number(header));
        // Предел памяти не зависит от числа и размера порций, присланных сервером.
        const bytes = new Uint8Array(expected ?? limit);
        let length = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (length + part.value.byteLength > limit) throw new TelegramError(SIZE_ERROR);
          if (length + part.value.byteLength > bytes.length)
            throw new TelegramError(DOWNLOAD_ERROR);
          bytes.set(part.value, length);
          length += part.value.byteLength;
        }
        check();
        size(length);
        return bytes.subarray(0, length);
      } finally {
        stop.removeEventListener("abort", cancel);
        cancel();
        reader.releaseLock();
      }
    } catch (error) {
      if (error instanceof TelegramError && !error.message.includes(token)) throw error;
      throw new TelegramError(DOWNLOAD_ERROR);
    }
  }

  private pause(token: string, method: Method, seconds: number): void {
    const now = Date.now();
    const key = limitKey(token, method);
    const until = Math.max(this.limits.get(key) ?? 0, now + seconds * 1000);
    for (const [id, end] of this.limits) {
      if (end <= now || this.limits.size >= 64) this.limits.delete(id);
    }
    this.limits.set(key, until);
  }

  async request(
    token: string,
    method: Method,
    body: ObjectData,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (signal.aborted || !this.allowed()) throw new TelegramError("Канал остановлен.", true, true);
    if (Date.now() < this.retryAt(token, method)) throw new TelegramError(RATE_ERROR, false, true);
    let payload: string | FormData;
    try {
      payload = encode(method, body);
    } catch {
      throw new TelegramError("Некорректные параметры запроса к Telegram.", false, true);
    }
    const upload = payload instanceof FormData;
    // Маленьким файлам оставляем минуту, большим документам — до пяти минут.
    const document = payload instanceof FormData ? payload.get("document") : null;
    const timeout = upload
      ? Math.max(60_000, document instanceof Blob ? Math.ceil(document.size / 1024 ** 2) * 6000 : 0)
      : method === "getUpdates"
        ? 40_000
        : 12_000;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let response: Response;
    let data: ObjectData = {};
    try {
      response = await this.fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        redirect: "manual",
        ...(!upload && { headers: { "Content-Type": "application/json" } }),
        body: payload,
        signal: requestSignal,
      });
      const raw = await readBounded(response);
      if (raw && (response.ok || raw.trimStart().startsWith("{"))) data = object(JSON.parse(raw));
    } catch {
      throw new TelegramError(NETWORK_ERROR);
    }
    if (signal.aborted || !this.allowed()) throw new TelegramError("Канал остановлен.", true);
    if (requestSignal.aborted) throw new TelegramError(NETWORK_ERROR);
    if (response.ok && data.ok === true && data.result != null) {
      if (!validResult(method, body, data.result)) throw new TelegramError(NETWORK_ERROR);
      return data.result;
    }
    const code = response.ok ? data.error_code : response.status;
    if (
      code === 400 &&
      data.ok === false &&
      (data.error_code === undefined || data.error_code === 400) &&
      typeof data.description === "string"
    ) {
      // Используем описание только для классификации. В ошибку и журнал оно не попадает.
      const detail = data.description
        .replace(/^Bad Request:\s*/i, "")
        .trim()
        .toLowerCase();
      if (method === "getFile")
        throw new TelegramError(detail.includes("file is too big") ? SIZE_ERROR : DOWNLOAD_ERROR);
      if (/^(?:message thread not found|message_thread_not_found)\.?$/.test(detail))
        throw new TopicUnavailable();
      const edit = method === "editMessageText" || method === "editMessageCaption";
      if (
        edit &&
        (/^message (?:is )?not modified(?:[:.]|$)/.test(detail) ||
          detail === "message_not_modified")
      )
        return true;
      if (
        edit &&
        (/^message (?:to edit not found|can't be edited|can ?not be edited|is too old(?: to be edited)?)(?:[:.]|$)/.test(
          detail,
        ) ||
          detail === "there is no text in the message to edit" ||
          detail === "there is no caption in the message to edit" ||
          detail === "message_id_invalid" ||
          detail === "message_edit_time_expired")
      )
        throw new MenuUnavailable();
    }
    if (code === 409) throw new TelegramError(CONFLICT, true, true);
    if (code === 401 && method === "sendChatAction") this.pause(token, method, 60);
    if (code === 401 || code === 404) throw new TelegramError(TOKEN_ERROR, true, true);
    if (code === 429) {
      const seconds =
        object(data.parameters).retry_after ?? Number(response.headers.get("Retry-After"));
      const wait = validId(seconds) ? Math.min(seconds, 86_400) : 5;
      this.pause(token, method, method === "sendChatAction" ? Math.max(wait, 15) : wait);
      throw new TelegramError(RATE_ERROR, false, true);
    }
    if (
      (typeof code === "number" && code >= 400 && code < 500) ||
      (response.ok && data.ok === false && code === undefined)
    )
      throw new TelegramError(
        "Telegram отклонил запрос. Проверьте доступ бота к чату.",
        method === "getUpdates",
        true,
      );
    throw new TelegramError(NETWORK_ERROR);
  }

  installMenu(
    token: string,
    chatId: number,
    signal: AbortSignal,
    trusted = false,
  ): MenuRegistration {
    // Свой результат для каждого запуска. Поздний ответ не меняет состояние новой привязки.
    const menu: MenuRegistration = { setMyCommands: "pending", setChatMenuButton: "pending" };
    void this.menuRequest(
      menu,
      token,
      "setMyCommands",
      {
        commands: commandsFor(trusted ? "ask" : "limited"),
        scope: { type: "chat", chat_id: chatId },
      },
      signal,
    );
    void this.menuRequest(
      menu,
      token,
      "setChatMenuButton",
      {
        chat_id: chatId,
        menu_button: { type: "commands" },
      },
      signal,
    );
    return menu;
  }

  /** Повторяем только неудавшуюся часть меню. Опрос и ответы от неё не зависят. */
  private async menuRequest(
    menu: MenuRegistration,
    token: string,
    method: MenuMethod,
    body: ObjectData,
    signal: AbortSignal,
  ): Promise<void> {
    for (const pause of MENU_DELAYS) {
      const delay = Math.max(pause, this.retryAt(token, method) - Date.now());
      if (delay > 0) await this.sleep(delay, signal).catch(() => {});
      if (signal.aborted) return;
      try {
        if ((await this.request(token, method, body, signal)) === true) {
          menu[method] = "ready";
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        // При 429 уже задан retry_after. При 401 и других явных отказах пропускаем быстрые повторы.
        if (
          error instanceof TelegramError &&
          error.rejected &&
          this.retryAt(token, method) <= Date.now()
        )
          this.pause(token, method, 300);
      }
      menu[method] = "failed";
    }
  }

  async verify(token: string, signal: AbortSignal, expectedId?: number): Promise<VerifiedBot> {
    if (!validToken(token)) throw new TelegramError(TOKEN_ERROR, true);
    const me = object(await this.request(token, "getMe", {}, signal));
    if (
      !validId(me.id) ||
      me.is_bot !== true ||
      !validName(me.username) ||
      (expectedId !== undefined && me.id !== expectedId)
    )
      throw new TelegramError(TOKEN_ERROR, true);
    const webhook = object(await this.request(token, "getWebhookInfo", {}, signal));
    if (typeof webhook.url !== "string") throw new TelegramError(NETWORK_ERROR);
    if (webhook.url)
      throw new TelegramError("У бота настроен webhook. Выберите отдельного бота.", true);
    return {
      id: me.id,
      bot: me.username,
      token,
      enabled: true,
      hasTopicsEnabled: me.has_topics_enabled === true,
      allowsUsersToCreateTopics: me.allows_users_to_create_topics === true,
      hasTopicSidebar: me.has_topic_sidebar === true,
    };
  }
}

export type TelegramAttachment = {
  kind: "document" | "photo";
  fileId: string;
  name?: string;
  mimeType?: string;
  size?: number;
  albumId?: string;
};

export type Incoming = {
  from: number;
  account: string;
  text: string;
  at: number;
  messageId: number;
  threadId?: number;
  attachment?: TelegramAttachment;
  photo?: true;
  questionReply?: string;
  questionMessage?: number;
  callback?: { id: string; keyboard: "decision" | "confirm" | "menu" | undefined };
};

const navigation =
  /^\/(?:menu|help|tasks|planner|delivery|status|topic|new|projects(?: \d+)?|project (?:#\S+|\d+)|chats(?: [^\s.]+)?|chat \S+)$/;
const projectNavigation =
  /^\/(?:(?:new|topic|download) [a-fA-F0-9]{32}|chats [a-fA-F0-9]{32}\.[1-9]\d*)$/;

/** callback.data может не совпадать с кнопками. Проверяем реальную клавиатуру нашего бота. */
function callbackKeyboard(message: ObjectData, data: string, bot: Bot) {
  const author = object(message.from);
  if (author.id !== bot.id || author.is_bot === false) return;
  const rows = object(message.reply_markup).inline_keyboard;
  if (
    !Array.isArray(rows) ||
    rows.length > 20 ||
    !rows.every((row) => Array.isArray(row) && row.length > 0 && row.length <= 20)
  )
    return;
  const actions = rows.flat().map((button) => object(button).callback_data);
  if (!actions.includes(data)) return;
  if (
    data === "/history" ||
    (data.startsWith("/history ") && historyRequest(data.slice("/history ".length))?.key)
  )
    return "menu";
  if (
    pickPattern.test(data) ||
    navigation.test(data) ||
    /^\/automations(?: (?:[a-f0-9-]{36}|[1-9]\d{0,5}))?$/.test(data) ||
    /^\/(?:access|queue)(?: [a-f0-9]{32})?$/.test(data) ||
    /^\/edit [cx][a-f0-9]{32}$/.test(data) ||
    data === "/agent" ||
    /^\/(?:model|profile|plugins|skills|mcp|agents|tools|branches|fork|usage|context|watch|unwatch)$/.test(
      data,
    ) ||
    /^\/answer [\da-f]{32}\.[1-9]\d?$/.test(data) ||
    /^\/(?:watch|unwatch|status|approve|reject|stop|open) w[\da-f]{32}$/.test(data) ||
    /^\/(?:planner|pause|resume|confirm) [\da-f]{32}$/.test(data) ||
    (/^\/stop [1-9]\d{0,15}$/.test(data) && actions.includes("/tasks telegram")) ||
    /^\/(?:tasks telegram|(?:tasks|planner|pause|resume|confirm) [1-9]\d{0,6})$/.test(data) ||
    projectNavigation.test(data) ||
    /^\/(?:pause|resume) [a-f0-9-]{36}\.\d{1,16}$/.test(data)
  )
    return "menu";
  if (actions.length === 1 && /^\/confirm \S+$/.test(data)) return "confirm";
  const token = /^\/(?:yes|no) (\S+)$/.exec(data)?.[1];
  if (
    token &&
    actions.length <= 2 &&
    actions.every((action) => action === `/yes ${token}` || action === `/no ${token}`)
  )
    return "decision";
}

function attachmentOf(message: ObjectData): TelegramAttachment | null {
  const album = message.media_group_id;
  if (album !== undefined && (typeof album !== "string" || !/^[\w-]{1,128}$/.test(album)))
    return null;
  const photo = message.photo;
  let file = object(message.document);
  if (photo !== undefined) {
    if (message.document || !Array.isArray(photo) || !photo.length || photo.length > 32)
      return null;
    let best = -1;
    for (const item of photo) {
      const size = object(item);
      const area = validId(size.width) && validId(size.height) ? size.width * size.height : 0;
      if (area >= best && validFileId(size.file_id)) {
        file = size;
        best = area;
      }
    }
  }
  const { file_id, file_name, file_size, mime_type } = file;
  if (
    typeof file_id !== "string" ||
    !validFileId(file_id) ||
    file_id.length > 512 ||
    (file_size !== undefined && file_size !== 0 && !validId(file_size))
  )
    return null;
  return {
    kind: photo ? "photo" : "document",
    fileId: file_id,
    ...(typeof file_name === "string" && { name: file_name }),
    ...(typeof mime_type === "string" && mime_type.length < 256 && { mimeType: mime_type }),
    ...(file_size !== undefined && { size: file_size }),
    ...(album !== undefined && { albumId: album }),
  };
}

/** Не принимаем inline, группы, пересылки, редакции и сообщения от имени канала. */
export function privateMessage(update: ObjectData, bot: Bot): Incoming | null {
  const callback = object(update.callback_query);
  const button = update.callback_query !== undefined;
  const message = object(button ? callback.message : update.message);
  const chat = object(message.chat);
  const from = object(button ? callback.from : message.from);
  const threadId = message.message_thread_id;
  if (threadId !== undefined && !validId(threadId)) return null;
  if (message.is_topic_message && threadId === undefined) return null;
  const thread = threadId === undefined ? {} : { threadId };
  if (
    chat.type !== "private" ||
    !validId(from.id) ||
    from.is_bot ||
    chat.id !== from.id ||
    message.sender_chat ||
    message.forward_origin ||
    message.forward_date ||
    message.forward_from ||
    message.forward_from_chat ||
    message.forward_from_message_id ||
    message.forward_signature ||
    message.forward_sender_name ||
    message.is_automatic_forward ||
    message.via_bot ||
    (message.edit_date && (!button || object(message.from).id !== bot.id)) ||
    message.business_connection_id
  )
    return null;

  const account = validName(from.username) ? `@${from.username} · ${from.id}` : String(from.id);
  const messageId = validId(message.message_id) ? message.message_id : 0;
  if (button) {
    if (
      typeof callback.id !== "string" ||
      !callback.id ||
      typeof callback.data !== "string" ||
      !callback.data ||
      Buffer.byteLength(callback.data) > 64 ||
      (bot.owner && messageId <= bot.owner.startMessage) ||
      (message.from && object(message.from).id !== bot.id)
    )
      return null;
    const keyboard = callbackKeyboard(message, callback.data, bot);
    if (Array.isArray(object(message.reply_markup).inline_keyboard)) {
      const rows = object(message.reply_markup).inline_keyboard as unknown[];
      if (
        rows.flat().some((b) => String(object(b).callback_data).startsWith("/pick ")) &&
        (!pickPattern.test(callback.data) || keyboard !== "menu")
      )
        return null;
    }
    // Подменённое нажатие не должно превращаться в текстовую команду.
    if (
      /^\s*\/(?:pick|automations|history|download|topic|access|queue|edit|agent)(?:@|\s|$)/i.test(
        callback.data,
      ) &&
      keyboard !== "menu"
    )
      return null;
    return {
      ...thread,
      ...(Array.isArray(message.photo) && message.photo.length > 0 && { photo: true }),
      from: from.id,
      account,
      messageId,
      text: callback.data,
      at: Date.now(),
      callback: { id: callback.id, keyboard },
    };
  }
  if (!validId(message.date) || !Number.isSafeInteger(message.date * 1000)) return null;
  const media = message.document !== undefined || message.photo !== undefined;
  const attachment = media ? attachmentOf(message) : null;
  if (
    media &&
    (!attachment ||
      !messageId ||
      message.animation ||
      message.text !== undefined ||
      (bot.owner && (from.id !== bot.owner.id || messageId <= bot.owner.startMessage)))
  )
    return null;
  const text = media ? (message.caption ?? "") : message.text;
  if (typeof text !== "string" || (!media && !text.trim()) || text.length > 8192) return null;
  // Даже запоздалый ответ на снятую клавиатуру не должен стать новым заданием.
  const parent = object(message.reply_to_message);
  const rows = object(parent.reply_markup).inline_keyboard;
  const skip =
    Array.isArray(rows) &&
    rows
      .flat()
      .map((b) => object(b).callback_data)
      .find((data) => typeof data === "string" && pickPattern.test(data) && data.endsWith(".skip"));
  const replying = skip || String(parent.text ?? parent.caption ?? "").endsWith(questionHint);
  if (
    replying &&
    (!skip ||
      typeof skip !== "string" ||
      callbackKeyboard(parent, skip, bot) !== "menu" ||
      !validId(parent.message_id) ||
      (bot.owner && parent.message_id <= bot.owner.startMessage) ||
      parent.message_thread_id !== threadId ||
      object(parent.chat).id !== chat.id ||
      parent.forward_origin ||
      media)
  )
    return null;
  return {
    ...thread,
    ...(attachment && { attachment }),
    ...(typeof skip === "string" &&
      validId(parent.message_id) && { questionReply: skip, questionMessage: parent.message_id }),
    from: from.id,
    account,
    messageId,
    text,
    at: message.date * 1000,
  };
}
