/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { PluginAction, PluginCard, ProfileRecord, ProfileRef } from "@luna/protocol";
import { useEffect, useId, useState } from "react";
import { scopes } from "./PluginReview.tsx";

export const profileKey = (ref: ProfileRef) => `${ref.scope}:${ref.id}`;

export function profileLabel(ref: ProfileRef, labels?: ReadonlyMap<string, string>) {
  return labels?.get(profileKey(ref)) ?? `${ref.id} · ${scopes[ref.scope]}`;
}

// Учитываем и уже выданные права, чтобы подпись не менялась после выбора.
export function profileLabels(records: ProfileRecord[]) {
  const groups = new Map<string, string[]>();
  for (const { spec, ref } of records) {
    const key = `${ref.scope}:${spec.name}`;
    const group = groups.get(key) ?? [];
    group.push(ref.id);
    groups.set(key, group);
  }
  const labels = new Map<string, string>();
  for (const { spec, ref } of records) {
    const ids = groups.get(`${ref.scope}:${spec.name}`) ?? [];
    let label = `${spec.name} · ${scopes[ref.scope]}`;
    if (ids.length > 1) {
      let length = 8;
      while (
        length < ref.id.length &&
        ids.some((id) => id !== ref.id && id.startsWith(ref.id.slice(0, length)))
      )
        length++;
      label += ` · ${ref.id.slice(0, length)}`;
    }
    labels.set(profileKey(ref), label);
  }
  return labels;
}

export function PluginAccess({
  client,
  sessionId,
  card,
  preview: showPreview,
  update,
}: {
  client: LunaClient;
  sessionId: string;
  card: PluginCard;
  preview: (action: PluginAction, names: ReadonlyMap<string, string>) => void;
  update: (() => void) | undefined;
}) {
  const [profiles, setProfiles] = useState<ProfileRecord[]>();
  const [selected, select] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    client.profiles(sessionId).then(
      (data) => {
        if (live) setProfiles(data.cards.map((c) => c.record));
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [client, sessionId]);
  const ref = { id: card.id, expectedRevision: card.revision };
  const names = profileLabels(profiles ?? []);
  const hintId = useId();
  const preview = (action: PluginAction) => showPreview(action, names);
  const granted = new Set(card.profiles.map(profileKey));
  const available = profiles?.filter(
    (p) => (p.ref.scope !== "builtin" || p.ref.id === "main") && !granted.has(profileKey(p.ref)),
  );
  const accessOnly = !update;
  const showPicker = !accessOnly || !card.profiles.length;
  const showHint =
    showPicker && profiles?.some(({ ref }) => ref.scope === "builtin" && ref.id !== "main");
  const target = available?.find((p) => profileKey(p.ref) === selected);
  return (
    <>
      <h3>Доступ профилей</h3>
      {failed && <p role="alert">Не удалось прочитать профили. Откройте пакет ещё раз.</p>}
      {!profiles && !failed && <p role="status">Загружаю профили…</p>}
      {!accessOnly && !card.profiles.length && !card.hasOtherGrants && (
        <p className="st-hint">Пока ни у одного профиля нет доступа.</p>
      )}
      {card.hasOtherGrants && <p className="st-hint">Есть доступ у профилей в других проектах.</p>}
      {card.profiles.map((profile) => (
        <div key={profileKey(profile)} className="ext-row">
          <span>{profileLabel(profile, names)}</span>
          <button
            type="button"
            className="btn"
            onClick={() => preview({ ...ref, action: "disable", profile })}
          >
            Отключить у профиля
          </button>
        </div>
      ))}
      {(!!card.profiles.length || (!accessOnly && card.hasOtherGrants)) && (
        <button
          type="button"
          className="btn"
          onClick={() => preview({ ...ref, action: "disable" })}
        >
          Отключить везде
        </button>
      )}
      {showPicker && !!available?.length && (
        <div className="pl-actions">
          <label className="st-field">
            Профиль
            <select
              className="st-input"
              aria-describedby={showHint ? hintId : undefined}
              value={selected}
              onChange={(e) => select(e.currentTarget.value)}
            >
              <option value="">Выберите профиль</option>
              {available.map((p) => (
                <option value={profileKey(p.ref)} key={profileKey(p.ref)}>
                  {profileLabel(p.ref, names)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!target}
            onClick={() => target && preview({ ...ref, action: "enable", profile: target.ref })}
          >
            Включить для профиля
          </button>
        </div>
      )}
      {showHint && (
        <p id={hintId} className="st-hint">
          Для встроенного специалиста создайте копию в разделе «Профили агентов» и выберите её
          здесь.
        </p>
      )}
      {update && (
        <div className="pl-actions">
          <button type="button" className="btn" onClick={update}>
            Обновить из файла
          </button>
          {card.rollback && (
            <button
              type="button"
              className="btn"
              onClick={() => preview({ ...ref, action: "rollback" })}
            >
              Откатить
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => preview({ ...ref, action: "remove" })}
          >
            Удалить
          </button>
        </div>
      )}
    </>
  );
}
