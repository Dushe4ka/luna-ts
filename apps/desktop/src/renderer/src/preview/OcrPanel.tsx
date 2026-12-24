/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { OcrResult, OcrSource, SourceOrigin } from "@luna/protocol";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CanvasSession } from "../canvas/session.ts";
import { ocrDraft } from "./ocr-draft.ts";
import { openedPdfs, raster, revisionOf } from "./ocr-page.ts";
import type { LoadedPdf } from "./pdf/loadPdf.ts";
import type { FileData } from "./range.ts";
import type { PreviewSource } from "./sources.ts";
import "./ocr.css";

const limit = 20;
type Props = {
  client: LunaClient;
  session: CanvasSession;
  source: Exclude<PreviewSource, { kind: "site" }>;
  name: string;
  data: FileData;
  isPdf: boolean;
};

function selection(value: string, total: number): { pages: number[]; error?: string } {
  const pages = new Set<number>();
  if (!value.trim()) return { pages: [] };
  for (const part of value.split(",")) {
    const match = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(part.trim());
    const from = Number(match?.[1]);
    const to = Number(match?.[2] ?? from);
    if (!match || from < 1 || to < from || to > total)
      return { pages: [], error: `Укажите страницы от 1 до ${total} или диапазон через дефис.` };
    for (let page = from; page <= to; page++) {
      pages.add(page);
      if (pages.size > limit)
        return { pages: [], error: `За один раз можно выбрать до ${limit} страниц.` };
    }
  }
  return { pages: [...pages] };
}

// Не собираем текст всей страницы. Для выбора достаточно первого непустого фрагмента.
async function hasText(pdf: LoadedPdf, page: number, signal: AbortSignal) {
  const sheet = await pdf.doc.getPage(page);
  signal.throwIfAborted();
  const reader = sheet.streamTextContent().getReader();
  const cancel = () => {
    void reader.cancel(new Error("Проверка завершена")).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      const chunk: Awaited<ReturnType<typeof sheet.getTextContent>> = value;
      if (chunk.items.some((item) => "str" in item && item.str.trim())) {
        cancel();
        return true;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function message(error: unknown) {
  if (error instanceof ServerError && error.detail) return error.detail;
  return error instanceof Error && /[а-яё]/i.test(error.message)
    ? error.message
    : "Не удалось распознать текст. Повторите попытку.";
}

export default function OcrPanel({ source, isPdf, ...props }: Props) {
  const { session, data } = props;
  const [attempt, retry] = useState(0);
  const id = useSyncExternalStore(session.readings.subscribeBindings, () =>
    source.kind === "local"
      ? session.readings.getId(source.file)
      : source.kind === "material"
        ? source.material.id
        : undefined,
  );
  const pdf = isPdf ? openedPdfs.get(data.range ?? data.blob) : undefined;
  const origin = useMemo<SourceOrigin | null>(
    () => (source.kind === "project" ? source : id ? { kind: "material", id } : null),
    [id, source],
  );
  if (isPdf && !pdf) return null;
  return (
    <section className="ocr-panel" aria-label="Распознавание текста">
      {origin ? (
        <Recognition
          key={`${id ?? source.kind}:${attempt}`}
          {...props}
          origin={origin}
          pdf={pdf}
          retry={() => retry(attempt + 1)}
        />
      ) : (
        <p role="status">
          Прикрепите файл к сообщению и откройте его из вложений. Если загрузка уже идёт, дождитесь
          её окончания.
        </p>
      )}
    </section>
  );
}

function Recognition({
  client,
  session,
  name,
  data,
  pdf,
  origin,
  retry,
}: Omit<Props, "isPdf" | "source"> & {
  pdf: LoadedPdf | undefined;
  origin: SourceOrigin;
  retry: () => void;
}) {
  const { sessionId, readings } = session;
  const draft = ocrDraft(readings);
  const current = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const total = pdf?.doc.numPages ?? 1;
  const [source, setSource] = useState<OcrSource>();
  const [results, setResults] = useState<OcrResult[]>([]);
  const [value, setValue] = useState(pdf ? "" : "1");
  const [hint, setHint] = useState("");
  const [error, fail] = useState("");
  const [progress, report] = useState("Проверяю готовые страницы…");
  const [confirm, ask] = useState(false);
  const [clearing, setClearing] = useState(false);
  const task = useRef<AbortController | null>(null);
  const { pages, error: invalid } = selection(value, total);
  const ready = pages.flatMap((page) => results.find((item) => item.page === page) ?? []);
  const useful = ready.filter((item) => item.text.trim());
  const skipped = ready.filter((item) => !item.text.trim());
  const pending = pages.filter((page) => !ready.some((item) => item.page === page));
  const available = results
    .filter((item) => item.text.trim())
    .map((item) => item.page)
    .sort((a, b) => a - b);
  const added =
    useful.length > 0 &&
    current?.ids.length === useful.length &&
    useful.every((item, i) => current.ids[i] === item.id);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    task.current = controller;
    async function prepare() {
      const revision = await revisionOf(data, signal);
      signal.throwIfAborted();
      const input = { origin, revision };
      const saved = await client.ocrPages(sessionId, input);
      signal.throwIfAborted();
      setSource(input);
      setResults(saved);
      if (!pdf) return;
      const selected: number[] = [];
      let missed = 0;
      for (let page = 1; page <= total && selected.length < limit; page++) {
        report(`Проверяю текст · ${page} из ${total}`);
        try {
          if (!(await hasText(pdf, page, signal))) selected.push(page);
        } catch {
          missed++;
        }
        signal.throwIfAborted();
      }
      setValue(selected.join(", "));
      setHint(
        missed
          ? `Пропущено при проверке · ${missed}. Введите номера вручную.`
          : selected.length
            ? selected.every((page) => saved.some((result) => result.page === page))
              ? ""
              : "Выбраны страницы без текста. Можно изменить номера."
            : "Страниц без текста не найдено. Можно ввести номера вручную.",
      );
    }
    void prepare()
      .catch((e) => {
        if (!signal.aborted) fail(message(e));
      })
      .finally(() => {
        if (!signal.aborted) report("");
      });
    return () => task.current?.abort();
  }, [client, data, sessionId, origin, pdf, total]);

  function cancel() {
    task.current?.abort();
    report("");
    setHint("Остановлено. Можно изменить выбор и продолжить.");
  }

  async function recognize() {
    if (!source || progress) return;
    const controller = new AbortController();
    task.current = controller;
    const { signal } = controller;
    fail("");
    setHint("");
    let page = 1;
    try {
      for (const [index, number] of pending.entries()) {
        page = number;
        report(`Распознаю · ${index + 1} из ${pending.length} · с. ${page}`);
        const png = await raster(data.blob, pdf, page, signal);
        signal.throwIfAborted();
        if (png.size > 16 * 1024 * 1024) throw Error("Изображение страницы превышает 16 МиБ.");
        const result = await client.recognizeOcrPage(sessionId, source, page, png, signal);
        signal.throwIfAborted();
        if (result.page !== page) throw Error("Номер страницы не совпадает. Откройте файл заново.");
        setResults((previous) => [...previous, result]);
      }
    } catch (e) {
      if (!signal.aborted) fail(`Страница ${page}. ${message(e)}`);
    } finally {
      if (!signal.aborted) report("");
    }
  }

  async function clear() {
    if (!source) return;
    setClearing(true);
    ask(false);
    fail("");
    try {
      await client.clearOcr(sessionId, source);
      draft.clear(results.map((item) => item.id));
      setResults([]);
      setHint("Результаты очищены.");
    } catch (e) {
      fail(message(e));
    } finally {
      setClearing(false);
    }
  }

  function change(next: string) {
    setValue(next);
    setHint("");
    fail("");
    ask(false);
  }

  return (
    <>
      {source && pdf && (
        <>
          <label className="ocr-pages">
            Страницы
            <input
              value={value}
              placeholder="1, 3–5"
              maxLength={200}
              disabled={!!progress || clearing}
              aria-invalid={!!invalid}
              onInput={(event) => change(event.currentTarget.value)}
            />
            <span aria-hidden="true">из {total}</span>
          </label>
          {total > limit && <p>До {limit} страниц за раз</p>}
        </>
      )}
      {progress ? (
        <div className="ocr-actions">
          <span role="status">{progress}</span>
          {source && (
            <button className="btn btn--small" type="button" onClick={cancel}>
              Отмена
            </button>
          )}
        </div>
      ) : (
        <>
          {hint && <p role="status">{hint}</p>}
          {(invalid || error) && <p role="alert">{invalid || error}</p>}
          {!source && error && (
            <div>
              <button className="btn btn--small" type="button" onClick={retry}>
                Повторить
              </button>
            </div>
          )}
          {pdf && available.some((page) => !pages.includes(page)) && (
            <div className="ocr-actions">
              <span>
                Распознано на стр. {available.slice(0, limit).join(", ")}
                {available.length > limit ? "…" : ""}
              </span>
              <button
                type="button"
                className="btn btn--small"
                disabled={clearing}
                onClick={() => change(available.slice(0, limit).join(", "))}
              >
                {available.length > limit ? "Выбрать первые 20" : "Выбрать готовые"}
              </button>
            </div>
          )}
          {useful.length > 0 && (
            <div>
              {useful.some((item) => item.lowConfidence) && (
                <p className="ocr-warning">Низкая точность. Сверьте текст с оригиналом.</p>
              )}
              <details>
                <summary>
                  Распознано{pdf ? ` · с. ${useful.map((item) => item.page).join(", ")}` : ""}
                </summary>
                {useful.map((item) => (
                  <p key={item.id} className="ocr-text">
                    {useful.length > 1 && (
                      <strong>
                        С. {item.page}
                        <br />
                      </strong>
                    )}
                    {item.text}
                  </p>
                ))}
              </details>
            </div>
          )}
          {!!skipped.length && (
            <p>
              {pdf
                ? `Пропущено · с. ${skipped.map((item) => item.page).join(", ")}. Текст не найден.`
                : "На изображении не найден текст."}
            </p>
          )}
          {source && (
            <div className="ocr-actions">
              {confirm ? (
                <>
                  <p>Удалить результаты для всего файла в этом чате?</p>
                  <button type="button" className="btn btn--small btn--danger" onClick={clear}>
                    Подтвердить очистку
                  </button>
                  <button type="button" className="btn btn--small" onClick={() => ask(false)}>
                    Отмена
                  </button>
                </>
              ) : (
                <>
                  {(pending.length > 0 || !pages.length) && (
                    <button
                      type="button"
                      className="btn btn--small btn--primary"
                      disabled={!pending.length || clearing}
                      onClick={recognize}
                    >
                      Распознать
                    </button>
                  )}
                  {useful.length > 0 && (
                    <button
                      type="button"
                      className={
                        pending.length || added ? "btn btn--small" : "btn btn--small btn--primary"
                      }
                      disabled={added || clearing}
                      onClick={() =>
                        draft.set({
                          ids: useful.map((item) => item.id),
                          label: pdf
                            ? `${name} · с. ${useful.map((item) => item.page).join(", ")}`
                            : name,
                        })
                      }
                    >
                      {added ? "В черновике" : "Использовать в сообщении"}
                    </button>
                  )}
                  {results.length > 0 && (
                    <button
                      type="button"
                      className="btn btn--small btn--ghost"
                      disabled={clearing}
                      onClick={() => ask(true)}
                    >
                      {clearing ? "Очищаю…" : "Очистить результаты"}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}
