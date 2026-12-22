/** @jsxImportSource react */
import { type ImportReview, type PluginCard, partId } from "@luna/protocol";

const skills = {
  minutes: ["ai", "M4 4h16v13H9l-5 4zM8 9h8M8 13h5"],
  tables: ["success", "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11"],
  documents: ["accent", "M8 3h12v14H8zM4 7v14h12M11 8h6M11 12h4"],
  review: ["warning", "m7 5-5 5 5 5m10-10 5 5-5 5M9 17l3 3 5-6"],
  research: ["accent", "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0zm-2 5 6 6M7 10l2 2 4-4"],
  writing: ["full-access", "M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4M13 21h8"],
  logs: ["success", "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4"],
  planning: ["ai", "M3 6h18v15H3zM8 3v5m8-5v5M3 11h18M7 16h4m3 0h3"],
};
const symbols = {
  ...skills,
  higgsfield: ["full-access", "M3 5h18v14H3zM3 15l5-5 6 6 3-3 4 4M16 9h.1"],
  notion: ["text", "M4 4h16v16H4zM9 16V8l6 8V8"],
  linear: ["ai", "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM5 6l13 13M3 10l11 11M4 16l4 4"],
  context7: ["success", "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14M9 10h6l-3 6"],
};
const tones = ["accent", "ai", "success", "warning", "full-access"];

export function PluginIcon({ name, curated }: { name: string; curated?: string | undefined }) {
  const symbol =
    curated && Object.hasOwn(symbols, curated) ? symbols[curated as keyof typeof symbols] : null;
  const index = Array.from(name).reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return (
    <span
      className="pl-icon"
      data-tone={symbol?.[0] ?? tones[index % tones.length]}
      aria-hidden="true"
    >
      {symbol ? (
        <svg
          aria-hidden="true"
          width="22"
          height="22"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.75"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={symbol[1]} />
        </svg>
      ) : (
        Array.from(name.trim())[0]?.toUpperCase()
      )}
    </span>
  );
}

/** Только локальная запись из серверного каталога с тем же составом после проверки. */
export function initialSkills(card: PluginCard, review: ImportReview) {
  if (
    !card.curated ||
    !Object.hasOwn(skills, card.curated) ||
    card.installed ||
    card.remoteUrl ||
    review.replacement ||
    review.issues.length ||
    !review.parts.length ||
    review.parts.length !== card.parts.length ||
    review.parts.length > 128
  )
    return [];
  const expected = new Set(card.parts.map(partId));
  return review.parts.every(
    (p) => p.kind === "skill" && !p.issue && !p.requiresParts?.length && expected.delete(partId(p)),
  )
    ? review.parts.map(partId)
    : [];
}
