import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { FAKE_MODEL, type FakeModel, startFakeModel } from "../../apps/desktop/e2e/fake-model.ts";
import type { LunaClient } from "../../packages/client/src/client.ts";
import { AnswerSources } from "../../packages/protocol/src/events.ts";

/** Ловушка для процессов, учитывающих proxy. Прямые соединения проверяет стенд ОС. */
export async function watchOutbound(env: Record<string, string>) {
  let attempts = 0;
  const server = createServer((socket) => {
    attempts++;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const proxy = `http://127.0.0.1:${address.port}`;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"])
    env[key] = env[key.toLowerCase()] = proxy;
  env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost,[::1]";
  return {
    proxy,
    attempts: () => attempts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Только для нового временного каталога. Подготовить до первого server ensure. */
export async function prepareSourceModel(dir: string) {
  mkdirSync(dir, { recursive: true });
  const fake = await startFakeModel();
  try {
    writeFileSync(
      join(dir, "config.toml"),
      [
        "[network]",
        "offline = true",
        "[model]",
        'provider = "fake"',
        `name = "${FAKE_MODEL}"`,
        "[provider.custom.fake]",
        `base_url = "${fake.baseUrl}"`,
        `default_model = "${FAKE_MODEL}"`,
        "",
      ].join("\n"),
      { flag: "wx" },
    );
    return fake;
  } catch (error) {
    await fake.close();
    throw error;
  }
}

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/** Проверяем пакетный сервер, включая повторное разрешение ссылки при выключенной модели. */
export async function smokeSources(client: LunaClient, tmp: string, fake: FakeModel) {
  const project = join(tmp, "D8 sources");
  mkdirSync(project);
  const name = "checkout.log";
  const file = join(project, name);
  const original = `${"ok\r\n".repeat(141)}LUNA_D2_OFFLINE 18%`;
  writeFileSync(file, original);
  const { workdir } = await client.addProject(project);
  const id = await client.createSession(workdir);
  const pack = process.env.LUNA_OCR_TEST_PACK;
  const scan = process.env.LUNA_OCR_TEST_PNG;
  if (pack && scan) {
    const status = await client.ocrStatus();
    assert(!status.enabled && status.pack === "missing");
    const installed = await client.installOcrPack(new Blob([await Bun.file(pack).arrayBuffer()]));
    assert(!installed.enabled && installed.pack === "ready");
    await client.configureOcr({ enabled: true, languages: ["rus", "eng"], save: false });
    const png = new Blob([await Bun.file(scan).arrayBuffer()], { type: "image/png" });
    const bytes = new Uint8Array(await png.arrayBuffer());
    writeFileSync(join(project, "scan.png"), bytes);
    const source = {
      origin: { kind: "project" as const, path: "scan.png" },
      revision: createHash("sha256").update(bytes).digest("hex"),
    };
    const result = await client.recognizeOcrPage(id, source, 1, png);
    assert(result.text.includes("8200"), "OCR не распознал контрольную сумму");
    assert.equal((await client.recognizeOcrPage(id, source, 1, png)).id, result.id);
    await client.clearOcr(id, source);
    assert.equal((await client.ocrPages(id, source)).length, 0);
    assert.equal((await client.removeOcrPack()).pack, "missing");
    console.log("smoke-packaged: OCR OK");
  }
  const evidence: boolean[] = [];
  fake.observe((turn) => evidence.push(turn.contains("LUNA_D2_OFFLINE 18%")));
  const events = await Array.fromAsync(
    client.send(id, `D8-check project ${name}`, { workdir, signal: AbortSignal.timeout(30000) }),
  );
  assert(
    events.some((e) => e.event === "tool_finished" && e.name === "search_documents" && e.ok),
    "Нет успешного поиска",
  );
  const done = events.at(-1);
  assert(done?.event === "turn_done", "Ход не завершён");
  const answer = done.sources?.at(-1);
  assert.equal(answer?.coverage?.checked, 1);
  assert.equal(answer?.citations?.length, 1);
  const citation = answer?.citations?.[0];
  assert(citation && citation.displayName === name);
  const expected = {
    origin: { kind: "project", path: name },
    locator: { kind: "lines", start: 142, end: 142 },
  };
  const current = { status: "current", ...expected, revision: digest(original) };
  assert.deepEqual(evidence, [false, true], "Фрагмент должен появиться только после поиска");
  const calls = fake.requests();
  assert.deepEqual(await client.resolveSource(id, citation.sourceId), current);
  assert.equal(fake.requests(), calls, "Просмотр вызвал модель");
  await fake.close();

  async function savedAnswer() {
    const message = (await client.history(id, workdir)).findLast((m) => m.role === "assistant");
    assert(typeof message?.content === "string" && message.content.includes("18%"));
    const saved = AnswerSources.parse(message).citations;
    assert.deepEqual(saved, [citation]);
    assert(saved?.[0]);
    return saved[0].sourceId;
  }
  const saved = await savedAnswer();
  assert.deepEqual(await client.resolveSource(id, saved), current);
  const changed = original.replace("18%", "12%");
  writeFileSync(file, changed);
  assert.deepEqual(await client.resolveSource(id, await savedAnswer()), {
    status: "changed",
    ...expected,
    revision: digest(changed),
  });
}
