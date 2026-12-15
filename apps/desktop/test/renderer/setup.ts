// DOM для тестов renderer: happy-dom на один тестовый файл, без глобального preload в bunfig
// (остальные тесты монорепозитория идут без DOM).
//
// bun test вычисляет модуль один раз на процесс, поэтому регистрация — не побочный эффект
// импорта, а вызов `withDom()` в начале каждого файла: так хуки привязаны к этому файлу.
// `screen` из Testing Library не используем — он запоминает `document.body` при импорте;
// запросы берём из результата `render()`.
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup } from "@testing-library/react";

export function withDom(): void {
  beforeAll(() => {
    if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "app://bundle/" });
  });
  afterEach(() => cleanup());
  afterAll(async () => {
    // После cleanup React Scheduler ещё может читать window.event в очереди setImmediate.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  });
}

// В Bun свойство глобального window может пережить смену DOM между файлами.
export function withLunaMock(): void {
  let previous: PropertyDescriptor | undefined;
  beforeEach(() => {
    previous = Object.getOwnPropertyDescriptor(window, "luna");
  });
  afterEach(() => {
    if (previous) Object.defineProperty(window, "luna", previous);
    else Reflect.deleteProperty(window, "luna");
  });
}
