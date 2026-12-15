/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { Overlay } from "../../src/renderer/src/orb/Overlay.tsx";
import { DEFAULT_ORB, type OrbCommand, type OrbEvent, orbPrefs } from "../../src/shared/orb.ts";
import { withDom, withLunaMock } from "./setup.ts";

withDom();
withLunaMock();

function setup() {
  const commands: OrbCommand[] = [];
  let notify: (event: OrbEvent) => void = () => {};
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: {
      onOrb(cb: typeof notify) {
        notify = cb;
        return () => {};
      },
      orbCommand(command: OrbCommand) {
        commands.push(command);
      },
    },
  });
  const ui = render(<Overlay surface="panel" />);
  const receive = (event: OrbEvent) => act(() => notify(event));
  const field = ui.getByRole("textbox") as HTMLTextAreaElement;
  const change = (value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.keyUp(field, { key: "Unidentified" });
  };
  const drop = (name: string) =>
    receive({ type: "drop", attachment: { name, bytes: new ArrayBuffer(2) } });
  const send = () => {
    fireEvent.click(ui.getByRole("button", { name: "Отправить" }));
    const msg = commands.at(-1);
    if (msg?.type !== "send") throw Error("Нет сообщения");
    return msg.id;
  };
  return { ui, field, receive, change, drop, send };
}
test("подтверждение освобождает только отправленный черновик", () => {
  const { ui, change, drop, receive, send, field } = setup();
  change("первое");
  drop("один.txt");
  const first = send();
  change("второе");
  drop("два.txt");
  receive({ type: "accepted", id: first, ok: true });
  expect(field.value).toBe("второе");
  expect(ui.getByText("два.txt")).toBeDefined();
  const second = send();
  receive({ type: "accepted", id: first, ok: true });
  expect(field.value).toBe("второе");
  receive({ type: "accepted", id: second, ok: true });
  expect(field.value).toBe("");
  expect(ui.queryByText("два.txt")).toBeNull();
});
test("перезагрузка мастерской оставляет возможность повторной отправки", () => {
  const { field, ui, change, receive, send } = setup();
  change("черновик");
  send();
  receive({ type: "problem", message: "Нет связи" });
  expect(ui.getByText("Нет связи")).toBeDefined();
  expect(field.value).toBe("черновик");
  const id = send();
  receive({ type: "accepted", id, ok: true });
  expect(field.value).toBe("");
});
test("ошибки в сохранённом оформлении не активируют значок и не ломают геометрию", () => {
  expect(orbPrefs(null)).toEqual(DEFAULT_ORB);
  expect(
    orbPrefs({ size: 1000, rows: -1, width: NaN, height: 0, style: "wrong", enabled: "true" }),
  ).toEqual({ ...DEFAULT_ORB, size: 112, rows: 1, height: 280 });
});

test("гарнитура и запрет микрофона обновляют кнопку без запуска записи", async () => {
  let connected = false;
  let starts = 0;
  class Speech {
    get processLocally() {
      return true;
    }
    static async available() {
      return "available";
    }
    start() {
      starts++;
    }
  }
  const media = Object.assign(new EventTarget(), {
    enumerateDevices: async () => (connected ? [{ kind: "audioinput" }] : []),
  });
  const permission = Object.assign(new EventTarget(), { state: "prompt" });
  const original = [
    Object.getOwnPropertyDescriptor(navigator, "mediaDevices"),
    Object.getOwnPropertyDescriptor(navigator, "permissions"),
  ];
  Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Speech });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: media });
  Object.defineProperty(navigator, "permissions", {
    configurable: true,
    value: { query: async () => permission },
  });
  try {
    const { ui } = setup();
    const mic = () => ui.queryByRole("button", { name: "Начать диктовку" });
    expect(mic()).toBeNull();
    connected = true;
    await act(async () => {
      media.dispatchEvent(new Event("devicechange"));
    });
    expect(mic()).not.toBeNull();
    connected = false;
    await act(async () => {
      media.dispatchEvent(new Event("devicechange"));
    });
    expect(mic()).toBeNull();
    connected = true;
    permission.state = "denied";
    await act(async () => {
      permission.dispatchEvent(new Event("change"));
    });
    expect(mic()).toBeNull();
    expect(starts).toBe(0);
    ui.unmount();
  } finally {
    Reflect.deleteProperty(window, "SpeechRecognition");
    for (const [index, name] of ["mediaDevices", "permissions"].entries()) {
      const descriptor = original[index];
      if (descriptor) Object.defineProperty(navigator, name, descriptor);
      else Reflect.deleteProperty(navigator, name);
    }
  }
});
