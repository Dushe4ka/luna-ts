import type { ChannelChange, ChannelControl, ChannelStatus } from "@luna/protocol";
import type { Choice, translate } from "./wizard.ts";

/** Один выбор и одинаковое предупреждение в мастере и в /channels. */
export function controlOptions(t: ReturnType<typeof translate>) {
  const labels = {
    session: t("Как в Luna", "Same as Luna"),
    limited: t("Ограниченный", "Limited"),
    ask: t("Прежний режим с подтверждением", "Legacy mode with confirmation"),
    full: t("Прежний режим без подтверждения", "Legacy mode without confirmation"),
  };
  const automatic = t("Возможны правки без подтверждения.", "Edits may run without confirmation.");
  const hints = {
    session: t(
      "Действует уровень доступа чата.\nИзменить его можно с телефона командой /access.",
      "Chat access applies.\nChange it from your phone with /access.",
    ),
    limited: t("Переписка и файлы. Правки с подтверждением.", "Chat and files. Confirm each edit."),
  };
  const scope = t(
    "Только личный чат с ботом. Действуют ограничения проектов. Подключение и доступ к проектам меняются только на компьютере.",
    "Private bot chat only. Project limits apply. Change the connection and project permissions on this computer only.",
  );
  const warning = t(
    "Задачи Telegram остановятся. Очередь очистится, кнопки устареют. Темы отвяжутся от чатов. Проверьте расписания.",
    "Telegram tasks stop. The queue clears and old buttons expire. Topics unlink from chats. Check schedules.",
  );
  const rows: Choice[] = [
    ["session", labels.session],
    ["limited", labels.limited],
  ];
  return {
    labels,
    picker: (current: ChannelStatus["control"]) => ({
      title: t("Подключение Telegram", "Telegram connection"),
      hint: [
        current === "ask" || current === "full"
          ? `${t("Сейчас", "Current")} · ${labels[current]}`
          : "",
        `${labels.session} · ${hints.session}`,
        `${labels.limited} · ${hints.limited}`,
      ]
        .filter(Boolean)
        .join("\n"),
      rows,
      focus: current === "limited" ? "limited" : "session",
    }),
    review: (mode: keyof typeof hints) =>
      [mode === "session" ? `${hints.session} ${automatic}` : hints.limited, scope, warning].join(
        "\n",
      ),
    allScope: (control: ChannelControl | undefined) =>
      [
        t(
          "Все текущие и будущие доверенные проекты\nи все чаты Luna, включая «Личное» на компьютере.\nИстория по запросу.",
          "All current and future trusted projects and all\nLuna chats, including Personal on this computer.\nHistory on request.",
        ),
        control === "session"
          ? `${labels.session} · ${hints.session}\n${automatic}`
          : control === "full"
            ? automatic
            : t("Каждая правка с подтверждением.", "Each edit needs confirmation."),
        t("Личный чат бота доступен в обоих режимах.", "The bot chat is available in both modes."),
      ].join("\n"),
  };
}

export function controlChange(status: ChannelStatus, mode: string | null) {
  if (
    !status.binding ||
    !status.control ||
    status.control === mode ||
    (mode !== "limited" && mode !== "session")
  )
    return null;
  return { action: "control", binding: status.binding, control: mode } as const;
}

export function accessUnchanged(previous: ChannelStatus, current: ChannelStatus) {
  return (
    current.state === "connected" &&
    current.revision === previous.revision &&
    current.binding === previous.binding &&
    current.account === previous.account &&
    current.control === previous.control &&
    current.projectMode === previous.projectMode &&
    JSON.stringify(current.projects) === JSON.stringify(previous.projects)
  );
}

export function controlConfirmed(
  change: Extract<ChannelChange, { action: "control" }>,
  status: ChannelStatus,
) {
  return (
    status.state === "connected" &&
    status.binding === change.binding &&
    status.control === change.control
  );
}
