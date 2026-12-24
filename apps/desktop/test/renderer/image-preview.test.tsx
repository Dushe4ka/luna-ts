/** @jsxImportSource react */
import { expect, mock, spyOn, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import {
  FileThumbnail,
  MaterialImageClient,
} from "../../src/renderer/src/components/FilePreview.tsx";
import { FilePanel } from "../../src/renderer/src/preview/FilePanel.tsx";
import { fileTab } from "../../src/renderer/src/preview/sources.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

function png(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return new File([bytes], "scan.png");
}

function jpeg(width: number, height: number) {
  return new File(
    [
      new Uint8Array([
        255,
        216,
        255,
        194,
        0,
        11,
        8,
        height >> 8,
        height,
        width >> 8,
        width,
        1,
        1,
        17,
        0,
      ]),
    ],
    "photo.jpg",
  );
}

for (const photo of [png, jpeg]) {
  test(`Панель · ${photo.name} проверяется до создания URL, фото 12 Мп можно увеличить`, async () => {
    const session = new CanvasSession("chat");
    const panel = (file: File) => (
      <FilePanel
        client={null}
        session={session}
        bridge={{} as LunaBridge}
        busy={false}
        tab={fileTab({ kind: "local", file })}
      />
    );
    const create = spyOn(URL, "createObjectURL");
    try {
      const ui = render(panel(photo(9000, 9000)));
      await ui.findByText(/слишком велико/i);
      expect(create).not.toHaveBeenCalled();
      expect(ui.container.querySelector("img")).toBeNull();
      ui.rerender(panel(photo(4000, 3000)));
      await ui.findByRole("img");
      fireEvent.click(ui.getByRole("button", { name: "Увеличить" }));
      expect(ui.getByRole("button", { name: "Уместить" })).toBeTruthy();
    } finally {
      create.mockRestore();
    }
  });
}

test("Миниатюра черновика и просмотр вложения не передают большие файлы декодеру", async () => {
  const file = png(60000, 1);
  const materialImage = mock(async () => jpeg(8000, 8000));
  const create = spyOn(URL, "createObjectURL");
  try {
    const ui = render(
      <MaterialImageClient.Provider value={{ materialImage }}>
        <FileThumbnail name={file.name} file={file} />
        <FileThumbnail
          full
          name="photo.jpg"
          material={{
            id: "1",
            sessionId: "chat",
            kind: "input",
            displayName: "photo.jpg",
            mediaType: "image/jpeg",
            byteSize: 15,
            createdAt: 1,
            status: "ready",
          }}
        />
      </MaterialImageClient.Provider>,
    );
    await ui.findByText(/слишком велико/i);
    expect(materialImage).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(ui.container.querySelectorAll(".material__file-icon")).toHaveLength(2);
  } finally {
    create.mockRestore();
  }
});

test("Закрытие миниатюры во время чтения заголовка не оставляет URL", async () => {
  const file = png(4000, 3000);
  const slice = spyOn(file, "slice");
  const create = spyOn(URL, "createObjectURL");
  try {
    const ui = render(<FileThumbnail file={file} name={file.name} />);
    ui.unmount();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(slice).toHaveBeenCalledWith(0, 256 * 1024);
    expect(create).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
    slice.mockRestore();
  }
});
