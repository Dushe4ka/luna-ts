/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { render } from "@testing-library/react";
import {
  ProfileAvatar,
  profileAvatarIndex,
} from "../../src/renderer/src/components/ProfileAvatar.tsx";
import { withDom } from "./setup.ts";

withDom();

test("номера прототипа, явный ноль и стабильный выбор для старых профилей", () => {
  expect(profileAvatarIndex()).toBe(0);
  for (const [id, index] of Object.entries({
    main: 0,
    analyst: 1,
    author: 2,
    developer: 3,
    researcher: 4,
    designer: 5,
    tester: 6,
    reviewer: 6,
  })) {
    const ref = { scope: "builtin", id } as const;
    expect(profileAvatarIndex(ref)).toBe(index);
    expect(profileAvatarIndex(ref, 0)).toBe(0);
    expect(profileAvatarIndex(ref, 7)).toBe(index);
  }
  const refs = ["one", "two", "three", "four", "five"].map(
    (id) => ({ scope: "user", id }) as const,
  );
  const indices = refs.map((ref) => profileAvatarIndex(ref));
  expect(new Set(indices).size).toBeGreaterThan(1);
  for (const ref of refs) {
    const index = profileAvatarIndex(ref);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(7);
    expect(profileAvatarIndex({ ...ref }, 1.5)).toBe(index);
  }
});

test("в чате и в каталоге один локальный портрет с заданными размерами", () => {
  const ui = render(<ProfileAvatar profile={{ scope: "builtin", id: "analyst" }} size={24} />);
  const image = () => ui.container.querySelector("img");
  const src = image()?.getAttribute("src");
  expect(src).toBeTruthy();
  expect(src).not.toMatch(/^https?:|^\/\//);
  expect(image()?.getAttribute("width")).toBe("24");
  expect(image()?.getAttribute("height")).toBe("24");
  expect(image()?.alt).toBe("");
  ui.rerender(<ProfileAvatar avatar={1} />);
  expect(image()?.getAttribute("src")).toBe(src);
  ui.rerender(<ProfileAvatar avatar={0} />);
  expect(image()?.getAttribute("src")).not.toBe(src);
});
