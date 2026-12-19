/** @jsxImportSource react */
import { Component, lazy, type ReactNode, Suspense } from "react";
import { format } from "./sources.ts";

const Pdf = lazy(() => import("./pdf/PdfPreview.tsx"));
const Office = lazy(() => import("./office/OfficePreview.tsx"));
const TextFile = lazy(() => import("./text/TextPreview.tsx"));
export class Guard extends Component<{ children: ReactNode }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (
      <p className="preview-message" role="alert">
        Не удалось показать файл. Закройте вкладку и откройте её заново.
      </p>
    ) : (
      this.props.children
    );
  }
}

export function reader(kind: ReturnType<typeof format>) {
  return kind === "pdf" ? Pdf : kind === "office" ? Office : TextFile;
}
function openLink(url: string) {
  void window.luna.openExternal(url).catch(() => {});
}

export function QuickReader({ file }: { file: File }) {
  const Viewer = reader(format(file.name));
  return (
    <div className="quick-reader">
      <Guard>
        <Suspense fallback={<p>Открываю…</p>}>
          <Viewer blob={file} name={file.name} onLink={openLink} />
        </Suspense>
      </Guard>
    </div>
  );
}
