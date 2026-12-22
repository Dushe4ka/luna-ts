import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import type { FakeProvider } from "@luna/core";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let isolated: ReturnType<typeof makeEnv>;
let app: ReturnType<typeof makeApp>;
let client: LunaClient;
let workdir: string;
let id: string;
let duringBuild: (() => void) | undefined;
const providers = new Map<string, FakeProvider>();

beforeEach(async () => {
  isolated = makeEnv();
  workdir = join(isolated.tmp, "проект");
  mkdirSync(workdir);
  providers.clear();
  duringBuild = undefined;
  app = makeApp(isolated.env, {
    providers,
    wrap(provider) {
      duringBuild?.();
      return provider;
    },
  });
  client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  id = await client.createSession(workdir);
});

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(isolated.tmp);
});

const conflict = { status: 409, code: "profile_conflict" };

test("старое окно не отправляет /btw новому профилю и не меняет план", async () => {
  const card = (await client.profiles(id)).cards.find((c) => c.record.ref.id === "analyst");
  if (!card) throw new Error("Нет аналитика");
  const {
    record: { ref, revision },
    reviewId,
  } = card;
  await client.applyProfile(id, { ref, revision, reviewId }, null);
  await expect(client.runCommand(id, "/btw вопрос", workdir, null)).rejects.toMatchObject(conflict);
  await expect(client.runCommand(id, "/plan on", workdir, "old")).rejects.toMatchObject(conflict);
  expect(providers.size).toBe(0);
  expect((await client.state(id, workdir)).plan).toBe(false);

  const rt = await app.state.runtimes.get(id, workdir);
  await rt.lock.run(async () => {
    expect((await client.runCommand(id, "/btw вопрос", workdir, reviewId)).text).toBe("ok");
  });
  expect(providers.get(id)?.requests).toHaveLength(1);
  expect((await client.runCommand(id, "/plan on", workdir)).effects.plan).toBe(true);
});

test("/btw сверяет привязку после асинхронной сборки до запроса модели", async () => {
  const card = (await client.profiles(id)).cards[0];
  if (!card) throw new Error("Нет основного профиля");
  duringBuild = () => {
    app.state.log.setMeta(id, {
      leadProfile: { version: 1, record: card.record, reviewId: card.reviewId },
    });
  };
  await expect(client.runCommand(id, "/btw вопрос", workdir, null)).rejects.toMatchObject(conflict);
  expect(providers.get(id)?.requests).toHaveLength(0);
});

test("явный null допускает чат без привязки, повреждённый снимок блокирует команду", async () => {
  expect((await client.runCommand(id, "/plan on", workdir, null)).effects.plan).toBe(true);
  app.state.log.setMeta(id, { leadProfile: {} });
  await expect(client.runCommand(id, "/btw вопрос", workdir, null)).rejects.toMatchObject({
    status: 409,
    code: "profile_blocked",
  });
  expect(providers.size).toBe(0);
});
