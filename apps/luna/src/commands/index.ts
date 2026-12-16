/**
 * Slash-команды, общие для всех поверхностей Luna (порт `PY/luna/commands/__init__.py`).
 * Импорт модуля регистрирует встроенные команды.
 */
import { registerUi } from "./registry.ts";
import "./session.ts";
import "./extensions.ts";
import "./review.ts";
import "./doctor.ts";
import "./model.ts";
import "./agents.ts";
import "./theme.ts";

// Команды клиента (Python `register_ui` в `builtin.py`): в справке и автодополнении, сервер
// их не выполняет (`400 client_command`).
registerUi("/help", "show this help");
registerUi("/sessions", "list past sessions for this directory");
registerUi("/resume", "resume a past session");
registerUi("/background", "run a prompt in the background (/background <prompt>)");
registerUi("/new", "start a fresh conversation thread");
registerUi("/clear", "clear the screen");
// Каждый клиент выходит сам; команда зарегистрирована, чтобы «/e» её находила. Синоним /quit
// работает везде, но в списке его нет (описание /exit говорит «also /quit»).
registerUi("/exit", "leave Luna (also /quit, Ctrl-D)");

export * from "./base.ts";
export * from "./registry.ts";
export * from "./usercmd.ts";
