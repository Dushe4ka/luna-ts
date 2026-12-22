import { type LunaClient, ServerError } from "@luna/client";
import type { ProfileCard, ProfileChoice, TurnAuthor } from "@luna/protocol";
import { useMemo, useRef, useState } from "react";
import { MAIN_AUTHOR, type OrbProfileResult, type OrbSpeakers } from "../../../shared/orb.ts";
import type { OpenTask, RailItem } from "../state/projects.ts";

type Selection = ProfileChoice & TurnAuthor;
function selection(card: ProfileCard): Selection {
  const { ref, revision, spec } = card.record;
  return { ref, revision, reviewId: card.reviewId, name: spec.name, avatar: spec.avatar };
}
function identity({ ref, name, avatar }: TurnAuthor): TurnAuthor {
  return { ref, name, avatar };
}

export function useOrbProfiles(
  client: LunaClient | null,
  project: RailItem | undefined,
  task: OpenTask | null,
  source: OpenTask | null,
  author: TurnAuthor | undefined,
  busy: boolean,
) {
  const [saved, setSaved] = useState<{
    project: string;
    task: string | null;
    profile: Selection | null;
  }>();
  const scope = project?.key;
  const id = task?.id ?? null;
  const current = saved && saved.project === scope && saved.task === id ? saved.profile : null;
  const generation = useRef(0);
  const applying = useRef(false);
  // Ключ имеет силу только для открытого списка в этом проекте и этой задаче.
  const menu = useRef<
    { scope: string; id: string | null; cards: Map<string, Selection> } | undefined
  >(undefined);
  const speakers = useMemo<OrbSpeakers>(
    () => ({
      lead: current ? identity(current) : MAIN_AUTHOR,
      ...(author ? { author: identity(author) } : {}),
    }),
    [current, author],
  );
  function remember(projectKey: string, taskId: string | null, profile: Selection | null) {
    generation.current++;
    menu.current = undefined;
    setSaved({ project: projectKey, task: taskId, profile });
  }
  async function refreshProfile() {
    if (!client || !task || !scope || applying.current) return;
    const ticket = ++generation.current;
    try {
      const state = await client.state(task.id, task.workdir);
      if (ticket === generation.current) remember(scope, task.id, state.lead_profile ?? null);
    } catch {
      // Сервер всё равно сверит expectedProfile перед следующим ходом.
    }
  }
  async function profiles(key?: string): Promise<OrbProfileResult> {
    if (!client || !project?.exists || !scope)
      return { error: "Проверьте подключение и доступ к проекту." };
    if (busy || applying.current) return { error: "Дождитесь окончания работы агента." };
    const stale = { error: "Список изменился. Откройте выбор профиля ещё раз." };
    try {
      if (key === undefined) {
        const ticket = ++generation.current;
        const context = project.workdir && source?.workdir === project.workdir ? source.id : null;
        const { cards } = await client.profiles(id ?? context);
        if (ticket !== generation.current) return stale;
        const choices = new Map<string, Selection>();
        const options = cards.map((card) => {
          const profile = selection(card);
          const key = crypto.randomUUID();
          const disabled = !!(card.blocked.length || card.missing.length);
          if (!disabled) choices.set(key, profile);
          const active = current
            ? current.reviewId === profile.reviewId &&
              current.ref.scope === profile.ref.scope &&
              current.ref.id === profile.ref.id
            : profile.ref.scope === "builtin" && profile.ref.id === "main";
          return { ...identity(profile), key, disabled, active };
        });
        menu.current = { scope, id, cards: choices };
        return { options };
      }
      const list = menu.current;
      const card = list?.cards.get(key);
      if (!list || list.scope !== scope || list.id !== id || !card) return stale;
      applying.current = true;
      generation.current++;
      menu.current = undefined;
      const { ref, revision, reviewId } = card;
      const applied = id
        ? selection(
            await client.applyProfile(id, { ref, revision, reviewId }, current?.reviewId ?? null),
          )
        : card;
      remember(scope, id, applied);
      return { applied: true };
    } catch (e) {
      const code = e instanceof ServerError ? e.code : undefined;
      if (code === "profile_confirm_history" || code === "profile_new_chat_required") {
        return {
          openChat: true,
          error:
            code === "profile_confirm_history"
              ? "Для смены профиля подтвердите доступ к истории в большом окне."
              : "Этому профилю нужен отдельный чат. Выберите его в большом окне.",
        };
      }
      if (code === "profile_conflict") return stale;
      return { error: "Не удалось выбрать профиль. Проверьте модель и подключения." };
    } finally {
      if (key !== undefined) applying.current = false;
    }
  }
  return {
    speakers,
    profiles,
    refreshProfile,
    applying,
    expected: current?.reviewId ?? null,
    choice: current
      ? { ref: current.ref, revision: current.revision, reviewId: current.reviewId }
      : undefined,
    created: (projectKey: string, taskId: string) => remember(projectKey, taskId, current),
  };
}
