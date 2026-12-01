import { expect, test } from "bun:test";
import { parseSse, type SseMessage } from "@luna/protocol";

function streamOf(...pieces: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(typeof p === "string" ? enc.encode(p) : p);
      controller.close();
    },
  });
}

async function parse(...pieces: Array<string | Uint8Array>): Promise<SseMessage[]> {
  const out: SseMessage[] = [];
  for await (const m of parseSse(streamOf(...pieces))) out.push(m);
  return out;
}

test("an empty stream yields nothing", async () => {
  expect(await parse()).toEqual([]);
  expect(await parse("")).toEqual([]);
});

test("LF, CRLF and CR all end lines", async () => {
  expect(await parse("data: a\n\ndata: b\r\n\r\ndata: c\r\r")).toEqual([
    { event: "message", data: "a" },
    { event: "message", data: "b" },
    { event: "message", data: "c" },
  ]);
});

test("comments are ignored and event names are kept", async () => {
  expect(await parse(": ping\n\n: keepalive\nevent: x\ndata: 1\n\n")).toEqual([
    { event: "x", data: "1" },
  ]);
});

test("multi-line data is joined with newlines", async () => {
  expect(await parse("data: one\ndata: two\ndata:three\n\n")).toEqual([
    { event: "message", data: "one\ntwo\nthree" },
  ]);
});

test("frames split across chunks, including CR|LF and a UTF-8 character", async () => {
  const bytes = new TextEncoder().encode("data: привет\r\n\r\n");
  const pieces = Array.from(bytes, (b) => Uint8Array.of(b));
  expect(await parse(...pieces)).toEqual([{ event: "message", data: "привет" }]);
  expect(await parse("da", 'ta: {"a"', ":1}\r", "\n", "\r", "\n")).toEqual([
    { event: "message", data: '{"a":1}' },
  ]);
});

test("a complete last line without a trailing newline is not lost", async () => {
  expect(await parse('data: {"event":"cancelled"}')).toEqual([
    { event: "message", data: '{"event":"cancelled"}' },
  ]);
  expect(await parse("data: a\n\ndata: b")).toEqual([
    { event: "message", data: "a" },
    { event: "message", data: "b" },
  ]);
});

test("a line cut mid-way reaches the consumer as is, not as a clean end", async () => {
  expect(await parse('data: {"event":"turn_done","us')).toEqual([
    { event: "message", data: '{"event":"turn_done","us' },
  ]);
});

test("a trailing comment or a lone CR adds nothing", async () => {
  expect(await parse("data: a\n\n: bye")).toEqual([{ event: "message", data: "a" }]);
  expect(await parse("data: a\n\n\r")).toEqual([{ event: "message", data: "a" }]);
});
