import type { LunaClient } from "@luna/client";
import type { AgentRun, ProfileCatalog } from "@luna/protocol";
import { useCallback, useEffect, useState } from "react";
import type { TextDraft } from "../state/projects.ts";

export type Specialist = NonNullable<ProfileCatalog["assignable"]>[number];
export type Assignment = NonNullable<AgentRun["assignment"]>;

export function addressOf({ name, key }: Specialist) {
  return `@[${name.replaceAll("]", "）").replace(/[\r\n\u2028\u2029]/gu, " ")}](luna-agent:${key}) `;
}

function repeatText({ goal, materials, done }: Assignment) {
  return [
    goal,
    materials.length && `Материалы:\n${materials.map((item) => `- ${item}`).join("\n")}`,
    done && `Критерий готовности: ${done}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// Живёт столько же, сколько исходный черновик чата. Переключение ленты не смешивает их.
const repeats = new WeakMap<TextDraft, TextDraft>();

export function useAssignmentDraft(original: TextDraft | undefined, pending?: string) {
  const [local] = useState<TextDraft>({ text: "" });
  const base = original ?? local;
  const [repeat, setRepeat] = useState(() => repeats.get(base));
  const active = repeat ?? base;
  const [raw, setRaw] = useState(() => pending ?? active.text);
  const match = base.literalSummary
    ? null
    : /^@\[([^\]\r\n\u2028\u2029]{1,80})\]\(luna-agent:[a-zA-Z0-9_-]+\) /u.exec(raw);
  const prefix = match?.[0] ?? "";
  const write = useCallback(
    (value: string) => {
      active.text = value;
      setRaw(value);
    },
    [active],
  );

  function startRepeat(agent: Specialist, task: Assignment) {
    const draft = { text: addressOf(agent) + repeatText(task) };
    repeats.set(base, draft);
    setRepeat(draft);
    setRaw(draft.text);
  }

  function restore() {
    repeats.delete(base);
    setRepeat(undefined);
    setRaw(base.text);
  }

  return {
    raw,
    prefix,
    name: match?.[1],
    text: raw.slice(prefix.length),
    write,
    repeating: !!repeat,
    startRepeat,
    restore,
  };
}

/** Один запрос на открытие списка, последующая фильтрация локальная. */
export function useAssignable(
  client: LunaClient | null,
  sessionId: string,
  lead: string | undefined,
) {
  const [result, setResult] = useState<{ list: Specialist[]; failed: boolean }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: ведущий определяет список исполнителей
  useEffect(() => {
    setResult(undefined);
    if (!client) return;
    let alive = true;
    async function load(source: LunaClient) {
      try {
        const { assignable } = await source.profiles(sessionId);
        if (alive) setResult({ list: assignable ?? [], failed: false });
      } catch {
        if (alive) setResult({ list: [], failed: true });
      }
    }
    void load(client);
    return () => {
      alive = false;
    };
  }, [client, sessionId, lead]);
  return result;
}
