/**
 * Пробник отрисовки панелей (только для тестов): вызывается с именем панели при каждом её
 * рендере. Так тест проверяет, что дельта стриминга перерисовывает только ленту, а не
 * сайдбар, баннер или строку статуса.
 */
import { createContext, useContext } from "react";

/** Имена панелей под пробником. */
export type PanelName = "shell" | "sidebar" | "banner" | "status" | "input" | "footer";

export const PanelRenderProbe = createContext<((name: PanelName) => void) | null>(null);

/** Отметить рендер панели `name` (без пробника — ничего). */
export function usePanelProbe(name: PanelName): void {
  useContext(PanelRenderProbe)?.(name);
}
