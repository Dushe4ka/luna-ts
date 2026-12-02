/**
 * Внутреннее управление ходом сессии: только `Agent.run` начинает и заканчивает ход.
 * Модуль не реэкспортируется из `@luna/core`, поэтому сервер или клиент не может
 * закончить живой ход или снять чужое ожидание подтверждения.
 *
 * @internal
 */

/** `session[BEGIN_TURN]()`: сигнал отмены нового хода; занятая сессия — `LunaError`. */
export const BEGIN_TURN: unique symbol = Symbol("luna.session.beginTurn");
/** `session[END_TURN]()`: ход закончен, ожидающие подтверждения снимаются. */
export const END_TURN: unique symbol = Symbol("luna.session.endTurn");
/** `session[WITHDRAW](callId)`: снять ожидание подтверждения (ход отменён во время него). */
export const WITHDRAW: unique symbol = Symbol("luna.session.withdraw");
