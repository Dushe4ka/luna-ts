import { expect, test } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AutomationsClient, LunaClient } from "@luna/client";
import { PathLocks, toAbsPath, Workspace } from "@luna/core";
import { AutomationVersion, type AutomationVersionRef } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { runLocal } from "../src/server/automation/local.ts";
import { readMail } from "../src/server/automation/mail.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { version } from "../src/server/events/files-workspace.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

async function publish(
  sdk: AutomationsClient,
  type: "webhook" | "form",
  previous?: AutomationVersionRef,
) {
  const content = AutomationVersion.parse({
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [
        {
          nodeId: "in",
          type,
          version: 1,
          config: type === "form" ? { fields: "id,amount" } : {},
          inputs: {},
        },
        {
          nodeId: "store",
          type: "records",
          version: 1,
          config: { table: "Заявки", operation: "upsert" },
          inputs: {
            key: { kind: "field", nodeId: "in", field: "id" },
            value: { kind: "field", nodeId: "in", field: "amount" },
          },
        },
      ],
      edges: [{ from: { nodeId: "in" }, to: { nodeId: "store" } }],
    },
  });
  const draft = await sdk.createDraft({
    title: type,
    content,
    ...(previous && { automationId: previous.automationId }),
    expectedRevision: previous?.revision ?? 0,
    baseVersion: previous?.version ?? 0,
    expectedDraftRevision: 0,
    requestId: crypto.randomUUID(),
  });
  const ref = await sdk.publish(draft.draftId, {
    ...reviewOf(draft),
    confirmed: true,
    requestId: crypto.randomUUID(),
  });
  const id = draft.automationId;
  const link = (action: "status" | "rotate" | "revoke") =>
    sdk.intake(id, "in", ref.version, action);
  const { url } = await link("rotate");
  if (!url || new URL(url).hostname !== "127.0.0.1") throw Error("expected_loopback");
  return { id, url, link, ref };
}

test("Устаревший отзыв возвращает 409 и сохраняет рабочий адрес новой версии", async () => {
  const { tmp, env } = makeEnv("intake-version-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" });
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const { sessionId } = await client.automationScope({ kind: "project", workdir: tmp });
    const sdk = client.automations(sessionId);
    const first = await publish(sdk, "form");
    const second = await publish(sdk, "form", first.ref);
    expect(second.ref.version).toBe(2);
    await expect(first.link("revoke")).rejects.toMatchObject({ status: 409 });
    expect((await second.link("status")).enabled).toBe(true);
    expect((await fetch(first.url)).status).toBe(404);
    expect((await fetch(second.url)).status).toBe(200);
    expect((await second.link("revoke")).enabled).toBe(false);
    expect((await second.link("revoke")).enabled).toBe(false);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("Вебхук и форма в одной области: отзыв одного адреса, восстановление второго и дедупликация после рестарта", async () => {
  const { tmp, env } = makeEnv("intake-records-");
  const local = { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" };
  let app = makeApp(local);
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const { sessionId } = await client.automationScope({ kind: "project", workdir: tmp });
    const sdk = client.automations(sessionId);
    const table = "Заявки";
    const hook = await publish(sdk, "webhook");
    const form = await publish(sdk, "form");
    const post = () =>
      fetch(hook.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "Z", amount: 0 }),
      });
    expect((await post()).status).toBe(202);
    const waitForRun = (id: string) =>
      until(() => app.state.automations?.execution.history(sessionId, id)[0]?.status === "ok");
    await waitForRun(hook.id);
    const read = () => sdk.table({ operation: "list", table });
    const page = await read();
    expect(page.rows).toMatchObject([{ key: "Z", value: 0 }]);
    const response = await fetch(form.url);
    expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
    const html = await response.text();
    const submissionId = html.match(/name="submissionId" value="([^"]+)"/)?.[1];
    if (!submissionId) throw Error("missing_submission_id");
    const submit = (origin = new URL(form.url).origin) =>
      fetch(form.url, {
        method: "POST",
        headers: { Origin: origin },
        body: new URLSearchParams({ submissionId, id: "Z", amount: "42" }),
      });
    expect((await submit("null")).status).toBe(404);
    expect((await submit()).status).toBe(200);
    await waitForRun(form.id);
    const edited = await read();
    expect(edited.rows).toMatchObject([{ key: "Z", value: "42" }]);
    await form.link("revoke");
    expect((await submit()).status).toBe(404);
    await shutdown(app);
    app = makeApp(local);
    expect((await hook.link("status")).enabled).toBe(true);
    expect((await form.link("status")).enabled).toBe(false);
    expect((await submit()).status).toBe(404);
    expect((await post()).status).toBe(200);
    expect(await read()).toEqual(edited);
    expect(await sdk.runs(hook.id)).toHaveLength(1);
    expect(await sdk.runs(form.id)).toHaveLength(1);
    await hook.link("revoke");
    await shutdown(app);
    app = makeApp(local);
    expect((await hook.link("status")).enabled).toBe(false);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("План разрешает просмотр, но блокирует запись и удаление строк из чата", async () => {
  const { tmp, env } = makeEnv("records-plan-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" });
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const rt = await app.state.runtimes.get("orders", toAbsPath(tmp));
    const api = client.automations(rt.id);
    const table = "Заявки",
      key = "A";
    const page = await api.table({
      operation: "upsert",
      table,
      key,
      value: false,
      expectedRevision: null,
    });
    const expectedRevision = page.rows[0]?.revision;
    if (!expectedRevision) throw Error("missing_row");
    rt.state.plan = true;
    await expect(
      api.table({ operation: "upsert", table, key, value: true, expectedRevision }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      api.table({ operation: "delete", table, key, expectedRevision }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await api.table({ operation: "get", table, key })).toEqual(page);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("Шаг чтения .eml возвращает тело и заголовок и повторно проверяет версию файла", async () => {
  const { tmp } = makeEnv("local-mail-");
  try {
    const path = "letter.EML";
    const file = join(tmp, path);
    const body = Buffer.from("Подтверждаю заказ").toString("base64");
    writeFileSync(
      file,
      [
        "Subject: =?UTF-8?Q?Order_42?=",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        body,
      ].join("\r\n"),
    );
    const expectedVersion = version(path, statSync(file));
    const read = () =>
      runLocal(
        {
          node: { type: "read", nodeId: "mail", config: { path, expectedVersion } },
          input: { id: "a", fields: {} },
          inputs: {},
        },
        {
          workspace: new Workspace(tmp),
          locks: new PathLocks(),
          signal: new AbortController().signal,
        },
      );
    expect(await read()).toMatchObject({
      status: "succeeded",
      result: { text: "Подтверждаю заказ", subject: "Order 42" },
    });
    writeFileSync(file, "Subject: Other\r\n\r\nNew message");
    expect(await read()).toMatchObject({ status: "failed", failure: { code: "version_conflict" } });
  } finally {
    cleanup(tmp);
  }
});

test("Запись до открытия чата после рестарта учитывает сохранённый режим плана", async () => {
  const { tmp, env } = makeEnv("records-reload-");
  const local = { ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" };
  let app = makeApp(local);
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const session = await app.state.runtimes.get("orders", toAbsPath(tmp));
    session.setPlan(true);
    await shutdown(app);
    app = makeApp(local);
    expect(app.state.runtimes.store.load(session.id, tmp).plan).toBe(true);
    expect(app.state.runtimes.peek(session.id)).toBeNull();
    const api = client.automations(session.id);
    await expect(
      api.table({
        operation: "upsert",
        table: "Заказы",
        key: "X",
        value: 1,
        expectedRevision: null,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await api.table({ operation: "list", table: "Заказы" })).rows).toEqual([]);
    expect(app.state.runtimes.peek(session.id)).toBeNull();
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("Граница MIME внутри строки не обрезает текст письма", () => {
  const message = [
    "Subject: Order",
    "Content-Type: multipart/mixed; boundary=ABC",
    "",
    "--ABC",
    "Content-Type: text/plain",
    "",
    "Total 10--ABC discount 5",
    "--ABC--",
  ].join("\r\n");
  expect(readMail(Buffer.from(message)).text).toBe("Total 10--ABC discount 5");
});

test("MIME различает полные строки границ, их префиксы и текст после закрытия", () => {
  const text = ["--a.b+suffix", "--a.b+-- ещё текст", "--axb+", "конец"];
  const message = [
    'Content-Type: multipart/mixed; boundary="a.b+"',
    "",
    "вступление --a.b+",
    "--a.b+ \t",
    "Content-Type: text/plain; charset=utf-8",
    "",
    ...text,
    "--a.b+--\t",
    "послесловие",
  ].join("\n");
  expect(readMail(Buffer.from(message)).text).toBe(text.join("\n"));
});
