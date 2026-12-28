import { afterEach, beforeEach, expect, test } from "bun:test";
import { type CliDeps, main } from "../src/cli.ts";
import { writeTokenFile } from "../src/server/auth.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const args = ["emit", "--session", "chat", "--name", "Сборка Mac", "--id", "build-42"];
const token = "test-only-token";
const text = "приватный отчёт";
let deps: CliDeps;
let out: string;
let err: string;
let requests: Request[];
let starts: number;

beforeEach(() => {
  const { tmp, env } = makeEnv("cli-emit-");
  out = err = "";
  starts = 0;
  requests = [];
  deps = {
    cwd: tmp,
    env,
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
    connect: async () => {
      starts++;
      throw new Error("unexpected start");
    },
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({ accepted: 2 });
    },
  };
});

afterEach(() => {
  cleanup(deps.cwd);
  expect(starts).toBe(0);
  expect(out + err).not.toContain(token);
  expect(out + err).not.toContain(text);
});

test("emit reads the temporary profile and sends one authenticated local request", async () => {
  writeTokenFile({ pid: process.pid, port: 43210, token }, deps.env);
  expect(await main([...args, "--text", text, "--json"], deps)).toBe(0);
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request?.url).toBe("http://127.0.0.1:43210/sessions/chat/schedules/emit");
  expect(request?.method).toBe("POST");
  expect(request?.headers.get("authorization")).toBe(`Bearer ${token}`);
  expect(request?.redirect).toBe("manual");
  expect(await request?.json()).toEqual({ name: "Сборка Mac", id: "build-42", text });
  expect(out).toBe('{"accepted":2}\n');
  expect(err).toBe("");
});

test("emit allows an empty text and reports zero accepted rules", async () => {
  writeTokenFile({ pid: process.pid, port: 43210, token }, deps.env);
  deps.fetch = async (_, init) => {
    expect(JSON.parse(String(init.body)).text).toBe("");
    return Response.json({ accepted: 0 });
  };
  expect(await main(args, deps)).toBe(0);
  expect(out).toContain("0");
});

test("emit handles a refusal without echoing the server response", async () => {
  writeTokenFile({ pid: process.pid, port: 43210, token }, deps.env);
  deps.fetch = async () => Response.json({ error: token, detail: text }, { status: 401 });
  expect(await main([...args, "--text", text], deps)).toBe(1);
  expect(out).toBe("");
  expect(err).toContain("401");
});

test("emit refuses missing, unauthenticated, remote and mismatched servers", async () => {
  expect(await main(args, deps)).toBe(1);
  for (const server of [
    { url: "http://127.0.0.1:43210", token: "" },
    { url: "https://example.invalid", token },
    { url: "http://example.invalid", token },
    { url: "http://127.0.0.1:43210", token, dbPath: "other.db" },
  ]) {
    deps.liveServer = () => server;
    expect(await main(args, deps)).toBe(1);
  }
  expect(requests).toHaveLength(0);
  expect(out).toBe("");
  expect(err).not.toBe("");
});

test("emit help and invalid input never require a server", async () => {
  expect(await main(["--help"], deps)).toBe(0);
  expect(out).toContain("luna emit --session");
  out = "";
  expect(await main(["emit", "--help"], deps)).toBe(0);
  expect(out).toContain("--id");
  expect(out).toContain("--json");
  expect(await main(args.slice(0, -2), deps)).toBe(2);
  expect(await main([...args, "--text", text, "--unknown"], deps)).toBe(2);
  expect(await main([...args, "--text", text.repeat(400)], deps)).toBe(2);
  expect(requests).toHaveLength(0);
});

test("emit needs a 2xx receipt and never treats a redirect as success", async () => {
  writeTokenFile({ pid: process.pid, port: 43210, token }, deps.env);
  for (const response of [
    Response.json({ accepted: 1 }, { status: 307 }),
    new Response("invalid"),
    new Response(null, { status: 204 }),
    Response.json({ accepted: -1 }),
  ]) {
    err = "";
    deps.fetch = async () => response;
    expect(await main(args, deps)).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("нет подтверждения");
  }
});
