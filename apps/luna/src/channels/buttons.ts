export type Button = {
  label: string;
  data: string;
  style?: "primary" | "success" | "danger";
  row?: "browse" | "actions" | "paging";
};

type InlineButton = Pick<Button, "style"> & {
  text: string;
  callback_data: string;
};

/** Собираем пары после фильтрации кнопок в шлюзе. Без группы кнопка занимает весь ряд. */
export function inlineKeyboard(buttons: Button[]): InlineButton[][] {
  const rows: InlineButton[][] = [];
  for (const [i, { label, data, style, row }] of buttons.entries()) {
    const button = { text: label, callback_data: data, ...(style && { style }) };
    const last = rows.at(-1);
    if (row && row === buttons[i - 1]?.row && last?.length === 1) last.push(button);
    else rows.push([button]);
  }
  return rows;
}
