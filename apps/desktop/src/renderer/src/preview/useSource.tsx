/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { ViewedSource } from "@luna/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCanvas } from "../canvas/context.ts";
import { requestExtensionDraft } from "../state/extension-draft.ts";
import { address } from "./source-target.ts";
import type { PreviewSource } from "./sources.ts";

type Notice = { message: string; changed?: ViewedSource };

export function useSource(
  client: Pick<LunaClient, "resolveSource" | "getMaterial"> | null,
  sessionId: string,
  readOnly: boolean,
) {
  const canvas = useCanvas();
  const preview = canvas?.sessionId === sessionId ? canvas.preview : undefined;
  const dismiss = canvas?.dismissSource;
  const [notice, setNotice] = useState<Notice>();
  const sequence = useRef(0);
  const clear = useCallback(() => {
    sequence.current++;
    setNotice(undefined);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: При смене сессии или прав отменяем незавершённый переход.
  useEffect(() => {
    clear();
    return () => {
      sequence.current++;
    };
  }, [client, sessionId, readOnly, clear]);

  const draft = useCallback(
    (text: string) => {
      clear();
      if (!requestExtensionDraft(sessionId, text))
        setNotice({
          message: "Не удалось добавить запрос. Дождитесь окончания хода и попробуйте снова.",
        });
    },
    [sessionId, clear],
  );

  const openSource = useCallback(
    async (citation: ViewedSource, latest = false) => {
      const request = ++sequence.current;
      if (!client || readOnly || !preview) {
        setNotice({
          message: "Просмотр недоступен. Проверьте подключение к Luna и доступ к чату.",
        });
        return;
      }
      const { sourceId } = citation;
      setNotice({ message: "Проверяю файл…" });
      try {
        const result = await client.resolveSource(sessionId, sourceId);
        if (request !== sequence.current) return;
        if (result.status !== "current" && !latest)
          dismiss?.(sourceId, result.status === "changed" ? result.origin : undefined);
        if (result.status === "denied" || result.status === "missing") {
          setNotice({
            message:
              result.status === "denied"
                ? "Нет доступа к источнику."
                : "Файл не найден. Прикрепите его снова и повторите запрос.",
          });
          return;
        }
        if (result.status === "changed" && !latest) {
          setNotice({ message: "Файл изменился после ответа", changed: citation });
          return;
        }
        const { origin, revision, locator } = result;
        let source: PreviewSource;
        if (origin.kind === "material") {
          const material = await client.getMaterial(sessionId, origin.id);
          if (request !== sequence.current) return;
          if (material.sessionId !== sessionId || material.id !== origin.id) throw Error();
          source = { kind: "material", material };
        } else source = origin;
        preview(source, {
          revision,
          sourceId,
          raw: locator.kind === "lines",
          ...(result.status === "current" && citation.locator ? { locator: { ...locator } } : {}),
        });
        setNotice(undefined);
      } catch {
        if (request === sequence.current)
          setNotice({ message: "Не удалось проверить файл. Нажмите на ссылку ещё раз." });
      }
    },
    [client, sessionId, readOnly, preview, dismiss],
  );

  const changed = notice?.changed;
  const feedback = notice && (
    <div className="source-notice">
      <span role="status">{notice.message}</span>
      {changed && (
        <>
          <button
            type="button"
            className="btn btn--small"
            onClick={() => void openSource(changed, true)}
          >
            Открыть текущую версию
          </button>
          <button
            type="button"
            className="btn btn--small"
            onClick={() =>
              draft(
                `Проверь заново вывод по текущей версии файла «${changed.displayName}»${changed.locator ? ` (${address(changed.locator)})` : ""}. Сравни результат с предыдущим ответом и укажи источники.`,
              )
            }
          >
            Проверить заново
          </button>
        </>
      )}
      <button type="button" className="btn btn--small" onClick={clear}>
        Закрыть
      </button>
    </div>
  );
  return { openSource, draft, feedback };
}
