import { expect, test } from "bun:test";
import { consumeProbe, probeMcp } from "../src/extensions/probe.ts";

test("connection test returns bounded metadata, never invokes tools or starts OAuth implicitly", async () => {
  const ctx = { env: {}, root: null, sessionId: "test" };
  let calls = 0;
  const input = {
    scope: "user" as const,
    url: "https://example.test/mcp",
    oauth: true,
    name: "notes",
  };
  const execute = async () => {
    calls++;
    return {
      status: "connected" as const,
      tools: [
        { name: "search", spec: { parameters: {} } },
        { name: "read", spec: { parameters: {} } },
      ],
    };
  };
  const out = await probeMcp(ctx, input, { mode: "online" }, AbortSignal.timeout(2000), execute);
  expect(out.tools).toEqual(["search", "read"]);
  expect(calls).toBe(1);
  expect(() =>
    consumeProbe(ctx, { ...input, url: "https://other.test/mcp" }, out.probeId),
  ).toThrow();
  expect(consumeProbe(ctx, input, out.probeId).fingerprint).toBe(out.fingerprint ?? "missing");
  expect(() => consumeProbe(ctx, input, out.probeId)).toThrow();
  await expect(
    probeMcp(ctx, input, { mode: "local" }, AbortSignal.timeout(2000), execute),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});
