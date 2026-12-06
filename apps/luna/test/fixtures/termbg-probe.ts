/**
 * Подпроцесс для теста `queryOsc11` под настоящим pty: один запрос через адаптер
 * `process.stdin`/`process.stdout`, затем строка `RESULT <json>` и естественный выход.
 */
import { queryOsc11 } from "../../src/ui/termbg.ts";

const reply = await queryOsc11({ timeoutMs: Number(process.argv[2] ?? "300") });
process.stdout.write(
  `\r\nRESULT ${JSON.stringify({ reply, flowing: process.stdin.readableFlowing })}\r\n`,
);
