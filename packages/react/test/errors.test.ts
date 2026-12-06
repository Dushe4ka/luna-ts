import { describe, expect, test } from "bun:test";
import { ServerError } from "@luna/client";
import { readable } from "../src/index.ts";

describe("readable (перенос luna/tui/errors.py)", () => {
  test("известный код ошибки — русский текст", () => {
    expect(readable(new ServerError("HTTP 409: session_busy"))).toBe(
      "Дождитесь окончания ответа, затем повторите.",
    );
    expect(readable(new ServerError("HTTP 403: workdir_not_trusted"))).toBe(
      "Папка не отмечена как доверенная. Перезапустите luna в ней и подтвердите доверие.",
    );
    expect(readable(new ServerError("HTTP 400:  bad_key \n"))).toBe(
      "Ключ содержит недопустимые символы: только печатные ASCII без пробелов.",
    );
  });

  test("неизвестный HTTP-ответ — статус и деталь", () => {
    expect(readable(new ServerError("HTTP 500: boom\nстрока 2"))).toBe(
      "Сервер Luna ответил 500: boom\nстрока 2",
    );
  });

  test("сбой транспорта переводится, хвост сохраняется", () => {
    expect(readable(new ServerError("cannot reach the Luna server: ConnectError"))).toBe(
      "Нет связи с сервером Luna: ConnectError",
    );
    expect(readable(new ServerError("connection to the Luna server dropped: TypeError"))).toBe(
      "Связь с сервером Luna прервалась: TypeError",
    );
    expect(readable(new ServerError("connection to the Luna server dropped"))).toBe(
      "Связь с сервером Luna прервалась",
    );
  });

  test("прочее — как есть", () => {
    expect(readable(new ServerError("the Luna client is closed"))).toBe(
      "the Luna client is closed",
    );
    expect(readable("просто строка")).toBe("просто строка");
  });
});
