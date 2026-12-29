import { ServerError } from "@luna/client";
import { MaterialReading } from "@luna/protocol";
import type { Item } from "@luna/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionCache } from "../state/session-cache.ts";
import { versionChoices } from "../state/threads.ts";
import { openAutomation, turnRecipe } from "./ChatSchedules.tsx";
import type { MessageActions } from "./MessageActions.tsx";
import { jumpTo, type ThreadNav } from "./TurnTrail.tsx";

type Question = Extract<Item, { kind: "user" }>;

export function useMessageActions(
  nav: ThreadNav | undefined,
  cache: SessionCache | null,
  items: readonly Item[],
  disabled: boolean,
) {
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const live = useRef(false);
  const section = useRef<HTMLElement>(null);
  const jumped = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const row = nav?.current;
  const rows = nav?.rows;
  const target = nav?.jump;
  const completed = useMemo(() => {
    const result = new Map<Question, boolean>();
    let question: Question | undefined;
    for (const item of items) {
      if (item.kind === "user") question = item.turnId ? item : undefined;
      else if (
        question &&
        item.kind === "assistant" &&
        item.done &&
        !item.scheduledStart &&
        item.text.trim()
      ) {
        result.set(
          question,
          !!question.materials?.length ||
            /файл|таблиц|\.(csv|xlsx|pdf|txt|docx)\b/iu.test(`${question.text} ${item.text}`),
        );
        question = undefined;
      }
    }
    return result;
  }, [items]);
  const scope = completed.size ? row?.id : undefined;
  const [available, setAvailable] = useState<{ cache: SessionCache; id: string } | null>(null);
  useEffect(() => {
    setAvailable(null);
    if (!scope || !cache || cache.disposed || typeof cache.client.automations !== "function")
      return;
    const controller = new AbortController();
    void cache.client
      .automations(scope)
      .available(controller.signal)
      .then(
        (ok) => {
          if (ok && !controller.signal.aborted) setAvailable({ cache, id: scope });
        },
        () => {},
      );
    return () => controller.abort();
  }, [scope, cache]);
  const alternatives = useMemo(() => {
    const indices = new Set<number>();
    const chat = row?.thread?.chatId ?? row?.id;
    for (const r of rows ?? []) {
      if (r.thread?.chatId === chat && r.thread?.editIndex !== undefined)
        indices.add(r.thread.editIndex);
    }
    const choices = new Map<number, ReturnType<typeof versionChoices>>();
    if (rows && row && indices.size) {
      const family = rows.filter((r) => (r.thread?.chatId ?? r.id) === chat);
      for (const index of indices) choices.set(index, versionChoices(family, row, index));
    }
    return choices;
  }, [row, rows]);
  const questions = useMemo(
    () =>
      alternatives.size || target
        ? items.filter((i): i is Question => i.kind === "user" && !!i.turnId)
        : [],
    [items, alternatives, target],
  );
  const positions = useMemo(
    () => new Map(questions.map((question, index) => [question, index])),
    [questions],
  );
  useEffect(() => {
    if (!target || jumped.current) return;
    const question =
      "index" in target
        ? questions[target.index]
        : questions.find((q) => q.turnId === target.turnId);
    if (!question) return;
    const user = Array.from(
      section.current?.querySelectorAll<HTMLElement>("[data-user-id]") ?? [],
    ).find((el) => el.dataset.userId === question.id);
    const node =
      "turnId" in target
        ? (Array.from(
            section.current?.querySelectorAll<HTMLElement>("[data-answer-id]") ?? [],
          ).find((el) => el.dataset.answerId === question.id) ?? user)
        : user;
    if (!node) return;
    const frame = requestAnimationFrame(() => {
      node.scrollIntoView?.({ block: "turnId" in target ? "start" : "center" });
      jumped.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [target, questions]);

  async function create(item: Question, text?: string) {
    if (!nav || !row || !cache || cache.disposed || disabled || lock.current || !item.turnId)
      throw new Error("unavailable");
    lock.current = true;
    setPending(true);
    let detached: string | undefined;
    try {
      const fork = await cache.client.forkConversation(
        row.id,
        row.workdir,
        item.turnId,
        text === undefined ? "branch" : "edit",
      );
      const open = () => {
        if (!live.current || cache.disposed) return;
        nav.open({
          id: fork.id,
          workdir: row.workdir,
          ...(row.projectRoot && { projectRoot: row.projectRoot }),
        });
      };
      if (text === undefined) {
        open();
        return;
      }
      if (!live.current || cache.disposed) return;
      const materials = fork.materials ?? [];
      if (materials.length !== (item.materials?.length ?? 0)) throw new Error("missing_attachment");
      const readings: Record<string, MaterialReading> = {};
      for (const m of materials) {
        const value = MaterialReading.safeParse(m.reading).data;
        if (value) readings[m.id] = value;
      }
      const store = cache.open(fork.id, row.workdir, false, true);
      detached = fork.id;
      await cache.whenLoaded(store);
      if (!live.current || cache.disposed) return;
      // До подтверждения сервером редактор со старой историей остаётся на месте.
      const accepted = () => {
        if (detached) {
          detached = undefined;
          open();
        }
      };
      const result = await store.send(text, {
        expectedProfile: fork.expectedProfile,
        materials,
        materialIds: materials.map((m) => m.id),
        ...(Object.keys(readings).length ? { materialReadings: readings } : {}),
        clientMessageId: crypto.randomUUID(),
        onAccepted: accepted,
      });
      if (result?.status === "accepted") accepted();
      else if (detached) {
        if (result?.status === "rejected") throw result.error ?? new Error("edit_rejected");
        throw new ServerError("edit_unknown", { code: "edit_unknown" });
      }
    } finally {
      if (detached) cache.leave(detached, row.workdir);
      lock.current = false;
      if (live.current) setPending(false);
    }
  }
  const actions: MessageActions = {
    disabled: disabled || pending || !row || !cache,
    fork: (item) => create(item),
    edit: (item, text) => create(item, text),
    versions: (item) => {
      if (!nav || !row) return null;
      const file = completed.get(item);
      const automation =
        file !== undefined && cache && available?.cache === cache && available.id === row.id
          ? {
              file,
              create: async () => {
                if (disabled || lock.current || cache.disposed || !live.current)
                  throw Error("unavailable");
                lock.current = true;
                try {
                  const draft = await cache.client
                    .automations(row.id)
                    .createDraft(turnRecipe(file, crypto.randomUUID()));
                  if (live.current && !cache.disposed) openAutomation(draft.automationId);
                } finally {
                  lock.current = false;
                }
              },
            }
          : null;
      const single = automation ? { index: 0, total: 1, select: () => {}, automation } : null;
      if (!alternatives.size) return single;
      const index = positions.get(item);
      if (index === undefined) return single;
      const choices = alternatives.get(index);
      if (!choices) return single;
      return {
        ...(automation && { automation }),
        index: choices.index,
        total: choices.ids.length,
        select: (n) => {
          const next = nav.rows.find((r) => r.id === choices.ids[n]);
          if (next) jumpTo(nav, next, { index });
        },
      };
    },
  };
  return { section, actions: nav ? actions : null };
}
