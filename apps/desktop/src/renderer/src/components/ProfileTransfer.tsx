/** @jsxImportSource react */

import type { ProfileCard, ProfileRef, ProfileSpec } from "@luna/protocol";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { recipientRoles } from "../state/profile-roles.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { ProfileAvatar } from "./ProfileAvatar.tsx";

const tools = { read: "чтение", write: "изменение файлов", shell: "терминал", canvas: "холст" };
export function accessText(capabilities: ProfileSpec["capabilities"]) {
  return capabilities.map((key) => tools[key]).join(", ") || "без работы с файлами";
}
export function ProfileRecipients({ recipients }: { recipients: ProfileCard["recipients"] }) {
  return (
    <div className="profile-recipients">
      {recipients.map((r) => (
        <div key={JSON.stringify(r)}>
          <bdi>{r.model}</bdi> · {r.provider} · {recipientRoles(r.role)}
          <div dir="ltr">{r.address}</div>
        </div>
      ))}
    </div>
  );
}

type Props = {
  previous: string;
  profile?: ProfileRef;
  avatar?: number | undefined;
  name: string;
  recipients: ProfileCard["recipients"];
  capabilities: ProfileSpec["capabilities"];
  history: boolean;
  error?: string;
  busy: boolean;
  onCancel: () => void;
  onProceed: (summary?: string) => void;
};

export function ProfileTransfer({
  previous,
  profile,
  avatar,
  name,
  recipients,
  capabilities,
  history,
  busy,
  error,
  onProceed,
  onCancel,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [summary, setSummary] = useState("");
  const hint = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);
  return (
    <ConfirmDialog
      title={
        history
          ? "Сменить профиль чата?"
          : editing
            ? "Что передать в новый чат?"
            : "Нужен новый чат"
      }
      message={
        history
          ? "Luna не может сверить прежнюю учётную запись. При следующей отправке текущая учётная запись получит историю этого чата."
          : "Luna не может подтвердить, что история останется у прежних получателей. Переписка, вложения и черновик сохранятся здесь."
      }
      confirmDisabled={busy || (editing && !summary.trim())}
      confirmLabel={
        history ? "Применить к чату" : editing ? "Перейти с черновиком" : "Начать пустой чат"
      }
      onCancel={onCancel}
      onConfirm={() => onProceed(editing ? summary : undefined)}
    >
      <div className="profile-transfer">
        {error && <span role="alert">{error}</span>}
        <div className="profile-transfer__target">
          <ProfileAvatar profile={profile} avatar={avatar} />
          <div>
            <strong>
              <bdi>{name}</bdi>
            </strong>
            {recipients[0] && (
              <div className="st-hint">
                <bdi>{recipients[0].model}</bdi>
              </div>
            )}
          </div>
        </div>
        <details>
          <summary className="disclosure" tabIndex={0}>
            Получатели и права
          </summary>
          <div>
            Сейчас — <bdi>{previous}</bdi>
          </div>
          <ProfileRecipients recipients={recipients} />
          <div>
            Возможности профиля — {accessText(capabilities)}. Инструкции проекта сохраняются.
          </div>
        </details>
        {!history &&
          (editing ? (
            <label className="st-field">
              Текст сводки
              <textarea
                ref={field}
                className="st-input"
                aria-label="Текст сводки"
                aria-describedby={hint}
                rows={5}
                maxLength={8000}
                disabled={busy}
                value={summary}
                onChange={(e) => setSummary(e.currentTarget.value)}
                placeholder="Напишите итог или вставьте нужный фрагмент чата"
              />
              <span className="st-hint" id={hint}>
                Отправите сами после проверки. Команды и @упоминания останутся текстом.
              </span>
            </label>
          ) : (
            <button className="btn" type="button" disabled={busy} onClick={() => setEditing(true)}>
              Подготовить сводку
            </button>
          ))}
      </div>
    </ConfirmDialog>
  );
}
