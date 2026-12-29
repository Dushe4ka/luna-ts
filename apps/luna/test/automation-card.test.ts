import { expect, test } from "bun:test";
import { FakeProvider, Session, toAbsPath } from "@luna/core";
import { AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const first = { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} };
const proposal = {
  title: "Проверка",
  summary: "По кнопке показать уведомление.",
  content: {
    schemaVersion: 1,
    settings: {},
    permissions: [],
    dependencies: [],
    graph: {
      nodes: [first, { ...first, nodeId: "alert", type: "notify", config: { text: "Готово" } }],
      edges: [{ from: { nodeId: "start" }, to: { nodeId: "alert" } }],
    },
  },
};
for (const enabled of [true, false, undefined]) {
  test(`chat proposal · opt-in ${enabled} · invalid graphs stay hidden, success survives history without writes`, async () => {
    const { tmp, env } = makeEnv();
    const app = makeApp(
      { ...env, LUNA_AUTOMATIONS_V1: "1" },
      {
        default: [
          FakeProvider.call("inspect_automation", { action: "catalog", nodes: ["file", "notify"] }),
          FakeProvider.call("suggest_automation", {
            ...proposal,
            content: {
              ...proposal.content,
              graph: { nodes: [{ ...first, type: "unknown_block" }], edges: [] },
            },
          }),
          FakeProvider.call("suggest_automation", proposal),
          FakeProvider.text("Готово"),
        ],
      },
    );
    try {
      const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
      const reply = await app.request("/sessions/card/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: "Предложи автоматизацию",
          workdir: tmp,
          automation_suggestions: enabled,
        }),
      });
      const output = await reply.text();
      expect(output).toContain("Готово");
      const response = await app.request(
        `/sessions/card/messages?turnIds=1&workdir=${encodeURIComponent(tmp)}`,
        { headers },
      );
      const history = (await response.json()) as {
        messages: { name?: string; ok?: boolean; suggestion?: typeof proposal; turnId?: string }[];
      };
      expect(history.messages[0]?.turnId).toBeTruthy();
      expect(history.messages.find((m) => m.name === "inspect_automation")?.ok).toBe(true);
      const suggestions = history.messages.filter((m) => m.suggestion);
      expect(suggestions.length).toBe(enabled === undefined ? 0 : 1);
      if (enabled !== undefined) expect(suggestions[0]?.suggestion?.title).toBe(proposal.title);
      const targets = await app.request("/sessions/card/automations/recipients?current=1", {
        headers,
      });
      expect(await targets.json()).toMatchObject({
        items: [{ recipient: { ref: expect.stringMatching(/^chat_\d+_card$/) }, telegram: false }],
      });
      expect(app.state.automations?.list("card").items).toEqual([]);
    } finally {
      await shutdown(app);
      cleanup(tmp);
    }
  });
}

test("внешняя доставка требует проверки привязки при публикации и повторной проверки после её смены", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "online" });
  try {
    const api = app.state.automations;
    if (!api) throw Error("нет сервиса");
    const id = Session.create(app.state.log, toAbsPath(tmp)).id;
    const content = AutomationVersion.parse(proposal.content);
    const node = content.graph.nodes[1];
    if (!node) throw Error("нет узла");
    node.config.target = "telegram";
    let account = "first";
    app.state.channels.delivery.resolve = () => ({ id: account, version: "revision" });
    const draft = api.save(id, {
      requestId: "new",
      title: "Следить",
      content,
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
    });
    const review = {
      automationId: draft.automationId,
      baseVersion: 0,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
    };
    const params = { ...review, requestId: "pub", confirmed: true as const };
    const summary = api.validate(id, draft.draftId, review);
    expect(summary.telegram?.recipients).toEqual(["chat"]);
    expect(JSON.stringify(summary)).not.toContain(account);
    expect(() => api.publish(id, draft.draftId, params)).toThrow();
    account = "second";
    expect(() =>
      api.publish(id, draft.draftId, { ...params, telegramRevision: summary.telegram?.revision }),
    ).toThrow();
    const rechecked = api.validate(id, draft.draftId, review);
    expect(rechecked.telegram?.revision).not.toBe(summary.telegram?.revision);
    expect(
      api.publish(id, draft.draftId, { ...params, telegramRevision: rechecked.telegram?.revision })
        .version,
    ).toBe(1);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
