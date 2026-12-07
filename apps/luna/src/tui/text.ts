/**
 * Литеральный вывод данных в TUI (Review Focus 4): текст команд, вывода инструментов и
 * уведомлений показывается как есть, без интерпретации. Разметки в `<text>` OpenTUI нет, но
 * ESC-последовательности и управляющие символы ушли бы в терминал — их вырезаем.
 */

const ESC = "\\u001b";
const BEL = "\\u0007";
/** Однобайтовые C1-формы CSI, OSC и ST. */
const CSI = "\\u009b";
const OSC = "\\u009d";
const ST = "\\u009c";

/**
 * ESC-последовательности целиком: CSI (`ESC [ … финал`, C1 `\x9b … финал`), OSC
 * (`ESC ]` или C1 `\x9d` … `BEL | ESC \ | \x9c`), DCS/SOS/PM/APC (`ESC P|X|^|_ … ESC \`) и
 * двухсимвольные `ESC x`. Оборванные в конце строки CSI/OSC (без финального байта или
 * терминатора) вырезаются до конца; одинокий ESC — тоже.
 */
const ESCAPE_RE = new RegExp(
  [
    `(?:${ESC}\\[|${CSI})[0-?]*[ -/]*(?:[@-~]|$)`,
    `(?:${ESC}\\]|${OSC})[^${BEL}${ESC}${ST}]*(?:${BEL}|${ESC}\\\\|${ST})?`,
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
