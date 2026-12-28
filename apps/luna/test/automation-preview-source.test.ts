import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

test("preview selects only a trigger of the reviewed draft without changing live data", async () => {
  const { tmp, env } = makeEnv("preview-source-");
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  try {
    const baseUrl = "http://local";
    const client = new LunaClient({
      baseUrl,
      token: "t",
      fetch: async (url, init) => app.fetch(new Request(url, init)),
    });
    const session = await client.createSession(tmp);
    const api = client.automations(session);
    const draft = await api.createDraft({
      title: "Два источника",
      requestId: "create",
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      content: AutomationVersion.parse({
        schemaVersion: 1,
        settings: {},
        permissions: [],
        dependencies: [],
        graph: {
          nodes: [
            ...["first", "second"].map((nodeId) => ({
              nodeId,
              type: "manual",
              version: 1,
              config: {},
              inputs: {},
            })),
            {
              nodeId: "message",
              type: "notify",
              version: 1,
              config: { target: "chat", text: "Проба" },
              inputs: {},
            },
          ],
          edges: [
            { from: { nodeId: "second", port: "out" }, to: { nodeId: "message", port: "in" } },
          ],
        },
      }),
    });
    const { draftId, automationId } = draft;
    const review = {
      automationId,
      baseVersion: 0,
      expectedDraftRevision: draft.revision,
      expectedRevision: draft.definitionRevision,
    };
    const before = await api.details(automationId);
    const post = async (verb: string, fields: Record<string, unknown>) =>
      app.fetch(
        new Request(`${baseUrl}/sessions/${session}/automations/drafts/${draftId}/${verb}`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
          body: JSON.stringify({ ...review, ...fields }),
        }),
      );
    expect(await api.preview(draftId, { ...review, source: "second" })).toMatchObject({
      executedSteps: 2,
      simulatedSteps: 1,
    });
    expect(await api.preview(draftId, { ...review, source: "first" })).toMatchObject({
      executedSteps: 1,
      simulatedSteps: 0,
    });
    for (const fields of [
      {},
      { source: "message" },
      { source: "foreign" },
      { source: 1 },
      { source: "" },
      { source: "first", read: {} },
    ]) {
      expect((await post("preview", fields)).status).toBe(422);
    }
    expect((await post("preview", { source: "first", expectedDraftRevision: 0 })).status).toBe(409);
    expect((await post("validate", { source: "first" })).status).toBe(422);
    expect(
      (await post("publish", { source: "first", confirmed: true, requestId: "publish" })).status,
    ).toBe(422);
    const selected = { ...review, source: "first" };
    const invalid = { code: "invalid_automation" };
    await expect(api.validate(draftId, selected)).rejects.toMatchObject(invalid);
    await expect(
      api.publish(draftId, { ...selected, confirmed: true, requestId: "p" }),
    ).rejects.toMatchObject(invalid);
    await expect(api.preview(draftId, { ...review, source: "" })).rejects.toMatchObject(invalid);
    expect(await api.details(automationId)).toEqual(before);
    expect(await api.runs(automationId)).toEqual([]);
    expect(
      app.state.log.automationStore((db) =>
        db.query("SELECT payload FROM events WHERE type='luna_notice'").all(),
      ),
    ).toEqual([]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
