/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import { CANVAS_TEXT_LIMIT, type MaterialReading } from "@luna/protocol";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { documentPath } from "../../../shared/documents.ts";
import { StaticHtml } from "../canvas/StaticHtml.tsx";
import { StaticSelection } from "../canvas/StaticSelection.tsx";
import type { CanvasSession } from "../canvas/session.ts";
import { type PreviewImage, previewImage } from "./image-preview.ts";
import { AskSelection, LivePreview } from "./LivePreview.tsx";
import { Guard, reader } from "./Readers.tsx";
import { type FileData, materialData, projectData } from "./range.ts";
import { tableLabel } from "./readings.ts";
import { type FileTab, format, isMarkdown } from "./sources.ts";

const OcrPanel = lazy(() => import("./OcrPanel.tsx"));
const memories = new WeakMap<FileTab["source"], Map<string, string | number | boolean>>();
type Props = {
  client: LunaClient | null;
  session: CanvasSession;
  bridge: LunaBridge;
  busy: boolean;
  tab: FileTab;
};

async function read(
  {
    source,
    kind,
    revision,
    client,
    session,
    bridge,
  }: Omit<Props, "busy" | "tab"> & {
    source: FileTab["source"];
    kind: ReturnType<typeof format>;
    revision: string | undefined;
  },
  signal: AbortSignal,
): Promise<FileData | null> {
  if (source.kind === "local") return { blob: source.file };
  if (source.kind === "material" && client)
    return materialData(client, source.material, kind, signal, revision);
  if (source.kind === "project")
    return projectData(bridge, session.sessionId, source.path, kind, signal, revision);
  return null;
}
function Photo({ blob, name }: { blob: Blob; name: string }) {
  const [image, set] = useState<PreviewImage>({});
  const [zoom, toggle] = useState(false);
  useEffect(() => {
    set({});
    return previewImage(blob, set);
  }, [blob]);
  if (!image.url)
    return (
      <p className="preview-message" role="status">
        {image.error ?? "Читаю файл…"}
      </p>
    );
  return (
    <button
      type="button"
      className="preview-photo"
      aria-label={zoom ? "Уместить" : "Увеличить"}
      data-zoom={zoom}
      onClick={() => toggle(!zoom)}
    >
      <img src={image.url} alt={name} onError={() => set({ error: "Изображение недоступно" })} />
    </button>
  );
}
export function FilePanel(props: Props) {
  const { tab, session, client, bridge, busy } = props;
  const { title: name, source, target } = tab;
  const revision = target?.revision;
  const [data, set] = useState<FileData & { text?: string; digest?: string; running?: boolean }>();
  const [error, fail] = useState("");
  const [markdown, setMarkdown] = useState<string>();
  const openLink = useCallback(
    (url: string) => {
      void bridge.openExternal(url).catch(() => fail("Не удалось открыть ссылку."));
    },
    [bridge],
  );
  const [quote, ask] = useState("");
  const running = data?.running;
  const [attempt, retry] = useState(0);
  const kind = target?.raw ? "text" : format(name);
  const [pdfReady, setPdfReady] = useState(false);
  const [ocr, setOcr] = useState<"off" | "closed" | "open">("off");
  const canCheck = kind === "image" || (kind === "pdf" && pdfReady);
  useEffect(() => {
    setOcr("off");
    if (!client || !data || !canCheck) return;
    let current = true;
    void client.ocrStatus().then(
      (status) => {
        if (current && status.enabled && status.pack === "ready") setOcr("closed");
      },
      () => {
        // Предпросмотр работает и с сервером без OCR.
      },
    );
    return () => {
      current = false;
    };
  }, [client, data, canCheck]);
  const memory = useMemo(() => {
    const map = memories.get(source) ?? new Map<string, string | number | boolean>();
    const prev = session.readings.get(source);
    if (prev && !map.has("text.encoding")) {
      map.set("text.encoding", prev.encoding);
      map.set("text.separator", prev.separator);
      map.set("text.header", prev.header);
    }
    memories.set(source, map);
    return map;
  }, [session, source]);
  const [reading, setReading] = useState<MaterialReading | null>(null);
  const onReadingPending = useCallback(() => session.readings.begin(source), [session, source]);
  const onReading = useCallback(
    (value: MaterialReading | null) => {
      session.readings.set(source, value);
      setReading(value);
    },
    [source, session],
  );
  function run(enabled: boolean) {
    if (!data?.digest) return;
    if (enabled) memory.set("html.running", data.digest);
    else memory.delete("html.running");
    set({ ...data, running: enabled });
  }
  useEffect(() => {
    if (source.kind === "site") return;
    if (attempt > 0) memory.clear();
    set(undefined);
    setMarkdown(undefined);
    const controller = new AbortController();
    const signal = controller.signal;
    fail("");
    async function open() {
      if (!kind) throw Error("Этот формат пока не поддерживается.");
      const file = await read({ source, kind, revision, client, session, bridge }, signal);
      if (signal.aborted) return;
      if (!file) throw Error("Файл недоступен или превышает лимит просмотра.");
      if (file.range) {
        set(file);
        return;
      }
      const { blob } = file;
      if (blob.size > 25 * 1024 * 1024) throw Error("Для просмотра выберите файл до 25 МБ.");
      if (kind === "html" || (/\.txt$/i.test(name) && blob.size <= CANVAS_TEXT_LIMIT * 4)) {
        if (blob.size > 4 * 1024 * 1024) throw Error("Размер HTML превышает 4 МБ.");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const encoding =
          bytes[0] === 255 && bytes[1] === 254
            ? "utf-16le"
            : bytes[0] === 254 && bytes[1] === 255
              ? "utf-16be"
              : "utf-8";
        let text: string;
        try {
          text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        } catch {
          text = new TextDecoder("windows-1251").decode(bytes);
        }
        if (signal.aborted) return;
        if (text.includes("\0")) {
          if (kind === "html") throw Error("Проверьте кодировку HTML.");
          set({ blob });
          return;
        }
        if (kind === "html") {
          // При повторном чтении Blob новый. Храним только отпечаток запущенных байтов.
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).join(",");
          if (signal.aborted) return;
          const running = memory.get("html.running") === digest;
          if (!running) memory.delete("html.running");
          set({ blob, text, digest, running });
        } else set({ blob, text });
      } else set({ blob });
    }
    void open().catch((e) => {
      if (signal.aborted) return;
      memory.delete("html.running");
      fail(e instanceof Error ? e.message : "Файл недоступен.");
    });
    return () => controller.abort();
  }, [revision, client, session, bridge, kind, name, source, attempt, memory]);
  if (source.kind === "site") return <LivePreview session={session} busy={busy} bridge={bridge} />;
  const project = !target?.raw && source.kind === "project" ? source.path : null;
  const result =
    source.kind === "material" && source.material.kind === "result" ? source.material : null;
  const text = target?.raw ? undefined : isMarkdown(name) ? markdown : data?.text;
  const copy = text !== undefined && text.length <= CANVAS_TEXT_LIMIT;
  const Viewer = reader(kind);
  const open = async (action: "open" | "reveal") => {
    if (!project) return;
    const message =
      action === "open"
        ? "Не удалось открыть файл. Проверьте, доступен ли он и назначена ли программа для этого формата."
        : "Не удалось показать файл в папке. Проверьте, доступен ли он.";
    try {
      if (!(await bridge.openDocument?.(session.sessionId, project, action))) fail(message);
    } catch {
      fail(message);
    }
  };
  const problem = error || session.get().error;
  return (
    <>
      {(project || result || copy || kind === "html" || ocr !== "off") && (
        <div className="canvas-tools preview-bar">
          {ocr !== "off" && (
            <button
              type="button"
              aria-expanded={ocr === "open"}
              className="canvas-ask"
              onClick={() => setOcr(ocr === "open" ? "closed" : "open")}
            >
              Распознать текст
            </button>
          )}
          {kind === "html" && bridge.preview && !running && (
            <button
              type="button"
              disabled={text === undefined}
              className="canvas-ask"
              title="Запустить скрипты в изолированном окне без сети"
              onClick={() => run(true)}
            >
              Запустить
            </button>
          )}
          {copy && (
            <button
              type="button"
              disabled={busy}
              title="Создать отдельную копию на холсте для редактирования. Оригинал останется без изменений."
              onClick={() =>
                void session.createDoc(
                  name.slice(0, 200),
                  kind === "html" ? "html" : isMarkdown(name) ? "markdown" : "text",
                  text,
                )
              }
            >
              Редактировать копию
            </button>
          )}
          {project && documentPath(project) && (
            <button
              type="button"
              title="Открыть файл в приложении по умолчанию"
              onClick={() => open("open")}
            >
              Открыть в системе
            </button>
          )}
          {project && (
            <button type="button" onClick={() => open("reveal")}>
              В папке
            </button>
          )}
          {result && (
            <button
              type="button"
              onClick={() =>
                void bridge
                  .saveResultAs?.(session.sessionId, result.id)
                  .catch(() => fail("Не удалось сохранить файл."))
              }
            >
              Сохранить как…
            </button>
          )}
        </div>
      )}
      {ocr === "open" && canCheck && data && client && (
        <Guard>
          <Suspense fallback={<div role="status">Открываю распознавание…</div>}>
            <OcrPanel
              client={client}
              data={data}
              name={name}
              session={session}
              source={source}
              isPdf={kind === "pdf"}
            />
          </Suspense>
        </Guard>
      )}
      {problem && (
        <div role="alert" className="canvas-error">
          {problem}
          <button
            type="button"
            onClick={() => {
              session.dismiss();
              fail("");
              if (!data) retry(attempt + 1);
            }}
          >
            {data ? "Скрыть" : "Повторить"}
          </button>
        </div>
      )}
      <Guard>
        {running && text !== undefined ? (
          <LivePreview
            html={text}
            stop={() => run(false)}
            bridge={bridge}
            session={session}
            busy={busy}
          />
        ) : (
          <div className="file-surface">
            <Suspense fallback={<p className="preview-message">Открываю…</p>}>
              {data ? (
                kind === "image" ? (
                  <Photo blob={data.blob} name={name} />
                ) : kind === "html" ? (
                  <div className="canvas-page">
                    <article>
                      {text && text.length <= CANVAS_TEXT_LIMIT ? (
                        <StaticSelection
                          key={tab.key}
                          session={session}
                          busy={busy}
                          html
                          value={text}
                        >
                          <StaticHtml text={text} inspectable />
                        </StaticSelection>
                      ) : (
                        <p>Для просмотра нажмите «Запустить».</p>
                      )}
                    </article>
                  </div>
                ) : (
                  <Viewer
                    name={name}
                    blob={data.blob}
                    range={data.range}
                    onPdfReady={setPdfReady}
                    onReadingPending={onReadingPending}
                    onReading={onReading}
                    onSelect={ask}
                    memory={memory}
                    {...(!target?.raw ? { onLink: openLink } : {})}
                    target={target?.locator}
                    onMarkdown={setMarkdown}
                  />
                )
              ) : (
                !problem && (
                  <p role="status" className="preview-message">
                    Читаю файл…
                  </p>
                )
              )}
            </Suspense>
          </div>
        )}
      </Guard>
      {quote && (
        <AskSelection
          session={session}
          busy={busy}
          {...(reading ? { source: tableLabel(name, reading) } : {})}
          quote={quote}
          close={() => ask("")}
        />
      )}
    </>
  );
}
