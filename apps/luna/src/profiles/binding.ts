import { type LeadProfile, ProfileBinding, type ProfileRecord } from "@luna/protocol";

/** Только отсутствие поля означает старый чат без выбранного профиля. */
export function readBinding(meta: Record<string, unknown>): ProfileBinding | null {
  if (!Object.hasOwn(meta, "leadProfile")) return null;
  const parsed = ProfileBinding.safeParse(meta.leadProfile);
  if (!parsed.success) throw new Error("profile_invalid");
  return parsed.data;
}

/** Каталог задаёт только статус. Имя и выбор принадлежат снимку чата. */
export function displayBinding(binding: ProfileBinding, records: ProfileRecord[]): LeadProfile {
  const { ref, revision, spec } = binding.record;
  const current = records.find((r) => r.ref.scope === ref.scope && r.ref.id === ref.id);
  return {
    name: spec.name,
    ...(spec.avatar !== undefined ? { avatar: spec.avatar } : {}),
    ref,
    revision,
    reviewId: binding.reviewId,
    status: !current ? "removed" : current.revision === revision ? "ready" : "changed",
  };
}
