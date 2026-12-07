import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv, toAbsPath } from "@luna/core";
import { bypassProxyFor, bypassProxyForLocal } from "../src/noproxy.ts";

test("local hosts are appended to both variables, existing entries kept", () => {
  const env: Record<string, string | undefined> = {
    NO_PROXY: "corp.example, localhost",
    no_proxy: "intra.example",
  };
  bypassProxyForLocal(env);
  const want = "corp.example,localhost,intra.example,127.0.0.1,::1,[::1]";
  expect(env.NO_PROXY).toBe(want);
  expect(env.no_proxy).toBe(want);
  bypassProxyForLocal(env); // повторный вызов ничего не дублирует
  expect(env.NO_PROXY).toBe(want);
});

test("an empty environment gets just the local hosts", () => {
  const env: Record<string, string | undefined> = {};
  bypassProxyForLocal(env);
  expect(env).toEqual({
    NO_PROXY: "127.0.0.1,localhost,::1,[::1]",
    no_proxy: "127.0.0.1,localhost,::1,[::1]",
  });
});

// Отдельный процесс: прокси задан в окружении с самого старта, как у пользователя.
test("with HTTP_PROXY set, fetch to 127.0.0.1 and localhost goes direct", async () => {
  const hits: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      hits.push(req.url);
      return new Response("proxy");
    },
  });
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("target") });
  const dir = mkdtempSync(join(tmpdir(), "noproxy-"));
  try {
    const script = join(dir, "probe.ts");
    const module = JSON.stringify(join(import.meta.dir, "..", "src", "noproxy.ts"));
    writeFileSync(
      script,
      `import { bypassProxyFor, bypassProxyForLocal } from ${module};
const get = async (host: string) => (await fetch(\`http://\${host}:${target.port}/\`)).text();
const before = await get("127.0.0.1");
bypassProxyForLocal(process.env);
console.log(JSON.stringify([before, await get("127.0.0.1"), await get("localhost")]));
`,
    );
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const result = await runArgv([process.execPath, script], {
      cwd: toAbsPath(dir),
      timeoutMs: 20_000,
      env: { PATH: process.env.PATH, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl },
    });
    // без обхода `fetch` Bun уходит в прокси даже на 127.0.0.1 — исходная проблема
    expect(JSON.parse(result.output)).toEqual(["proxy", "target", "target"]);
    expect(hits).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await proxy.stop(true);
    await target.stop(true);
  }
});

test("bypassProxyFor: частный хост добавляется без повторов, нелокальный — никогда", () => {
  const env: Record<string, string | undefined> = { NO_PROXY: "corp.example" };
  bypassProxyFor("http://10.0.0.7:8000/v1", env);
  bypassProxyFor("http://10.0.0.7:9000/v1", env);
  bypassProxyFor("https://api.openai.com/v1", env);
  bypassProxyFor("not a url", env);
  expect(env.NO_PROXY).toBe("corp.example,10.0.0.7");
  expect(env.no_proxy).toBe("corp.example,10.0.0.7");
});
