import {
  type BackgroundSettings,
  IPC,
  isBackgroundPatch,
  type LunaBridge,
} from "../shared/bridge.ts";

/** В окно передаются только два метода, без доступа к произвольным каналам IPC. */
export function backgroundBridge(
  ipc: { invoke(channel: string, ...args: unknown[]): Promise<BackgroundSettings> },
  hasUserActivation: () => boolean,
): Required<Pick<LunaBridge, "backgroundGet" | "backgroundSet">> {
  return {
    async backgroundGet(...args: unknown[]) {
      if (args.length !== 0) throw new Error("Чтение настроек не принимает аргументов");
      return ipc.invoke(IPC.backgroundGet);
    },
    async backgroundSet(...args: unknown[]) {
      const [patch] = args;
      if (args.length !== 1 || !isBackgroundPatch(patch) || !hasUserActivation())
        throw new Error("Действие недоступно");
      return ipc.invoke(IPC.backgroundSet, patch);
    },
  };
}
