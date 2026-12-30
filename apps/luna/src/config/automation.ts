/** Отсутствие настройки включает D9.4. Неизвестное явное значение закрывает доступ. */
export function automationsEnabled(env: Record<string, string | undefined>): boolean {
  const flag = env.LUNA_AUTOMATIONS_V1;
  return flag === undefined || flag === "1";
}
