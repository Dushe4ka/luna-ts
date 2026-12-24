import { type AnswerSources, SourceRef } from "@luna/protocol";

/** Короткие метки принадлежат одному ходу. В истории у ссылок собственные ключи. */
export class SourceLedger {
  visible?: ReadonlySet<string>;
  coverage?: AnswerSources["coverage"];

  private readonly refs = new Map<string, SourceRef>();
  private readonly markers = new Map<string, string>();
  private owner?: Pick<SourceRef, "sessionId" | "turnId">;

  issue(ref: SourceRef): string {
    // Снимок в порядке полей схемы, независимо от порядка ключей во входном JSON.
    const snapshot = SourceRef.parse(ref);
    const { sessionId, turnId, origin, revision, locator } = snapshot;
    this.owner ??= { sessionId, turnId };
    if (this.owner.sessionId !== sessionId || this.owner.turnId !== turnId) {
      throw new Error("Источник относится к другой сессии или ходу");
    }

    const address = origin.kind === "project" ? origin.path.replaceAll("\\", "/") : origin.id;
    const key = JSON.stringify([
      origin.kind,
      address,
      revision,
      locator,
      snapshot.fragmentHash,
      snapshot.ocr ?? false,
    ]);
    const existing = this.markers.get(key);
    if (existing) return existing;

    const marker = `S${this.refs.size + 1}`;
    this.markers.set(key, marker);
    this.refs.set(marker, snapshot);
    return marker;
  }

  resolve(id: string): SourceRef | undefined {
    const ref = this.refs.get(id);
    return ref && structuredClone(ref);
  }

  entries(): [string, SourceRef][] {
    return structuredClone([...this.refs]);
  }
}
