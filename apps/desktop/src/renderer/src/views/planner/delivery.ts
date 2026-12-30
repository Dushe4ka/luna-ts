import type {
  ChannelStatus,
  ScheduleDelivery,
  ScheduledTask,
  ScheduleRun,
  TelegramDeliveryStatus,
} from "@luna/protocol";
import { accessLabel } from "../../lib/access.ts";

export const destinations = {
  local: "Чат Luna",
  telegram: "Telegram",
  both: "Чат Luna и Telegram",
  journal: "Только журнал",
} satisfies Record<ScheduleDelivery, string>;

export type Recipient = "all" | ScheduleDelivery;

export function external(delivery?: ScheduleDelivery) {
  return delivery === "telegram" || delivery === "both";
}

export function local(delivery?: ScheduleDelivery) {
  return !delivery || delivery === "local" || delivery === "both";
}

export function telegramAccount(
  task: ScheduledTask | undefined,
  channel: ChannelStatus | undefined,
) {
  if (
    task &&
    external(task.delivery) &&
    !task.deliveryIssue &&
    channel?.state === "connected" &&
    channel.binding &&
    task.binding?.id === channel.binding
  )
    return channel.account;
}

export function scheduleProfile(profile: string, visible: boolean) {
  return !visible && profile === "Telegram" ? "Внешний канал" : profile;
}

export function scheduleAccess(access: string, visible: boolean) {
  if (access === "telegram") return visible ? "Права Telegram" : "Ограниченный доступ";
  return accessLabel(access);
}

export function recipientLabel(delivery: ScheduleDelivery | null | undefined, visible: boolean) {
  if (delivery === null) return "Получатель неизвестен";
  if (!visible && external(delivery)) {
    return delivery === "both" ? "Чат Luna · Внешний канал недоступен" : "Внешний канал недоступен";
  }
  return destinations[delivery ?? "local"];
}

export function matchesRecipient(filter: Recipient, delivery: ScheduleDelivery | null = "local") {
  return (
    filter === "all" ||
    delivery === filter ||
    (delivery === "both" && (filter === "telegram" || filter === "local"))
  );
}

// У запуска свой снимок. Позднейшая правка или удаление задачи его не меняет.
export function runDelivery({ deliveries }: ScheduleRun): ScheduleDelivery | null {
  if (!deliveries) return "local"; // D9 до появления маршрутов
  if (deliveries.telegram) return deliveries.local ? "both" : "telegram";
  if (deliveries.journal) return "journal";
  return deliveries.local ? "local" : null;
}

const results: Record<TelegramDeliveryStatus, string> = {
  pending: "ожидает отправки",
  sending: "отправляется",
  sent: "отправлено",
  failed: "ошибка отправки",
  unknown: "доставка не подтверждена",
  revoked: "доступ отозван",
  skipped: "пропущено",
};

export function deliveryReport({ deliveries }: ScheduleRun, visible: boolean) {
  if (!deliveries) return "";
  const { local, journal, telegram } = deliveries;
  return [
    local && `Чат Luna · ${results[local]}`,
    journal && `Журнал · ${results[journal]}`,
    telegram && `${visible ? "Telegram" : "Внешний канал"} · ${results[telegram]}`,
  ]
    .filter(Boolean)
    .join(" / ");
}
