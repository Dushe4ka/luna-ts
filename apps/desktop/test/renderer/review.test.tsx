/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { Review, ReviewAction } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { ReviewPanel } from "../../src/renderer/src/components/ReviewPanel.tsx";
import { withDom } from "./setup.ts";

withDom();

const task = { id: "t", workdir: "/project" };
const review: Review = {
  revision: "rev",
  branch: "task/a",
  isolated: true,
  canPr: true,
  commits: 1,
  truncated: true,
  files: [
    {
      path: "a b.ts",
      status: "M",
      binary: false,
      truncated: true,
      diff: "--- a/file\n+++ b/file\n@@ -8,2 +9,2 @@\n same\n-old\n+new\n@@ -40 +50 @@\n-a\n+b",
    },
    { path: "logo.png", status: "A", binary: true, truncated: false, diff: "" },
  ],
};
function props(api: Partial<Pick<LunaClient, "review" | "reviewAction">> = {}) {
  return {
    client: { review: async () => review, ...api } as LunaClient,
    task,
    locked: false,
    onComment: (_text: string) => true,
  };
}

test("Номера строк обеих версий, клавиатура и сохранение комментария при отказе", async () => {
  const sent: string[] = [];
  const ui = render(
    <ReviewPanel
      {...props()}
      onComment={(text) => {
        sent.push(text);
        return sent.length > 1;
      }}
    />,
  );
  fireEvent.click(await ui.findByText("a b.ts"));
  const old = ui.getByLabelText("Комментировать a b.ts:9 (до удаления)");
  fireEvent.keyDown(old, { key: "ArrowDown" });
  expect(document.activeElement).toBe(ui.getByLabelText("Комментировать a b.ts:10"));
  fireEvent.click(old);
  const field = ui.getByLabelText("Комментарий") as HTMLTextAreaElement;
  expect(document.activeElement).toBe(field);
  fireEvent.input(field, { target: { value: "Почему?" } });
  fireEvent.click(ui.getByText("Отправить агенту"));
  await ui.findByText(/Комментарий не отправлен/);
  expect(field.value).toBe("Почему?");
  fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  await ui.findByText(/Комментарий отправлен агенту/);
  expect(sent).toEqual(Array(2).fill("a b.ts:9 (до удаления) — Почему?"));
  expect(document.activeElement).toBe(old);
  fireEvent.click(ui.getByLabelText("Комментировать a b.ts:50"));
  fireEvent.keyDown(ui.getByLabelText("Комментарий"), { key: "Escape" });
  expect(ui.queryByLabelText("Комментарий")).toBeNull();
  fireEvent.click(ui.getByText("logo.png"));
  expect(ui.getByText(/Двоичный файл/)).toBeTruthy();
  expect(ui.getByText(/Сравнение сокращено/)).toBeTruthy();
});

test("Коммит только выбранного файла после подтверждения, защита от повторной отправки старой ревизии", async () => {
  const calls: ReviewAction[] = [];
  const ui = render(
    <ReviewPanel
      {...props({
        reviewAction: async (id, input) => {
          expect(id).toBe("t");
          calls.push(input);
          throw { code: "review_changed" };
        },
      })}
    />,
  );
  fireEvent.click(await ui.findByLabelText("Включить в коммит a b.ts"));
  fireEvent.click(ui.getByText("Коммит (1)"));
  fireEvent.input(ui.getByLabelText("Сообщение коммита"), { target: { value: " fix " } });
  expect(calls).toHaveLength(0);
  await act(async () => {
    fireEvent.click(ui.getByText("Подтвердить коммит"));
  });
  expect((await ui.findByRole("alert")).textContent).toContain("устарели");
  expect(calls).toEqual([{ action: "commit", paths: ["a b.ts"], revision: "rev", message: "fix" }]);
  expect((ui.getByText("Подтвердить коммит") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    fireEvent.click(ui.getByText("Обновить"));
  });
  await ui.findByText("Коммит (0)");
});

test("Отправка ветки и черновик PR только по подтверждению, offline_pr и повтор", async () => {
  const calls: ReviewAction[] = [];
  const ui = render(
    <ReviewPanel
      {...props({
        reviewAction: async (_, input) => {
          calls.push(input);
          if (calls.length === 1) throw new Error("offline_pr");
          return { ...review, prUrl: "https://example.test/pr/1" };
        },
      })}
    />,
  );
  fireEvent.click(await ui.findByText("Создать PR"));
  expect(ui.getByText(/PR будет создан как черновик/)).toBeTruthy();
  fireEvent.input(ui.getByLabelText("Заголовок PR"), { target: { value: "Fix" } });
  fireEvent.input(ui.getByLabelText("Описание PR"), { target: { value: "Details" } });
  expect(calls).toHaveLength(0);
  await act(async () => {
    fireEvent.click(ui.getByText("Отправить ветку и создать черновик PR"));
  });
  expect((await ui.findByRole("alert")).textContent).toContain("офлайн");
  await act(async () => {
    fireEvent.click(ui.getByText("Отправить ветку и создать черновик PR"));
  });
  await ui.findByText(/example.test/);
  expect(calls).toEqual(
    Array(2).fill({ action: "pr", title: "Fix", body: "Details", revision: "rev" }),
  );
  expect(ui.queryByText("Создать PR")).toBeNull();
});

test("При переключении задач старый ответ игнорируется, блокировка запрещает выбор", async () => {
  let resolve!: (data: Review) => void;
  const pending = new Promise<Review>((done) => {
    resolve = done;
  });
  const ui = render(<ReviewPanel {...props({ review: () => pending })} />);
  ui.rerender(<ReviewPanel {...props()} task={{ ...task, id: "other" }} locked />);
  const checkbox = await ui.findByLabelText("Включить в коммит logo.png");
  expect((checkbox as HTMLInputElement).disabled).toBe(true);
  await act(async () => resolve({ ...review, branch: "old-branch" }));
  expect(ui.queryByText("old-branch")).toBeNull();
});

test("До подтверждения сервера смена locked и повторный submit не теряют текст и не дублируют отправку", async () => {
  let ack!: (accepted: boolean) => void;
  const pending = new Promise<boolean>((done) => {
    ack = done;
  });
  let sends = 0;
  let reads = 0;
  const panel = {
    ...props({
      review: async () => (++reads === 1 ? review : { ...review, revision: "new", files: [] }),
    }),
    onComment: async () => {
      sends++;
      if (sends === 1) return pending;
      if (sends === 2) throw new Error("disconnect");
      return true;
    },
  };
  const ui = render(<ReviewPanel {...panel} />);
  fireEvent.click(await ui.findByText("a b.ts"));
  fireEvent.click(ui.getByLabelText("Комментировать a b.ts:10"));
  const field = ui.getByLabelText("Комментарий") as HTMLTextAreaElement;
  fireEvent.input(field, { target: { value: "Сохрани текст" } });
  const send = ui.getByText("Отправить агенту") as HTMLButtonElement;
  fireEvent.click(send);
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(sends).toBe(1);
  ui.rerender(<ReviewPanel {...panel} locked />);
  ui.rerender(<ReviewPanel {...panel} client={null} locked />);
  await act(async () => ack(false));
  ui.rerender(<ReviewPanel {...panel} client={{ ...panel.client } as LunaClient} />);
  expect(reads).toBe(1);
  expect((ui.getByLabelText("Комментарий") as HTMLTextAreaElement).value).toBe("Сохрани текст");
  await act(async () => {
    fireEvent.click(send);
  });
  expect(field.value).toBe("Сохрани текст");
  expect(ui.getByText(/Комментарий не отправлен/)).toBeTruthy();
  fireEvent.click(send);
  await ui.findByText("Нет изменений.");
  expect(sends).toBe(3);
  expect(ui.queryByLabelText("Комментарий")).toBeNull();
});

test("Конфликт индекса объясняется, после обновления подтверждённый коммит заменяет список", async () => {
  let conflict = true;
  const ui = render(
    <ReviewPanel
      {...props({
        reviewAction: async () => {
          if (conflict) throw { code: "staged_conflict" };
          return { ...review, revision: "next", files: review.files.slice(1) };
        },
      })}
    />,
  );
  async function commit() {
    fireEvent.click(await ui.findByLabelText("Включить в коммит a b.ts"));
    fireEvent.click(ui.getByText("Коммит (1)"));
    fireEvent.input(ui.getByLabelText("Сообщение коммита"), { target: { value: "fix" } });
    await act(async () => {
      fireEvent.click(ui.getByText("Подтвердить коммит"));
    });
  }
  await commit();
  expect((await ui.findByRole("alert")).textContent).toContain("индекс Git");
  conflict = false;
  await act(async () => {
    fireEvent.click(ui.getByText("Обновить"));
  });
  await ui.findByText("Коммит (0)");
  await commit();
  await ui.findByText("Коммит создан.");
  expect(ui.queryByText("a b.ts")).toBeNull();
  expect(ui.getByText("logo.png")).toBeTruthy();
});

test("До отправки видны репозиторий и базовая ветка, сбой после push отличается от отказа до отправки", async () => {
  let calls = 0;
  const ui = render(
    <ReviewPanel
      {...props({
        review: async () => ({ ...review, prTarget: "owner/luna", baseBranch: "release/next" }),
        reviewAction: async () => {
          calls++;
          throw { code: "pr_failed_after_push" };
        },
      })}
    />,
  );
  fireEvent.click(await ui.findByText("Создать PR"));
  expect(ui.getByText("owner/luna")).toBeTruthy();
  expect(ui.getByText("release/next")).toBeTruthy();
  expect(calls).toBe(0);
  fireEvent.input(ui.getByLabelText("Заголовок PR"), { target: { value: "Fix" } });
  await act(async () => {
    fireEvent.click(ui.getByText("Отправить ветку и создать черновик PR"));
  });
  const alert = await ui.findByRole("alert");
  expect(alert.textContent).toContain("Ветка уже отправлена");
  expect(alert.textContent).toContain("проверьте PR на GitHub");
  expect(calls).toBe(1);
});

test("понятные статусы и область изменений без фиктивного счётчика в общей папке", async () => {
  const files = ["A", "M", "D", "T", "?"].map((status, i) => ({
    status,
    path: `src/${i}.ts`,
    binary: false,
    diff: "",
    truncated: false,
  }));
  const ui = render(
    <ReviewPanel
      {...props({ review: async () => ({ ...review, files, isolated: false, commits: 0 }) })}
    />,
  );
  await ui.findByText("src/0.ts");
  expect(Array.from(ui.container.querySelectorAll("summary span"), (el) => el.textContent)).toEqual(
    ["Добавлен", "Изменён", "Удалён", "Изменён тип", "Изменён"],
  );
  expect(ui.queryByText(/Коммитов/)).toBeNull();
  expect(ui.getByText(/Общая рабочая папка/)).toBeTruthy();
});

const entry = { oid: "a".repeat(40), subject: "Начало", author: "Анна", time: 1700000000 };
const historyPage = {
  ...review,
  history: [entry],
  historyHead: entry.oid,
  nextOffset: 30,
  files: [],
};

test("Итог общей папки учитывает исходные правки, просмотр не позволяет менять файлы", async () => {
  const ui = render(
    <ReviewPanel
      {...props({
        review: async (_, q) =>
          q?.view === "task"
            ? { ...review, base: "", initialDirty: true, isolated: false }
            : review,
      })}
    />,
  );
  await ui.findByText("Создать PR");
  fireEvent.click(ui.getByText("За всю задачу"));
  await ui.findByText(/других чатов/);
  expect(ui.getByText(/уже были/)).toBeTruthy();
  fireEvent.click(ui.getByText("a b.ts"));
  await ui.findByText("+new");
  expect(ui.queryByRole("checkbox")).toBeNull();
  expect(ui.queryByText("Создать PR")).toBeNull();
  expect(ui.queryByLabelText(/Комментировать/)).toBeNull();
});

test("История запрашивает страницы, полный oid и сохраняет список по возврате", async () => {
  const calls: unknown[] = [];
  const ui = render(
    <ReviewPanel
      {...props({
        review: async (_, q) => {
          calls.push(q);
          if (q?.view === "history")
            return q.offset
              ? {
                  ...historyPage,
                  nextOffset: undefined,
                  history: [{ ...entry, subject: "Ранее", oid: "b".repeat(40) }],
                }
              : historyPage;
          return review;
        },
      })}
    />,
  );
  fireEvent.click(ui.getByText("История"));
  fireEvent.click(await ui.findByText("Показать ещё"));
  fireEvent.click(await ui.findByText("Ранее"));
  await ui.findByText("logo.png");
  expect(ui.queryByRole("checkbox")).toBeNull();
  expect(ui.queryByText("Создать PR")).toBeNull();
  fireEvent.click(ui.getByText("К истории"));
  expect(ui.getByText("Начало")).toBeTruthy();
  expect(ui.getByText("Ранее").closest("button")).toBe(document.activeElement as HTMLButtonElement);
  expect(calls).toEqual([
    undefined,
    { view: "history", offset: 0 },
    { view: "history", offset: 30 },
    { view: "commit", oid: "b".repeat(40) },
  ]);
});

test("Смена режима сохраняет комментарий, поздний ответ не подменяет новый чат", async () => {
  let resolve!: (r: Review) => void;
  const wait = new Promise<Review>((done) => {
    resolve = done;
  });
  const panel = props({ review: async (_, q) => (q ? wait : review) });
  const ui = render(<ReviewPanel {...panel} />);
  fireEvent.click(await ui.findByText("a b.ts"));
  fireEvent.click(ui.getByLabelText("Комментировать a b.ts:10"));
  fireEvent.input(ui.getByLabelText("Комментарий"), { target: { value: "Не потерять" } });
  fireEvent.click(ui.getByText("История"));
  expect(ui.queryByRole("textbox")).toBeNull();
  fireEvent.click(ui.getByText("Текущие"));
  expect(ui.getByDisplayValue("Не потерять")).toBeTruthy();
  fireEvent.click(ui.getByText("За всю задачу"));
  ui.rerender(<ReviewPanel {...panel} task={{ ...task, id: "other" }} />);
  await act(async () => resolve({ ...review, branch: "old" }));
  expect(ui.queryByText("old")).toBeNull();
  expect(ui.queryByRole("textbox")).toBeNull();
  expect(ui.getByText("Текущие").getAttribute("aria-pressed")).toBe("true");
});

test("При смене вершины ветки страницы не смешиваются", async () => {
  const ui = render(
    <ReviewPanel
      {...props({
        review: async (_, q) =>
          q?.view === "history" && q.offset
            ? { ...historyPage, historyHead: "b".repeat(40) }
            : historyPage,
      })}
    />,
  );
  fireEvent.click(ui.getByText("История"));
  fireEvent.click(await ui.findByText("Показать ещё"));
  expect((await ui.findByRole("alert")).textContent).toContain("История ветки изменилась");
  expect(ui.queryByText("Начало")).toBeNull();
});

test("Занятая задача обновляет итог после разблокировки и игнорирует старый ответ", async () => {
  let resolve!: (r: Review) => void;
  const wait = new Promise<Review>((done) => {
    resolve = done;
  });
  let reads = 0;
  const panel = props({
    review: async (_, q) => {
      if (!q) return review;
      if (++reads === 1) return wait;
      throw { code: "review_diverged" };
    },
  });
  const ui = render(<ReviewPanel {...panel} />);
  fireEvent.click(ui.getByText("За всю задачу"));
  ui.rerender(<ReviewPanel {...panel} locked />);
  expect((ui.getByText("Обновить") as HTMLButtonElement).disabled).toBe(true);
  ui.rerender(<ReviewPanel {...panel} />);
  expect((await ui.findByRole("alert")).textContent).toContain("переписали");
  await act(async () => resolve(review));
  expect(ui.queryByText("logo.png")).toBeNull();
  expect(reads).toBe(2);
});

test("Возврат во время загрузки коммита отменяет показ его результата", async () => {
  let resolve!: (r: Review) => void;
  const wait = new Promise<Review>((done) => {
    resolve = done;
  });
  const ui = render(
    <ReviewPanel
      {...props({ review: async (_, q) => (q?.view === "commit" ? wait : historyPage) })}
    />,
  );
  fireEvent.click(ui.getByText("История"));
  fireEvent.click(await ui.findByText("Начало"));
  fireEvent.click(ui.getByText("К истории"));
  await act(async () => resolve(review));
  expect(ui.queryByText("logo.png")).toBeNull();
  expect(ui.getByText("Показать ещё")).toBeTruthy();
});
