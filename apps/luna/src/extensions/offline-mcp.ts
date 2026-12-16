/** Встроенные MCP-серверы. Единственные каналы ввода и вывода — stdin и stdout. */
import { once } from "node:events";

const MAX_TEXT = 250_000;
const MAX_COUNT = 10_000;
const MAX_LINE = 1_600_000;

type Json = Record<string, unknown>;
interface Tool {
  name: string;
  description: string;
  key: string;
  format: string;
  summarize: (text: string) => Json;
}

const tools = new Map<string, Tool>([
  [
    "luna-wireshark",
    {
      name: "wireshark_summary",
      description:
        "Сводка Wireshark по пакетам и протоколам, размерам в байтах и длительности в секундах.",
      key: "csv",
      format:
        "CSV через запятую с заголовками Time (секунды, точка), Protocol (до 64 символов, до 256 протоколов), Length (байты, 0…4294967295). До 64 столбцов, лишние игнорируются.",
      summarize: packets,
    },
  ],
  [
    "luna-ida",
    {
      name: "ida_inventory",
      description:
        "Инвентаризация функций IDA Pro. Только количество, заполненность имён и гистограмма размеров в байтах.",
      key: "csv",
      format:
        "CSV через запятую, только колонки Name (может быть пустым) и Size (байты, 0…4294967295, десятичное или hex с 0x). Адреса и код не передавайте.",
      summarize: inventory,
    },
  ],
  [
    "luna-stats",
    {
      name: "stats_summary",
      description:
        "Количество, сумма, минимум, максимум, среднее, медиана и стандартное отклонение генеральной совокупности.",
      key: "text",
      format:
        "Десятичные числа с точкой, допустима экспонента, модуль до 1e100. Разделители — пробельные символы, запятая или точка с запятой.",
      summarize: stats,
    },
  ],
]);

/** Разбираем по одной записи, включая переводы строк и удвоенные кавычки внутри полей. */
function* csv(text: string, columns: string[], exact = false) {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  field.lastIndex = text.startsWith("\uFEFF") ? 1 : 0;
  let width = 0;
  let indices: number[] = [];
  let count = 0;
  while (field.lastIndex < text.length) {
    const row: string[] = [];
    let comma: boolean;
    do {
      const match = field.exec(text);
      if (!match || row.length >= 64) throw new Error("Некорректный CSV или больше 64 столбцов.");
      row.push((match[1]?.replaceAll('""', '"') ?? match[2] ?? "").trim());
      comma = match[3] === ",";
    } while (comma);
    if (row.length === 1 && !row[0]) continue;
    if (!width) {
      width = row.length;
      const header = row.map((name) => name.toLowerCase());
      indices = columns.map((name) => header.indexOf(name));
      if (
        (exact && width !== columns.length) ||
        indices.includes(-1) ||
        new Set(header).size !== width
      ) {
        throw new Error(`Проверьте заголовки CSV: ${columns.join(", ")}.`);
      }
      continue;
    }
    if (++count > MAX_COUNT) throw new Error(`Допустимо до ${MAX_COUNT} записей.`);
    if (row.length !== width) throw new Error(`Запись ${count}: неверное число полей.`);
    yield indices.map((i) => row[i] ?? "");
  }
  if (!count) throw new Error("Нужны заголовок и данные CSV.");
}

function decimal(value: string): number {
  const n = Number(value);
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !(Math.abs(n) <= 1e100)) {
    throw new Error("Ожидается десятичное число по модулю до 1e100.");
  }
  return n;
}

function bytes(value: string, hex = false): number {
  if (
    (!/^\d+$/.test(value) && !(hex && /^0x[\da-f]+$/i.test(value))) ||
    Number(value) > 0xffffffff
  ) {
    throw new Error("Размер должен быть целым числом байтов от 0 до 4294967295.");
  }
  return Number(value);
}

function packets(text: string): Json {
  let count = 0,
    totalBytes = 0,
    minBytes = Infinity,
    maxBytes = 0;
  let start = Infinity,
    end = -Infinity;
  const protocols = new Map<string, number>();
  for (const [time = "", protocol = "", length = ""] of csv(text, ["time", "protocol", "length"])) {
    if (!protocol || protocol.length > 64 || /[\r\n]/.test(protocol))
      throw new Error("Проверьте Protocol.");
    protocols.set(protocol, (protocols.get(protocol) ?? 0) + 1);
    if (protocols.size > 256) throw new Error("Допустимо до 256 протоколов.");
    const t = decimal(time);
    const size = bytes(length);
    start = Math.min(start, t);
    end = Math.max(end, t);
    minBytes = Math.min(minBytes, size);
    maxBytes = Math.max(maxBytes, size);
    totalBytes += size;
    count++;
  }
  return {
    count,
    protocols: Object.fromEntries(protocols),
    totalBytes,
    minBytes,
    maxBytes,
    meanBytes: totalBytes / count,
    durationSeconds: end - start,
  };
}

function inventory(text: string): Json {
  let count = 0,
    named = 0;
  const sizeHistogram = { "0-63": 0, "64-255": 0, "256-1023": 0, "1024+": 0 };
  for (const [name, value = ""] of csv(text, ["name", "size"], true)) {
    const n = bytes(value, true);
    sizeHistogram[n < 64 ? "0-63" : n < 256 ? "64-255" : n < 1024 ? "256-1023" : "1024+"]++;
    count++;
    if (name) named++;
  }
  return { count, named, unnamed: count - named, namedFraction: named / count, sizeHistogram };
}

function stats(text: string): Json {
  const tokens = text.trim().split(/\s*[,;]\s*|\s+/, MAX_COUNT + 1);
  const count = tokens.length;
  if (count > MAX_COUNT) throw new Error(`Допустимо до ${MAX_COUNT} чисел.`);
  const values = tokens.map(decimal);
  // Компенсация Ноймайера при сложении чисел разного порядка.
  let total = 0,
    correction = 0;
  for (const x of values) {
    const next = total + x;
    correction += Math.abs(total) >= Math.abs(x) ? total - next + x : x - next + total;
    total = next;
  }
  const sum = total + correction;
  const mean = sum / count;
  const variance = values.reduce((acc, x) => acc + (x - mean) ** 2, 0) / count;
  values.sort((a, b) => a - b);
  const middle = Math.floor(count / 2);
  const median =
    count % 2 ? values[middle] : ((values[middle - 1] ?? 0) + (values[middle] ?? 0)) / 2;
  return {
    count,
    sum,
    min: values[0],
    max: values.at(-1),
    mean,
    median,
    populationStdDev: Math.sqrt(variance),
  };
}

function object(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function handle(line: string, server: string, tool: Tool) {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return failure(null, -32700, "Некорректный JSON.");
  }
  if (!object(msg) || msg.jsonrpc !== "2.0")
    return failure(null, -32600, "Ожидается JSON-RPC 2.0.");
  const { id, method, params = {} } = msg;
  if (method === undefined && ("result" in msg || "error" in msg)) return;
  if (
    typeof method !== "string" ||
    (id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id))
  ) {
    return failure(null, -32600, "Некорректный запрос.");
  }
  if (id === undefined) return;
  if (!object(params)) return failure(id, -32602, "Ожидается объект params.");
  const reply = (result: Json) => ({ jsonrpc: "2.0", id, result });
  const { name, description, key, format } = tool;
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion:
          typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: [
          {
            name,
            description,
            annotations: { readOnlyHint: true, openWorldHint: false },
            inputSchema: {
              type: "object",
              required: [key],
              additionalProperties: false,
              properties: {
                [key]: {
                  type: "string",
                  minLength: 1,
                  maxLength: MAX_TEXT,
                  description: `${format} Передайте сам текст, до ${MAX_TEXT} единиц UTF-16 и ${MAX_COUNT} записей.`,
                },
              },
            },
          },
        ],
      });
    case "tools/call": {
      if (params.name !== name) return failure(id, -32602, "Неизвестный инструмент.");
      const args = params.arguments;
      try {
        const input = object(args) && Object.keys(args).length === 1 && args[key];
        if (typeof input !== "string" || input.length > MAX_TEXT || !input.trim()) {
          throw new Error(`Нужен только ${key}: непустой текст до ${MAX_TEXT} единиц UTF-16.`);
        }
        const summary = tool.summarize(input);
        return reply({ content: [{ type: "text", text: JSON.stringify(summary) }] });
      } catch (err) {
        return reply({
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Ошибка данных." }],
        });
      }
    }
    default:
      return failure(id, -32601, "Неизвестный метод.");
  }
}

export async function runOfflineMcp(id: string): Promise<number> {
  const tool = tools.get(id);
  if (!tool) return 2;
  const decoder = new TextDecoder();
  let line = "";
  let overflow = false;
  const flush = async () => {
    const response = overflow
      ? failure(null, -32600, "Слишком длинный запрос.")
      : line.trim() && handle(line, id, tool);
    line = "";
    overflow = false;
    if (response && !process.stdout.write(`${JSON.stringify(response)}\n`))
      await once(process.stdout, "drain");
  };
  for await (const chunk of process.stdin) {
    const parts = decoder.decode(chunk as Uint8Array, { stream: true }).split("\n");
    for (const [i, part] of parts.entries()) {
      if (i) await flush();
      if (line.length + part.length > MAX_LINE) overflow = true;
      if (!overflow) line += part;
    }
  }
  line += decoder.decode();
  await flush();
  return 0;
}
