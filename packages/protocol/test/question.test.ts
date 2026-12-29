import { expect, test } from "bun:test";
import { UserQuestion } from "@luna/protocol";

test("ask_user: один вопрос, ноль или до шести уникальных вариантов", () => {
  const question: UserQuestion = UserQuestion.parse({ question: " Цель? " });
  expect(question).toEqual({ question: "Цель?", options: [], multiple: false });
  expect(
    UserQuestion.parse({
      question: "x".repeat(2000),
      options: ["1", "2", "3", "4", "5", "x".repeat(200)],
      multiple: true,
    }).options,
  ).toHaveLength(6);
  for (const patch of [
    { question: " " },
    { question: "x".repeat(2001) },
    { question: ["A", "B"] },
    { options: ["1", "2", "3", "4", "5", "6", "7"] },
    { options: ["x".repeat(201)] },
    { options: ["A", " A "] },
    { options: ["  "] },
    { options: [12] },
    { multiple: "yes" },
    { answers: ["да"] },
    { always: "execute" },
  ])
    expect(UserQuestion.safeParse({ ...question, ...patch }).success).toBe(false);
});
