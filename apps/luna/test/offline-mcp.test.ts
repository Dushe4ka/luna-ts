import { expect, test } from "bun:test";
import { runArgv, toAbsPath } from "@luna/core";
import { runOfflineMcp } from "../src/extensions/offline-mcp.ts";

function rpc(method: string, params = {}, id: string | number = 1) {
  return JSON.stringify({ jsonrpc: "2.0", method, id, params });
}

function call(name: string, args: unknown) {
  return rpc("tools/call", { name, arguments: args });
}

async function exchange(server: string, ...lines: string[]) {
  const script = `import {runOfflineMcp} from "../src/extensions/offline-mcp.ts"; process.exitCode = await runOfflineMcp(${JSON.stringify(server)});`;
  const result = await runArgv([process.execPath, "--no-env-file", "-e", script], {
    env: {},
    cwd: toAbsPath(import.meta.dir),
    timeoutMs: 5000,
    input: lines.join("\n"),
  });
  expect(result.exitCode).toBe(0);
  return result.output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("неизвестный сервер завершается до чтения stdin", async () => {
  expect(await runOfflineMcp("toString")).toBe(2);
});

test("инициализация, уведомление без ответа и изоляция инструментов", async () => {
  const replies = await exchange(
    "luna-stats",
    rpc("initialize", { protocolVersion: "2025-06-18" }, 0),
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    rpc("tools/list"),
    call("ida_inventory", {}),
    rpc("ping", {}, "ok"),
  );
  expect(replies).toHaveLength(4);
  expect(replies[0]).toMatchObject({
    id: 0,
    result: { serverInfo: { name: "luna-stats" }, protocolVersion: "2025-06-18" },
  });
  expect(replies[1].result.tools).toMatchObject([
    {
      name: "stats_summary",
      annotations: { readOnlyHint: true },
      inputSchema: { required: ["text"], additionalProperties: false },
    },
  ]);
  expect(replies[2].error.code).toBe(-32602);
  expect(replies[3]).toEqual({ id: "ok", jsonrpc: "2.0", result: {} });
});

test("Wireshark — BOM, кавычки, многострочное поле и несортированное время", async () => {
  const csv =
    '\uFEFF"No.","Time","Protocol","Length","Info"\r\n1,2,TCP,100,"a,""b""\nc"\r\n2,-0.5,UDP,50,d\n3,1,TCP,60,e\n';
  const [reply] = await exchange("luna-wireshark", call("wireshark_summary", { csv }));
  expect(JSON.parse(reply.result.content[0].text)).toEqual({
    count: 3,
    protocols: { TCP: 2, UDP: 1 },
    totalBytes: 210,
    minBytes: 50,
    maxBytes: 100,
    meanBytes: 70,
    durationSeconds: 2.5,
  });
});

test("IDA — границы интервалов и отсутствие исходных данных в ответах", async () => {
  const invoke = (csv: string) => call("ida_inventory", { csv });
  const [reply, ...errors] = await exchange(
    "luna-ida",
    invoke('Size,Name\n63,"secret,a"\n0x40,\n255,  \n256,b\n1023,c\n1024,d'),
    invoke("Name,Size,Address\nsecret,1,0xdead"),
    invoke("Name,Size\nsecret,0xZZ"),
  );
  expect(JSON.parse(reply.result.content[0].text)).toEqual({
    count: 6,
    named: 4,
    unnamed: 2,
    namedFraction: 4 / 6,
    sizeHistogram: { "0-63": 1, "64-255": 2, "256-1023": 2, "1024+": 1 },
  });
  expect(errors.map((x) => x.result.isError)).toEqual([true, true]);
  expect(JSON.stringify([reply, ...errors])).not.toMatch(/secret|dead/);
});

test("числовой ряд — смешанные разделители, медиана, компенсация потери точности", async () => {
  const replies = await exchange(
    "luna-stats",
    ...["4; 1, 3\n2", "1e20 1 -1e20", "-3"].map((text) => call("stats_summary", { text })),
  );
  const [even, odd, single] = replies.map((x) => JSON.parse(x.result.content[0].text));
  expect(even).toEqual({
    count: 4,
    sum: 10,
    min: 1,
    max: 4,
    mean: 2.5,
    median: 2.5,
    populationStdDev: Math.sqrt(1.25),
  });
  expect(odd).toMatchObject({ sum: 1, median: 1 });
  expect(single).toMatchObject({ median: -3, populationStdDev: 0 });
});

test("ошибки CSV не превращаются в частичную статистику", async () => {
  const bad = [
    "Time,Length\n1,1",
    ...["1,,1", "1,TCP,-1", "1,TCP,1.5", "NaN,TCP,2", '1,"TCP,2', "1,TCP,3,4"].map(
      (row) => `Time,Protocol,Length\n0,TCP,1\n${row}`,
    ),
  ];
  const replies = await exchange(
    "luna-wireshark",
    ...bad.map((csv) => call("wireshark_summary", { csv })),
  );
  expect(replies.map((x) => x.result.isError)).toEqual(bad.map(() => true));
});

test("валидация аргументов и лимиты, восстановление после длинной строки", async () => {
  const invalid = [
    { text: "1", path: "x" },
    { text: [1] },
    ...["", "1,,2", "1e101", "0xff", "1 ".repeat(10001), "1".repeat(250001)].map((text) => ({
      text,
    })),
  ];
  const [parse, overflow, ...rest] = await exchange(
    "luna-stats",
    "{",
    "x".repeat(1600001),
    ...invalid.map((args) => call("stats_summary", args)),
    rpc("ping"),
  );
  expect(parse.error.code).toBe(-32700);
  expect(overflow.error.code).toBe(-32600);
  expect(rest.pop().result).toEqual({});
  expect(rest.map((x) => x.result.isError)).toEqual(invalid.map(() => true));
});
