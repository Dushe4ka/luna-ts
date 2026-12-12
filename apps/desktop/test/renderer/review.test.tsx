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
  await ui.findByText("Нет незакоммиченных изменений.");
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
