import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath } from "@luna/core";
import { ProfileCatalog } from "@luna/protocol";
import { cleanup, makeApp, makeEnv, serve } from "./support/server.ts";

const job = {
  key: "builtin-analyst",
  goal: "Проверь сумму",
  done: "Укажи итог",
  materials: ["Строки 3 и 4"],
};
async function scenario(
  args: Record<string, unknown>,
  content: string,
  run: (app: ReturnType<typeof makeApp>, id: string, provider: FakeProvider) => void,
) {
  const { tmp, env } = makeEnv();
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(env, {
    providers,
    default: [
      FakeProvider.call("delegate", args),
      FakeProvider.text("CHILD_ANSWER"),
      FakeProvider.text("FINAL"),
    ],
  });
  const s = serve(app);
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    const response = await s.fetch(`/sessions/${id}/messages`, {
      method: "POST",
      json: { workdir: tmp, content },
    });
    await response.text();
    expect(response.status).toBe(200);
    const provider = providers.get(id);
    if (!provider) throw new Error("missing test provider");
    run(app, id, provider);
  } finally {
    await s.close();
    cleanup(tmp);
  }
}

test("поручение через @, без передачи переписки и вложенного вызова", async () => {
  await scenario(
    job,
    "@[Аналитик](luna-agent:builtin-analyst) сумма? PARENT_ONLY",
    (app, id, p) => {
      const row = app.state.log.activity(id)[0];
      expect(row?.assignment).toMatchObject({ ...job, name: "Аналитик" });
      expect(row?.status).toBe("done");
      expect(row?.callId).toBeTruthy();
      expect(p.requests).toHaveLength(3);
      expect(JSON.stringify(p.requests[0]?.messages)).toContain("delegate");
      expect(p.requests[1]?.tools.map((t) => t.name).sort()).toEqual([
        "glob",
        "grep",
        "ls",
        "read_file",
      ]);
      expect(JSON.stringify(p.requests[1])).not.toContain("PARENT_ONLY");
      expect(JSON.stringify(p.requests[1])).toContain("Укажи итог");
      expect(JSON.stringify(p.requests[2])).toContain("CHILD_ANSWER");
    },
  );
});
test("временный специалист одноразовый и только читает", async () => {
  await scenario(
    { ...job, key: "temporary", name: "Экономист", instructions: "Рассчитай бюджет" },
    "Сделай расчёт",
    (app, id, p) => {
      expect(app.state.log.activity(id)[0]?.assignment?.temporary).toBe("Рассчитай бюджет");
      expect(p.requests[1]?.system).toContain("Рассчитай бюджет");
      expect(p.requests[1]?.tools.map((t) => t.name)).not.toContain("write_file");
    },
  );
});
test("нельзя расширить полномочия аргументом и вызвать координатора", async () => {
  for (const args of [
    { ...job, tools: ["execute"] },
    { ...job, key: "builtin-main" },
  ]) {
    await scenario(args, "Сделай расчёт", (app, id, p) => {
      expect(app.state.log.activity(id)).toHaveLength(0);
      expect(p.requests).toHaveLength(2);
      expect(p.requests[0]?.tools.map((t) => t.name)).toContain("delegate");
    });
  }
});
test("ограниченный ведущий получает только указанные профили", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  const s = serve(app);
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    const path = `/sessions/${id}/profiles`;
    const catalog = async () => ProfileCatalog.parse(await (await s.fetch(path)).json());
    const first = await catalog();
    expect(first.assignable?.map((a) => a.key)).toEqual([
      "builtin-analyst",
      "builtin-developer",
      "builtin-reviewer",
    ]);
    const ref = { scope: "builtin", id: "developer" };
    await s.fetch(`${path}/save`, {
      method: "POST",
      json: {
        scope: "user",
        spec: { ...first.cards[1]?.record.spec, name: "Координатор", assignments: [ref] },
      },
    });
    const card = (await catalog()).cards.at(-1);
    if (!card) throw Error();
    expect(
      (
        await s.fetch(`${path}/apply`, {
          method: "POST",
          json: {
            expected: null,
            choice: {
              ref: card.record.ref,
              revision: card.record.revision,
              reviewId: card.reviewId,
            },
          },
        })
      ).status,
    ).toBe(200);
    expect((await catalog()).assignable).toMatchObject([
      { key: "builtin-developer", rights: ["Чтение"] },
    ]);
  } finally {
    await s.close();
    cleanup(tmp);
  }
});

test("повтор задания не раскрывает @файлы, а task не подменяет адресата", async () => {
  const { tmp, env } = makeEnv();
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(env, {
    providers,
    default: [
      FakeProvider.call("task", { description: "Другое", subagent_type: "general-purpose" }),
      FakeProvider.text("done"),
    ],
  });
  const s = serve(app);
  try {
    writeFileSync(join(tmp, "private.md"), "SECRET_FILE_CANARY");
    const id = app.state.log.create(toAbsPath(tmp));
    const response = await s.fetch(`/sessions/${id}/messages`, {
      method: "POST",
      json: {
        workdir: tmp,
        content: "@[Аналитик](luna-agent:builtin-analyst) проверь\nМатериалы:\n- @private.md",
      },
    });
    await response.text();
    const requests = providers.get(id)?.requests;
    expect(JSON.stringify(requests?.[0]?.messages)).toContain("@private.md");
    expect(JSON.stringify(requests)).not.toContain("SECRET_FILE_CANARY");
    expect(app.state.log.activity(id)).toHaveLength(0);
    expect(requests).toHaveLength(2);
  } finally {
    await s.close();
    cleanup(tmp);
  }
});

test("при подмене указанного профиля или его удалении не запрашиваем модель", async () => {
  const { tmp, env } = makeEnv();
  const built: string[] = [];
  const app = makeApp(env, { built });
  const s = serve(app);
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    for (const content of [
      "@[Чужой](luna-agent:builtin-analyst) привет",
      "@[Роль](luna-agent:project-absent) проверка",
    ]) {
      const response = await s.fetch(`/sessions/${id}/messages`, {
        method: "POST",
        json: { workdir: tmp, content },
      });
      expect(response.status).toBe(409);
      expect(app.state.log.hasEvents(id)).toBe(false);
    }
  } finally {
    await s.close();
    cleanup(tmp);
  }
});

test("ведущий собирает два результата, следующий специалист видит только своё задание", async () => {
  const { tmp, env } = makeEnv();
  const providers = new Map<string, FakeProvider>();
  const app = makeApp(env, {
    providers,
    default: [
      FakeProvider.call("delegate", job, "one"),
      FakeProvider.text("Промежуточный итог A1"),
      FakeProvider.call(
        "delegate",
        { ...job, key: "builtin-reviewer", goal: "Проверь методику" },
        "two",
      ),
      FakeProvider.text("Замечания B2"),
      FakeProvider.text("Итог"),
    ],
  });
  const s = serve(app);
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    const response = await s.fetch(`/sessions/${id}/messages`, {
      method: "POST",
      json: { workdir: tmp, content: "Проверь по двум направлениям" },
    });
    await response.text();
    const requests = providers.get(id)?.requests;
    expect(requests).toHaveLength(5);
    expect(JSON.stringify(requests?.[3]?.messages)).not.toContain("Промежуточный итог A1");
    const context = JSON.stringify(requests?.[4]?.messages);
    expect(context).toContain("Промежуточный итог A1");
    expect(context).toContain("Замечания B2");
    expect(
      app.state.log
        .activity(id)
        .map((row) => row.assignment?.key)
        .sort(),
    ).toEqual(["builtin-analyst", "builtin-reviewer"]);
  } finally {
    await s.close();
    cleanup(tmp);
  }
});
test("ручное обращение к аналитику не разрешает вызвать ревьюера", async () => {
  await scenario({ ...job, key: "builtin-reviewer" }, "@Аналитик проверь", (app, id, p) => {
    expect(p.requests).toHaveLength(2);
    expect(app.state.log.activity(id)).toHaveLength(0);
    expect(JSON.stringify(p.requests[1]?.messages)).toContain(
      "Пользователь выбрал другого исполнителя",
    );
  });
});
