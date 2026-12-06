/**
 * Литеральный вывод данных в TUI (Review Focus 4): текст команд, вывода инструментов и
 * уведомлений показывается как есть, без интерпретации. Разметки в `<text>` OpenTUI нет, но
 * ESC-последовательности и управляющие символы ушли бы в терминал — их вырезаем.
 */

const ESC = "\\u001b";
const BEL = "\\u0007";

/**
 * ESC-последовательности целиком: CSI (`ESC [ … финал`), OSC (`ESC ] … BEL | ESC \`),
 * DCS/SOS/PM/APC (`ESC P|X|^|_ … ESC \`) и двухсимвольные `ESC x`; одинокий ESC в конце тоже.
 */
const ESCAPE_RE = new RegExp(
  [
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?`,
    `${ESC}[PX^_][^${ESC}]*(?:${ESC}\\\\)?`,
    `${ESC}[ -~]?`,
  ].join("|"),
  "g",
);

/** Управляющие символы C0 (кроме `\t` и `\n`), DEL и C1. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: вырезаем именно управляющие символы
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Убрать ESC-последовательности и управляющие символы, кроме `\n` и `\t`. */
export function literal(text: string): string {
  return text.replace(ESCAPE_RE, "").replace(CONTROL_RE, "");
}
