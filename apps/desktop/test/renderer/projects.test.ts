import { expect, test } from "bun:test";
import type { LunaClient, SessionOptions, StreamEvent } from "@luna/client";
import type { ProfileChoice } from "@luna/protocol";
import type { Scheduler } from "@luna/react";
import { act, renderHook } from "@testing-library/react";
import { PERSONAL_KEY, useProjects } from "../../src/renderer/src/state/projects.ts";
import { withDom } from "./setup.ts";

withDom();

const choice: ProfileChoice = {
  ref: { scope: "user", id: "auditor" },
  revision: "v1",
  reviewId: "checked",
};
const summary = "/reload и @private.md — это текст\n  ";
const scheduler: Scheduler = {
  schedule(fn) {
    fn();
    return () => {};
  },
};

async function mount() {
  const calls: unknown[] = [];
  const client = {
    listProjects: async () =>
      ["/root", "/other", "/missing"].map((workdir) => ({
        name: workdir,
        workdir,
        kind: "project",
        exists: workdir !== "/missing",
        counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
      })),
    async *stream(signal: AbortSignal): AsyncGenerator<StreamEvent> {
      const row = { status: "idle", title: "", updated: 1 } as const;
      yield {
        event: "snapshot",
        sessions: [
          { ...row, id: "old", workdir: "/root" },
          { ...row, id: "tree", workdir: "/copy", projectRoot: "/root" },
          { ...row, id: "elsewhere", workdir: "/other" },
        ],
      };
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
    },
    createSession: async (dir: string, options?: SessionOptions) => {
      calls.push([dir, options]);
      return "new";
    },
    createIsolatedSession: async (projectRoot: string, options?: SessionOptions) => {
      calls.push(["isolated", projectRoot, options]);
      return { id: "new-tree", workdir: "/new-copy", projectRoot };
    },
    createPersonalSession: async (options?: SessionOptions) => {
      calls.push(["personal", options]);
      return { id: "mine", workdir: "/personal" };
    },
    send: () => calls.push("send"),
  } as unknown as LunaClient;
  const hook = renderHook(
    (connection: LunaClient | null) => useProjects(connection, { scheduler }),
    {
      initialProps: client as LunaClient | null,
    },
  );
  await act(async () => {});
  const { result } = hook;
  act(() => result.current.openTask("old"));
  const original = result.current.textDraft;
  if (!original) throw new Error("Нет исходной задачи");
  original.text = "OLD_DRAFT";
  return { ...hook, calls, client, original };
}

test("профиль получает только явную сводку локально, исходный черновик остаётся в своём чате", async () => {
  const { result, calls, original } = await mount();
  await act(async () => result.current.startProfileChat(choice, summary));
  expect(calls).toEqual([["/root", { profile: choice }]]);
  expect(result.current.openedTask).toEqual({ id: "new", workdir: "/root" });
  expect(result.current.textDraft).toMatchObject({ text: summary, literalSummary: true });
  act(() => result.current.openTask("old"));
  expect(result.current.textDraft).toBe(original);
  expect(original.text).toBe("OLD_DRAFT");
  expect(original.literalSummary).toBeUndefined();
});

test("для копии создаётся отдельная копия от корня, без сводки и без отправки", async () => {
  const { result, calls } = await mount();
  act(() => result.current.openTask("tree"));
  await act(async () => result.current.startProfileChat(choice));
  expect(calls).toEqual([["isolated", "/root", { profile: choice }]]);
  expect(result.current.openedTask).toEqual({
    id: "new-tree",
    workdir: "/new-copy",
    projectRoot: "/root",
  });
  expect(result.current.textDraft?.text).toBe("");
  expect(result.current.textDraft?.literalSummary).toBeUndefined();
});

test("личный чат создаётся через личный маршрут", async () => {
  const { result, calls } = await mount();
  act(() => result.current.select(PERSONAL_KEY));
  await act(async () => result.current.startProfileChat(choice, summary));
  expect(calls).toEqual([["personal", { profile: choice }]]);
  expect(result.current.openedTask).toEqual({ id: "mine", workdir: "/personal" });
  expect(result.current.textDraft?.text).toBe(summary);
});

test("при ожидании и конфликте профиля диалог остаётся в исходном чате с прежним черновиком", async () => {
  const { result, client, original } = await mount();
  const gate = Promise.withResolvers<string>();
  const error = new Error("profile_conflict");
  client.createSession = () => gate.promise;
  let pending: Promise<void>;
  act(() => {
    pending = result.current.startProfileChat(choice, summary);
  });
  expect(result.current.creating).toBe(false);
  expect(result.current.selectedTask).toBe("old");
  expect(result.current.textDraft).toBe(original);
  expect(original.text).toBe("OLD_DRAFT");
  await act(async () => {
    gate.reject(error);
    await expect(pending).rejects.toBe(error);
  });
  expect(result.current.selectedTask).toBe("old");
  expect(original.text).toBe("OLD_DRAFT");
  expect(result.current.creating).toBe(false);
  expect(result.current.actionError).toBeNull();
  expect(result.current.textDraft).toBe(original);
  client.createSession = async () => "ordinary";
  await act(async () => result.current.newTask());
  expect(result.current.textDraft?.text).toBe("");
  expect(result.current.textDraft?.literalSummary).toBeUndefined();
});

test("повторный клик и уход с возвратом не создают дубль и не меняют выбор", async () => {
  const { result, client, original } = await mount();
  const gate = Promise.withResolvers<string>();
  let requests = 0;
  client.createSession = () => {
    requests++;
    return gate.promise;
  };
  let first: Promise<void>;
  act(() => {
    first = result.current.startProfileChat(choice, summary);
  });
  expect(result.current.creating).toBe(false);
  expect(result.current.textDraft).toBe(original);
  await act(async () => {
    await result.current.newTask();
    await expect(result.current.startProfileChat(choice, summary)).rejects.toThrow("profile_busy");
  });
  expect(requests).toBe(1);
  act(() => result.current.select("/other"));
  act(() => result.current.select("/root"));
  act(() => result.current.openTask("old"));
  await act(async () => {
    gate.resolve("late");
    await first;
  });
  expect(result.current.selectedTask).toBe("old");
  expect(result.current.textDraft).toBe(original);
});

test("поздний отказ не снимает ожидание следующего запроса и не заменяет его сводку", async () => {
  const { result, client } = await mount();
  const first = Promise.withResolvers<string>();
  const next = Promise.withResolvers<string>();
  client.createSession = (dir) => (dir === "/root" ? first.promise : next.promise);
  let one: Promise<void>;
  let two: Promise<void>;
  act(() => {
    one = result.current.startProfileChat(choice, "первая");
  });
  act(() => result.current.select("/other"));
  act(() => {
    two = result.current.startProfileChat(choice, "вторая");
  });
  await act(async () => {
    first.reject(new Error("profile_conflict"));
    await expect(one).rejects.toThrow("profile_conflict");
  });
  expect(result.current.creating).toBe(false);
  expect(result.current.textDraft).toBeUndefined();
  await expect(result.current.startProfileChat(choice)).rejects.toThrow("profile_busy");
  await act(async () => {
    next.resolve("second");
    await two;
  });
  expect(result.current.selectedTask).toBe("second");
  expect(result.current.textDraft?.text).toBe("вторая");
});

test("недоступная папка и отсутствие клиента возвращают ошибку до создания", async () => {
  const { result, calls, rerender } = await mount();
  act(() => result.current.select("/missing"));
  await expect(result.current.startProfileChat(choice)).rejects.toThrow();
  act(() => result.current.select("/root"));
  rerender(null);
  await expect(result.current.startProfileChat(choice)).rejects.toThrow();
  expect(calls).toEqual([]);
});

test("если чат уже открыли по событию потока, запоздавший ответ не затирает введённое", async () => {
  const { result, client } = await mount();
  const gate = Promise.withResolvers<{ id: string; workdir: string }>();
  client.createPersonalSession = () => gate.promise;
  act(() => result.current.select(PERSONAL_KEY));
  let pending: Promise<void>;
  act(() => {
    pending = result.current.startProfileChat(choice, summary);
  });
  const task = { id: "mine", workdir: "/personal" };
  act(() => result.current.openPersonal(task));
  const draft = result.current.textDraft;
  if (!draft) throw new Error("Нет личного черновика");
  draft.text = "Уже пишу";
  await act(async () => {
    gate.resolve(task);
    await pending;
  });
  act(() => result.current.openPersonal(task));
  expect(result.current.textDraft).toBe(draft);
  expect(result.current.textDraft?.text).toBe("Уже пишу");
});

test("ответ прежнего клиента после отключения не переключает задачу", async () => {
  const { result, client, rerender, original } = await mount();
  const gate = Promise.withResolvers<string>();
  client.createSession = () => gate.promise;
  let pending: Promise<void>;
  act(() => {
    pending = result.current.startProfileChat(choice, summary);
  });
  rerender(null);
  expect(result.current.creating).toBe(false);
  await act(async () => {
    gate.resolve("late");
    await pending;
  });
  expect(result.current.selectedTask).toBe("old");
  expect(result.current.textDraft).toBe(original);
});

test("превышение лимита сводки не создаёт сессию", async () => {
  const { result, calls, original } = await mount();
  await expect(result.current.startProfileChat(choice, "a".repeat(8001))).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(result.current.textDraft).toBe(original);
});

test("обработчик прежнего чата после перехода не создаёт сессию в старом проекте", async () => {
  const { result, calls } = await mount();
  const start = result.current.startProfileChat;
  act(() => result.current.select("/other"));
  act(() => result.current.openTask("elsewhere"));
  await act(async () => {
    await expect(start(choice, summary)).rejects.toThrow();
  });
  expect(calls).toEqual([]);
  expect(result.current.selectedTask).toBe("elsewhere");
});

test("после удаления исходной задачи поздний ответ не открывает новый чат", async () => {
  const { result, client } = await mount();
  const gate = Promise.withResolvers<string>();
  client.createSession = () => gate.promise;
  client.deleteSession = async () => ({ deleted: true });
  let pending: Promise<void>;
  act(() => {
    pending = result.current.startProfileChat(choice, summary);
  });
  await act(async () => result.current.changeTask("old", null));
  await act(async () => {
    gate.resolve("late");
    await pending;
  });
  expect(result.current.selectedTask).toBeNull();
  expect(result.current.creating).toBe(false);
});

test("повтор обычного создания сохраняется отдельно от нового профиля", async () => {
  const { result, client } = await mount();
  const gate = Promise.withResolvers<string>();
  client.createSession = () => gate.promise;
  let pending: Promise<void>;
  act(() => {
    pending = result.current.newTask();
  });
  expect(result.current.creating).toBe(true);
  expect(result.current.textDraft?.text).toBe("");
  const draft = result.current.textDraft;
  if (!draft) throw new Error("Нет черновика");
  draft.text = "Текст обычной задачи";
  await act(async () => {
    gate.reject(new Error("failed"));
    await pending;
  });
  client.createSession = async (_dir, options) => (options?.profile ? "special" : "ordinary");
  await act(async () => result.current.startProfileChat(choice));
  expect(result.current.textDraft?.text).toBe("");
  await act(async () => result.current.newTask());
  expect(result.current.textDraft).toBe(draft);
  expect(result.current.textDraft?.text).toBe("Текст обычной задачи");
});
