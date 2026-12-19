/** @jsxImportSource react */
import type { CanvasDoc } from "@luna/protocol";
import { Icon } from "../components/Icon.tsx";
import type { ToolItem } from "../components/ToolSummary.tsx";
import type { CanvasContextValue } from "./context.ts";
import "./links.css";

/** Порядок карточек — порядок результатов, независимо от порядка документов в панели. */
export function linkedCanvases(
  items: readonly (ToolItem & { turnId?: string | undefined })[],
  docs: readonly CanvasDoc[],
): CanvasDoc[] {
  const linked = new Set<CanvasDoc>();
  for (const item of items) {
    if (item.name !== "canvas" || item.status !== "ok") continue;
    const markers = [...item.detail.matchAll(/\[canvas:([\w-]+)\]/g)];
    if (markers.length) {
      // Даже если список ещё не обновился, не подставляем соседний холст того же хода.
      for (const [, id] of markers) {
        const doc = docs.find((candidate) => candidate.id === id);
        if (doc) linked.add(doc);
      }
    } else if (item.turnId) {
      for (const doc of docs) {
        if (doc.turnId === item.turnId) linked.add(doc);
      }
    }
  }
  return [...linked];
}

export function CanvasLinks({
  canvas,
  docs,
}: {
  canvas: CanvasContextValue;
  docs: readonly CanvasDoc[];
}) {
  if (!docs.length) return null;
  return (
    <ul className="canvas-links" aria-label="Холсты">
      {docs.map((doc) => {
        const active = canvas.active?.id === doc.id;
        return (
          <li key={doc.id}>
            <button
              type="button"
              className="canvas-link"
              aria-current={active || undefined}
              aria-label={`Открыть холст «${doc.title}»`}
              onClick={() => canvas.open(doc.id)}
            >
              <span className="canvas-link__icon" data-format={doc.format}>
                <Icon name={doc.format === "code" ? "edit" : "journal"} size={18} />
              </span>
              <bdi>{doc.title}</bdi>
              {active ? (
                <span className="canvas-link__open">Открыт</span>
              ) : (
                <Icon name="back" size={16} />
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
