import { randomUUID } from "node:crypto";
import { UserQuestion } from "@luna/protocol";
import { sensitiveText } from "./attachment.ts";
import type { Button } from "./buttons.ts";
import { safeReply } from "./files.ts";
import type { TelegramEvent } from "./telegram.ts";
import type { Delivery } from "./telegram-store.ts";

export const pickPattern = /^\/pick ([a-f0-9]{32})\.(\d{1,8})\.([0-5]|send|skip)$/;
export const questionHint = "Для своего варианта ответьте на это сообщение.";
const stale = "Вопрос уже закрыт или чат изменился. Проверьте /status.";

export type QuestionAnswer = { type: "reject" } | { type: "edit"; args: { answers: string[] } };
interface Origin {
  binding: string;
  threadId?: number | undefined;
  sessionId: string;
  title: string;
  live(): boolean;
  finish(answer: QuestionAnswer): void;
}
interface Keyboard {
  selected: Set<number>;
  version: number;
}
interface Card extends Origin {
  data: UserQuestion;
  current: Keyboard;
  pending?: Keyboard;
  uncertain?: Keyboard;
  expires: number;
}
interface Message {
  text: string;
  buttons?: Button[];
  permitted?: () => boolean;
  onDelivery?: (result: Delivery) => void;
  answered?: boolean;
}

function render(key: string, card: Card, keyboard = card.current): Message {
  const { question, options, multiple } = card.data;
  const { version, selected } = keyboard;
  const prefix = `/pick ${key}.${version}.`;
  const buttons: Button[] = options.map((option, i) => ({
    label: `${multiple ? (selected.has(i) ? "☑ " : "☐ ") : ""}${i + 1}. ${option.replace(/\s+/g, " ").slice(0, 64).toWellFormed()}`,
    data: `${prefix}${i}`,
  }));
  if (multiple && selected.size)
    buttons.push({
      label: `Отправить выбранные · ${selected.size}`,
      data: `${prefix}send`,
      style: "primary",
    });
  buttons.push({ label: "Пропустить", data: `${prefix}skip` });
  const text = [
    `${card.title} · 2 мин`,
    question,
    ...options.map((o, i) => `${i + 1}. ${o}`),
    multiple && options.length ? "Можно отметить несколько." : "",
    questionHint,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text,
    buttons,
    permitted: () =>
      (card.current === keyboard || card.pending === keyboard) &&
      card.expires > Date.now() &&
      card.live(),
  };
}

/** Ответ привязан к вопросу и версии клавиатуры. В этом реестре нет разрешений. */
export class ChannelQuestions {
  private readonly cards = new Map<string, Card>();

  open(origin: Origin, args: Record<string, unknown>, key = randomUUID().replaceAll("-", "")) {
    const parsed = UserQuestion.safeParse(args);
    if (!parsed.success) return;
    const now = Date.now();
    for (const [id, card] of this.cards)
      if (card.expires <= now || !card.live()) this.cards.delete(id);
    if (this.cards.size >= 64) return;
    const card: Card = {
      ...origin,
      data: parsed.data,
      current: { selected: new Set(), version: 0 },
      expires: now + 120000,
    };
    const message = render(key, card);
    if (
      /[\u202a-\u202e\u2066-\u2069]/u.test(message.text) ||
      sensitiveText(message.text) ||
      safeReply(message.text) !== message.text ||
      parsed.data.options.some((o) => sensitiveText(o) || safeReply(o) !== o)
    )
      return;
    this.cards.set(key, card);
    return message;
  }

  delivered(key: string) {
    const card = this.cards.get(key);
    if (card) card.expires = Date.now() + 120000;
  }

  clear(binding?: string) {
    for (const [id, card] of this.cards)
      if (!binding || (card.binding === binding && !card.live())) this.cards.delete(id);
  }

  close(key: string) {
    this.cards.delete(key);
  }

  waiting(event: TelegramEvent, sessionId: string | null | undefined) {
    return [...this.cards.values()].some(
      (card) =>
        card.binding === event.binding &&
        card.threadId === event.threadId &&
        card.sessionId === sessionId &&
        card.expires > Date.now() &&
        card.live(),
    );
  }

  respond(event: TelegramEvent, sessionId: string | null | undefined): Message {
    const reply = event.questionReply;
    const match = pickPattern.exec(reply ?? event.text);
    const key = match?.[1];
    const card = key && this.cards.get(key);
    if (
      !match ||
      !key ||
      !card ||
      card.binding !== event.binding ||
      card.threadId !== event.threadId ||
      card.sessionId !== sessionId ||
      (reply ? event.callback || match[3] !== "skip" : !(event.callback && event.menuMessage)) ||
      event.attachment ||
      card.expires <= Date.now() ||
      !card.live()
    )
      return { text: stale };

    const version = Number(match[2]);
    // Проверенная кнопка или ответ на карточку подтверждает показ даже раньше HTTP-ответа.
    const visible = card.pending ?? card.uncertain;
    if (visible?.version === version) {
      card.current = visible;
      delete card.pending;
      delete card.uncertain;
    }
    if (card.current.version !== version) return { text: stale };
    const action = match[3];
    const skip = !reply && action === "skip";
    const { options, multiple } = card.data;
    const own = reply ? event.text.trim() : "";
    if (reply && (!own || own.length > 4000 || sensitiveText(own)))
      return { text: "Ответьте текстом до 4000 символов без секретных данных." };
    const selected = new Set(card.current.selected);
    if (!reply && !skip && action !== "send") {
      const index = Number(action);
      if (options[index] === undefined) return { text: stale };
      if (!selected.delete(index)) selected.add(index);
      if (multiple) {
        if (card.pending) return { text: "Выбор обновляется. Дождитесь обновления кнопок." };
        const next = { selected, version: (card.uncertain ?? card.current).version + 1 };
        card.pending = next;
        return {
          ...render(key, card, next),
          onDelivery: (result) => {
            if (card.pending !== next) return;
            delete card.pending;
            if (result === "sent") {
              card.current = next;
              delete card.uncertain;
            } else if (result === "unknown") card.uncertain = next;
          },
        };
      }
    }
    if (action === "send" && !multiple) return { text: stale };
    const answers = options.filter((_, i) => selected.has(i));
    if (own && !answers.includes(own)) answers.push(own);
    if (!skip && !answers.length) return { text: stale };
    this.cards.delete(key);
    card.finish(skip ? { type: "reject" } : { type: "edit", args: { answers } });
    return { text: skip ? "Вопрос пропущен." : "Ответ передан.", answered: true };
  }
}
