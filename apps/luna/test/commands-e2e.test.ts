/**
 * Сквозной сценарий фазы 4b: `LunaClient` против настоящего сервера в процессе (`FakeProvider`,
 * временные HOME / XDG, без сети): `/plan` блокирует запись, `/undo` откатывает мутирующий ход,
 * `/export md` пишет расшифровку, `/provider` просит ключ (`need_key`), ключ уходит через
 * `setKey` (не командой), и переключение проходит.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider } from "@luna/core";
import { bypassProxyForLocal } from "../src/noproxy.ts";
import { cleanup, type Env, makeApp, makeEnv, serve } from "./support/server.ts";

// `fetch` Bun отправил бы запросы на 127.0.0.1 через `HTTP_PROXY` (вместе с токеном).
const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
beforeAll(() => bypassProxyForLocal(process.env));
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let tmp: string;
let env: Env;
let project: string;
let close: (() => Promise<void>) | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("команды-e2e-"));
  tmp = realpathSync.native(tmp);
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  try {
    await close?.();
  } finally {
    close = null;
    cleanup(tmp);
  }
});

const write = (id: string) =>
  FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, id);

async function drain(stream: AsyncIterable<{ event: string }>): Promise<string[]> {
  const names: string[] = [];
  for await (const event of stream) names.push(event.event);
  return names;
}

test("/plan, /undo, /export, /provider with need_key and setKey, over LunaClient", async () => {
  // yolo проекта: запись без вопросов (план всё равно её запрещает)
  writeFileSync(join(project, ".luna.toml"), "[agent]\nyolo = true\n");
  const app = makeApp(env, {
    default: [
      write("c1"), // ход 1: план включён — запись отклоняется
      FakeProvider.text("плану нельзя"),
      write("c2"), // ход 2: план выключен — запись проходит
      FakeProvider.text("записал"),
    ],
  });
  const served = serve(app);
  const client = new LunaClient({ baseUrl: served.base, token: "t" });
  close = async () => {
    try {
      await client.close();
    } finally {
      await served.close();
    }
  };

  const sid = await client.createSession(project);

  // /plan on → ход с попыткой записи отклонён
  expect((await client.runCommand(sid, "/plan on", project)).effects).toEqual({ plan: true });
  const planned = await drain(client.send(sid, "write", { workdir: project }));
  expect(planned.at(-1)).toBe("turn_done");
  expect(existsSync(join(project, "a.txt"))).toBe(false);

  // /plan off → мутирующий ход, затем /undo (с подтверждением) откатывает файл
  expect((await client.runCommand(sid, "/plan off", project)).effects).toEqual({ plan: false });
  expect((await drain(client.send(sid, "write", { workdir: project }))).at(-1)).toBe("turn_done");
  expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("x");
  const asked = await client.runCommand(sid, "/undo", project);
  expect(asked.confirm).not.toBeNull();
  const undone = await client.runCommand(sid, asked.confirm?.resubmit as string, project);
  expect(undone.notices[0]?.level).toBe("info");
  expect(existsSync(join(project, "a.txt"))).toBe(false);

  // /export md → файл расшифровки в проекте
  const exported = await client.runCommand(sid, "/export md out.md", project);
  expect(exported.effects).toEqual({ path: "out.md" });
  expect(existsSync(join(project, "out.md"))).toBe(true);

  // /provider openai без ключа → need_key, переключения нет, ключ в ответе не светится
  const needed = await client.runCommand(sid, "/provider openai", project);
  const need = needed.effects.need_key as Record<string, unknown>;
  expect(need.provider).toBe("openai");
  expect(need.env_var).toBe("OPENAI_API_KEY");
  expect((await client.state(sid, project)).provider).not.toBe("openai");

  // ключ — только через setKey; затем та же команда переключает
  expect(await client.setKey("openai", "sk-e2e-test-key", project)).toEqual({
    ok: true,
    provider: "openai",
  });
  const switched = await client.runCommand(sid, "/provider openai", project);
  expect(switched.effects.provider).toBe("openai");
  expect(switched.effects.need_key).toBeUndefined();
  expect((await client.state(sid, project)).provider).toBe("openai");
  expect(JSON.stringify(switched)).not.toContain("sk-e2e-test-key");
});
