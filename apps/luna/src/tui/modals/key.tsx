/**
 * Ввод API-ключа с маской (перенос `PY/luna/tui/key_modal.py`; вид — `KeyModal` в
 * `PY/luna/tui/luna.tcss`), открывается по эффекту `need_key` команды.
 *
 * Безопасность: ключ не рендерится (в поле — только `•` по числу символов), не логируется и
 * не попадает в состояние React — он лежит в `ref` лишь до отправки. На Enter ключ сразу
 * забирается из поля и уходит в `save` (`LunaClient.setKey`); поле очищается до ответа сервера.
 * Ошибка сервера — строкой в модалке (модалка не закрывается, ключ вставляют заново), Esc —
 * отмена.
 *
 * Поле своё, а не `<input>` OpenTUI: у того нет режима пароля, и текст ключа жил бы в буфере
 * отрисовки.
 */
import { ServerError } from "@luna/client";
import { readable } from "@luna/react";
import type { KeyEvent, PasteEvent } from "@opentui/core";
import { type ReactNode, useRef, useState } from "react";
import { STRIPE_CHARS } from "../blocks.tsx";
import { literal } from "../text.ts";
import { useTheme } from "../theme.ts";
import { WordWrapText } from "../wrap.tsx";
import { useModalKeys } from "./layer.tsx";

/** Тексты — дословно Python. */
export const KEY_EMPTY = "Ключ пустой — вставьте ключ или нажмите Esc.";
export const KEY_FAILED = "Не удалось сохранить ключ. Попробуйте ещё раз или нажмите Esc.";
export const KEY_HINT = "Enter сохранить · Esc отмена";

/** Символ маски (как у Textual `Input(password=True)`). */
const MASK = "•";

/** Управляющие символы: такие клавиши в ключ не попадают. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: отсекаем именно управляющие символы
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** Чего не хватает: провайдер и где хранится ключ (эффект `need_key`). */
export interface KeyNeed {
  provider: string;
  env_var?: string;
  path?: string;
  hint?: string;
}

/** Модалка ключа; `onDone(true)` — ключ сохранён, `onDone(false)` — отмена. */
export function KeyModal(props: {
  need: KeyNeed;
  /** Локальная привязка бота. Ни путь к API-ключу, ни детали ошибки сервера не показываем. */
  telegram?: boolean;
  save(key: string): Promise<void>;
  onDone(saved: boolean): void;
}): ReactNode {
  const { color } = useTheme();
  const { need } = props;
  // ключ — только в ref; в состоянии — лишь длина для маски
  const typed = useRef("");
  const saving = useRef(false);
  // модалка уже ответила (`onDone`): поздний ответ `save` после Esc ничего не делает
  const closed = useRef(false);
  const [length, setLength] = useState(0);
  const [error, setError] = useState("");

  const set = (value: string): void => {
    typed.current = value;
    setLength(Array.from(value).length);
  };

  const done = (saved: boolean): void => {
    if (closed.current) return;
    closed.current = true;
    props.onDone(saved);
  };

  const submit = async (): Promise<void> => {
    if (saving.current || closed.current) return;
    const key = typed.current.trim();
    set("");
    if (key === "") {
      setError(props.telegram ? "Вставьте токен или нажмите Esc." : KEY_EMPTY);
      return;
    }
    if (props.telegram && key.length > 256) {
      setError("Слишком длинный токен. Скопируйте только токен бота.");
      return;
    }
    saving.current = true;
    setError("");
    try {
      await props.save(key);
    } catch (err) {
      if (closed.current) return;
      // текст чужой ошибки мог бы содержать ключ — показываем только ответы сервера
      setError(
        props.telegram
          ? "Не удалось подключить бота. Проверьте токен и webhook."
          : err instanceof ServerError
            ? readable(err)
            : KEY_FAILED,
      );
      return;
    } finally {
      saving.current = false;
    }
    done(true);
  };

  const onKey = (key: KeyEvent): void => {
    key.preventDefault();
    if (key.name === "escape") {
      set("");
      done(false);
      return;
    }
    if (saving.current || closed.current) return;
    if (key.name === "return" || key.name === "kpenter") {
      void submit();
      return;
    }
    if (key.name === "backspace") {
      set(Array.from(typed.current).slice(0, -1).join(""));
      return;
    }
    if (key.ctrl || key.meta) return;
    const text = key.sequence;
    if (text !== "" && !CONTROL_RE.test(text)) set(typed.current + text);
  };

  const onPaste = (event: PasteEvent): void => {
    event.preventDefault();
    if (saving.current || closed.current) return;
    const text = new TextDecoder().decode(event.bytes).replace(/[\r\n]/g, "");
    set(typed.current + text.replace(new RegExp(CONTROL_RE.source, "g"), ""));
  };

  useModalKeys(onKey, onPaste);

  return (
    <box
      id="key-modal"
      border={["left"]}
      customBorderChars={STRIPE_CHARS}
      borderColor={color.primary}
      backgroundColor={color.panel}
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      width={props.telegram ? "88%" : "60%"}
      maxHeight={props.telegram ? "95%" : "70%"}
    >
      <box paddingBottom={1} flexShrink={0}>
        <text fg={color.text}>
          <strong>
            {props.telegram ? "Telegram · токен бота" : literal(`Ключ для ${need.provider}`)}
          </strong>
        </text>
      </box>
      {/* путь и ссылка не рвутся посреди слова (B5) */}
      <WordWrapText
        fg={color.muted}
        text={
          props.telegram
            ? "Создайте личного бота через @BotFather → /newbot. Вставьте токен только в это поле."
            : literal(
                `${need.env_var || "API-ключ"} · хранится в ` +
                  `${need.path || "~/.config/luna/credentials.toml"}, права 0600`,
              )
        }
      />
      {need.hint ? <WordWrapText fg={color.muted} text={literal(need.hint)} /> : null}
      <box
        border
        borderStyle="rounded"
        borderColor={color.primary}
        paddingLeft={2}
        paddingRight={2}
        marginTop={1}
        height={3}
        flexShrink={0}
        overflow="hidden"
      >
        {length > 0 ? (
          <text fg={color.text} wrapMode="none">
            {MASK.repeat(length)}
          </text>
        ) : (
          <text fg={color.muted} wrapMode="none">
            {props.telegram ? "вставьте токен" : "вставьте ключ"}
          </text>
        )}
      </box>
      {error !== "" ? <WordWrapText fg={color.err} text={literal(error)} /> : null}
      <box paddingTop={1} flexShrink={0}>
        <text fg={color.muted}>{saving.current ? "Проверяем…" : KEY_HINT}</text>
      </box>
    </box>
  );
}
