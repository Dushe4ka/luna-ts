/** @jsxImportSource react */

import type { ProfileRef } from "@luna/protocol";
import blue from "./profile-avatars/0.svg";
import turquoise from "./profile-avatars/1.svg";
import coral from "./profile-avatars/2.svg";
import violet from "./profile-avatars/3.svg";
import green from "./profile-avatars/4.svg";
import pink from "./profile-avatars/5.svg";
import gold from "./profile-avatars/6.svg";
import "./ProfileAvatar.css";

// Порядок и исходные SVG из docs/prototypes/d7-profiles/icons.js.
const portraits = [blue, turquoise, coral, violet, green, pink, gold];
const builtins = new Map([
  ["main", 0],
  ["analyst", 1],
  ["author", 2],
  ["developer", 3],
  ["researcher", 4],
  ["designer", 5],
  ["tester", 6],
  ["reviewer", 6],
]);

const tones = ["accent", "success", "danger", "ai", "success", "full-access", "warning"] as const;

export function profileTone(profile?: ProfileRef, avatar?: number) {
  return `var(--${tones[profileAvatarIndex(profile, avatar)]})`;
}

/** Старые профили сохраняют портрет при переименовании и смене ревизии. */
export function profileAvatarIndex(profile?: ProfileRef, avatar?: number): number {
  if (avatar !== undefined && Number.isInteger(avatar) && avatar >= 0 && avatar < portraits.length)
    return avatar;
  if (!profile) return 0;
  const preset = profile.scope === "builtin" ? builtins.get(profile.id) : undefined;
  if (preset !== undefined) return preset;
  let hash = 0;
  for (const char of `${profile.scope}:${profile.id}`) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  }
  return hash % portraits.length;
}

export function ProfileAvatar({
  avatar,
  profile,
  size = 32,
}: {
  avatar?: number | undefined;
  profile?: ProfileRef | undefined;
  size?: number;
}) {
  const index = profileAvatarIndex(profile, avatar);
  return (
    <img
      className="profile-avatar"
      src={portraits[index]}
      width={size}
      height={size}
      alt=""
      draggable={false}
    />
  );
}
