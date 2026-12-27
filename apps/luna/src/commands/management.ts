/** Локальные команды терминала. Общий список команд клиентов остаётся совместим с D9. */
import type { CommandInfo } from "@luna/protocol";
import { ACCESS_HELP, ACCESS_LIST } from "../access.ts";

export const MANAGEMENT = {
  "/channels": "Telegram · привязка и права проектов",
  "/projects": "выбрать проект, добавить или отозвать доверие",
  "/profiles": "выбрать ведущего чата",
  "/settings": "модели, подключения, сеть и лимиты",
  "/network": "изменить режим сети",
  "/service": "проверить службу и работу после выхода из SSH",
  "/tasks": "открыть задачу или остановить выполнение",
  "/stop": "остановить выбранную задачу",
  "/approvals": "открыть чаты, ожидающие решения",
  "/planner": "расписания, напоминания и журнал запусков",
} as const;
export type ManagementName = keyof typeof MANAGEMENT;

const EN: Record<ManagementName, string> = {
  "/channels": "Telegram pairing and project permissions",
  "/projects": "switch projects or manage trusted folders",
  "/profiles": "select the chat profile",
  "/settings": "models, connections, network and limits",
  "/network": "change network mode",
  "/service": "check the background service and SSH persistence",
  "/tasks": "open or stop a task",
  "/stop": "stop a selected task",
  "/approvals": "review pending approvals",
  "/planner": "schedules, reminders and run history",
};

export function isManagement(name: string): name is ManagementName {
  return Object.hasOwn(MANAGEMENT, name);
}

export function taskCommand(name: string): boolean {
  return name === "/tasks" || name === "/approvals" || name === "/stop";
}

/** Запрещаем также вставку аргументов через табуляцию, новую строку и Ctrl+G. */
export function channelLine(line: string): boolean {
  return /^\s*(?:\/background\s+)*\/channels(?:\s|$)/iu.test(line);
}

const RU: Record<string, string> = {
  "/help": "справка по командам",
  "/tools": "инструменты агента",
  "/agents": "исполнители и фоновая работа",
  "/subagents": "автопрофили · distill, history, undo, disable, enable",
  "/sessions": "сессии проекта",
  "/resume": "продолжить сессию",
  "/usage": "токены и стоимость сессии",
  "/compact": "сжать историю диалога",
  "/diff": "изменения файлов за сессию",
  "/undo": "отменить последний ход и правки",
  "/redo": "повторить отменённый ход",
  "/rewind": "отменить несколько ходов (/rewind 3)",
  "/export": "сохранить диалог · md, html или json",
  "/btw": "спросить вне истории",
  "/steer": "уточнить задачу во время работы",
  "/fork": "продолжить в копии диалога",
  "/background": "запустить задачу в фоне",
  "/add": "закрепить файлы в контексте",
  "/drop": "открепить файлы",
  "/context": "закреплённые файлы",
  "/verify": "запустить проверку проекта",
  "/diagnose": "запустить диагностику проекта",
  "/init": "создать или обновить AGENTS.md",
  "/model": "выбрать модель или ввести ID",
  "/provider": "выбрать провайдера",
  "/reload": "применить текущие настройки",
  "/theme": "выбрать тему",
  "/new": "начать новый чат",
  "/commands": "пользовательские команды и совпадения имён",
  "/plan": "режим плана без правок и запуска команд",
  "/access": `доступ к чату · ${ACCESS_LIST}`,
  "/clear": "очистить экран",
  "/exit": "выйти из Luna (также /quit)",
};

/** Один набор для справки и подсказок, включая старый сервер и запасной список. */
export function terminalCommands(
  commands: readonly CommandInfo[],
  channels: boolean,
  russian: boolean,
): CommandInfo[] {
  const result = commands
    .filter((c) => !isManagement(c.name))
    .map((c) => {
      if (russian) return { ...c, help: RU[c.name] ?? c.help };
      return c.name === "/access" ? { ...c, help: ACCESS_HELP } : c;
    });
  for (const [name, help] of Object.entries(russian ? MANAGEMENT : EN)) {
    if (name !== "/channels" || channels) result.push({ name, help, kind: "ui" });
  }
  return result;
}
