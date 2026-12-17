// Поддельный OpenAI-совместимый сервер модели для e2e: только 127.0.0.1, порт выбирает ОС.
// Отвечает на `GET /v1/models` и `POST /v1/chat/completions` (поток SSE — для агента, JSON —
// для «Проверить подключение»). Никуда в сеть не ходит и ключей не знает.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const FAKE_MODEL = "fake-model";

type Json = Record<string, unknown>;

/** Ход модели: текст или один вызов инструмента. */
type Reply = { text: string } | { tool: string; args: Json };

/** Ворота: запросы ждут, пока тест их не откроет. */
export class Gate {
  private release: (() => void) | null = null;
  private readonly opened: Promise<void>;
  constructor() {
    this.opened = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  wait(): Promise<void> {
    return this.opened;
  }
  open(): void {
    this.release?.();
  }
}

export interface FakeModel {
  /** Адрес для `[provider.custom.fake] base_url`. */
  baseUrl: string;
  /** Сколько запросов к `/chat/completions` идёт сейчас и сколько шло одновременно максимум. */
  inFlight(): number;
  maxInFlight(): number;
  /** Запросы с текстом пользователя, содержащим `marker`, ждут `open()` ворот. */
  hold(marker: string): Gate;
  /** Ответ после результата инструмента ждёт `open()` ворот. */
  holdAfterTool(): Gate;
  /** Запросы с `marker` в тексте пользователя получают ошибку 400 от «сервера модели». */
  failOn(marker: string): void;
  close(): Promise<void>;
}

/** Текст сообщения: строка или массив частей `{type: "text", text}`. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && typeof (part as Json).text === "string"
        ? ((part as Json).text as string)
        : "",
    )
    .join("");
}

function toolNames(body: Json): string[] {
  if (!Array.isArray(body.tools)) return [];
  return body.tools.flatMap((t) => {
    const fn = (t as Json)?.function as Json | undefined;
    return typeof fn?.name === "string" ? [fn.name] : [];
  });
}

/** Длинный ответ с разметкой и блоком кода (снимки экранов). */
export const LONG_MD = [
  "## Структура проекта",
  "",
  "Сайт собран из трёх частей: **страницы**, *стили* и небольшой скрипт сборки.",
  "",
  "1. `index.html` — главная страница с меню и формой обратной связи;",
  "2. `styles/main.css` — общие стили, переменные цвета и сетка;",
  "3. `build.ts` — собирает страницы и сжимает картинки.",
  "",
  "> Перед публикацией стоит проверить ссылки и размеры картинок.",
  "",
  "Пример функции сборки:",
  "",
  "```ts",
  "export async function build(pages: string[]): Promise<void> {",
  "  for (const page of pages) {",
  "    const html = await render(page);",
  '    await write(join("dist", page), minify(html));',
  "  }",
  "}",
  "```",
  "",
  "- Тестов пока нет — могу добавить проверку ссылок.",
  "- В `README.md` нет инструкции по запуску.",
].join("\n");

/** Содержимое нового markdown-файла (карточка подтверждения покажет его как diff). */
const NOTES_MD = [
  "# Заметки по сайту",
  "",
  "- Проверить ссылки в меню",
  "- Сжать картинки на главной",
  "- Добавить инструкцию по запуску",
  "",
].join("\n");

/** Что ответить: проверка — вызов `ping`; «напиши файл X» — `write_file`; иначе — текст. */
function decide(body: Json): Reply {
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
  const last = messages.at(-1);
  const tools = toolNames(body);
  if (tools.includes("ping")) return { tool: "ping", args: {} };
  if (last?.role === "tool") return { text: "Готово: файл записан." };
  const user = [...messages].reverse().find((m) => m.role === "user");
  const said = textOf(user?.content);
  if (said.includes("Собери документы по квартирам")) {
    return {
      text: "Готовы [отчёт](report.txt), [смета](Смета%20ремонта.xlsx), [список](Осмотр.docx), [тарифы](Тарифы.pdf) и [данные](Данные.csv).",
    };
  }
  if (said.includes("D32-start") && tools.includes("task")) {
    return { tool: "task", args: { subagent_type: "researcher", description: "D32-child" } };
  }
  if (said.includes("Опубликуй контрольный отчёт")) {
    const hasImage =
      Array.isArray(user?.content) && user.content.some((part: Json) => part?.type === "image_url");
    if (!said.includes("D2-421") || !hasImage || !tools.includes("publish_file")) {
      return { text: "Отсутствует таблица, изображение или инструмент публикации." };
    }
    return { tool: "publish_file", args: { path: "report.txt" } };
  }
  const file = /напиши файл\s+(\S+)/i.exec(said);
  if (file !== null && tools.includes("write_file")) {
    const content = file[1]?.endsWith(".md") ? NOTES_MD : "привет из e2e\n";
    return { tool: "write_file", args: { file_path: file[1], content } };
  }
  if (/расскажи/i.test(said)) return { text: LONG_MD };
  return { text: `Ответ Luna: ${said.trim().slice(0, 40)}` };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const USAGE = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };

/** Ответ потоком SSE в формате OpenAI Chat Completions. */
function streamReply(res: ServerResponse, reply: Reply): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (chunk: Json) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", model: FAKE_MODEL };
  if ("text" in reply) {
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  } else {
    send({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_e2e_1",
                type: "function",
                function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
              },
            ],
          },
        },
      ],
    });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  }
  send({ ...base, choices: [], usage: USAGE });
  res.end("data: [DONE]\n\n");
}

/** Ответ одним JSON (без `stream`). */
function jsonReply(res: ServerResponse, reply: Reply): void {
  const message =
    "text" in reply
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_e2e_1",
              type: "function",
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
            },
          ],
        };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion",
      model: FAKE_MODEL,
      choices: [
        {
          index: 0,
          message,
          finish_reason: "text" in reply ? "stop" : "tool_calls",
        },
      ],
      usage: USAGE,
    }),
  );
}

export async function startFakeModel(): Promise<FakeModel> {
  let inFlight = 0;
  let maxInFlight = 0;
  const holds = new Map<string, Gate>();
  let afterTool: Gate | null = null;
  const failing = new Set<string>();

  const server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: FAKE_MODEL, object: "model", context_length: 32768 }],
          }),
        );
        return;
      }
      if (req.method !== "POST" || url !== "/v1/chat/completions") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        const body = JSON.parse(await readBody(req)) as Json;
        const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
        const said = messages.map((m) => (m.role === "user" ? textOf(m.content) : "")).join("\n");
        for (const [marker, gate] of holds) {
          if (said.includes(marker)) await gate.wait();
        }
        if (messages.at(-1)?.role === "tool" && afterTool !== null) await afterTool.wait();
        if ([...failing].some((marker) => said.includes(marker))) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "модель не загружена на сервере" } }));
          return;
        }
        const reply = decide(body);
        if (body.stream === true) streamReply(res, reply);
        else jsonReply(res, reply);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      } finally {
        inFlight -= 1;
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    hold(marker) {
      const gate = new Gate();
      holds.set(marker, gate);
      return gate;
    },
    failOn(marker) {
      failing.add(marker);
    },
    holdAfterTool() {
      afterTool = new Gate();
      return afterTool;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const gate of holds.values()) gate.open();
        afterTool?.open();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
