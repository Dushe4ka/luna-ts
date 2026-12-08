/** @jsxImportSource react */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, render } from "@testing-library/react";
import { useTheme } from "../../src/renderer/src/state/theme.ts";
import { withDom } from "./setup.ts";

withDom();

/** Поддельный matchMedia: тёмная ли система, меняется из теста. */
function fakeMedia(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    media: query,
    get matches() {
      return query.includes("dark") ? dark : false;
    },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  })) as unknown as typeof window.matchMedia;
  return {
    setDark(value: boolean) {
      dark = value;
      for (const cb of [...listeners]) cb();
    },
  };
}

type ThemeApi = ReturnType<typeof useTheme>;

function Probe({ onApi }: { onApi: (api: ThemeApi) => void }) {
  onApi(useTheme());
  return null;
}

function mount() {
  const ref: { api: ThemeApi | null } = { api: null };
  render(<Probe onApi={(api) => (ref.api = api)} />);
  return () => ref.api as ThemeApi;
}

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});
afterEach(() => window.localStorage.clear());

describe("useTheme", () => {
  test("system следует за matchMedia и ставит data-theme", () => {
    const media = fakeMedia(true);
    const api = mount();
    expect(api().mode).toBe("system");
    expect(api().resolved).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    act(() => media.setDark(false));
    expect(api().resolved).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  test("выбор сохраняется в luna.theme и читается заново", () => {
    fakeMedia(true);
    const api = mount();
    act(() => api().setMode("light"));
    expect(api().resolved).toBe("light");
    expect(window.localStorage.getItem("luna.theme")).toBe("light");
    const again = mount();
    expect(again().mode).toBe("light");
  });

  test("мусор в localStorage игнорируется", () => {
    fakeMedia(false);
    window.localStorage.setItem("luna.theme", "purple");
    expect(mount()().mode).toBe("system");
  });

  test("localStorage бросает исключения — тема всё равно работает", () => {
    fakeMedia(true);
    const broken = {
      getItem: () => {
        throw new Error("нет доступа");
      },
      setItem: () => {
        throw new Error("нет доступа");
      },
    };
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", { value: broken, configurable: true });
    try {
      const api = mount();
      expect(api().mode).toBe("system");
      act(() => api().setMode("light"));
      expect(api().resolved).toBe("light");
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
  });
});
