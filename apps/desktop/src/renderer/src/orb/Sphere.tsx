/** @jsxImportSource react */
import type { CSSProperties } from "react";
import type { OrbPrefs, OrbStatus } from "../../../shared/orb.ts";
import "./Sphere.css";

/** Декоративная часть кнопки. Подпись и обработчики принадлежат обёртке. */
export function Sphere({ prefs, status }: { prefs: OrbPrefs; status: OrbStatus }) {
  const style = {
    width: prefs.size,
    height: prefs.size,
    "--halo": prefs.glow / 100,
    "--strength": prefs.intensity / 100,
    "--tempo": 1.5 - prefs.intensity / 100,
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className="orb-sphere"
      data-style={prefs.style}
      data-status={status}
      data-animate={prefs.motion && prefs.intensity > 0 && status !== "paused"}
      style={style}
    >
      <span className="orb-halo" />
      <span className="orb-core" />
    </span>
  );
}
