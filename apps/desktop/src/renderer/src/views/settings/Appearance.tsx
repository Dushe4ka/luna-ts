/** @jsxImportSource react */
// Настройки → «Внешний вид»: тема, фон «Созвездия», густота звёзд, «меньше движения». Это
// настройки окна (localStorage), не агента.
import { useId } from "react";
import type { Density } from "../../lib/constellation.ts";
import { OrbSettings } from "../../orb/OrbSettings.tsx";
import type { AppearanceApi } from "../../state/appearance.ts";
import type { ThemeMode } from "../../state/theme.ts";
import { Card, SectionHead, Switch } from "./controls.tsx";

const THEMES: readonly { value: ThemeMode; label: string }[] = [
  { value: "system", label: "Как в системе" },
  { value: "dark", label: "Ночь" },
  { value: "light", label: "Рассвет" },
];

const DENSITIES: readonly { value: Density; label: string }[] = [
  { value: "few", label: "Редко" },
  { value: "medium", label: "Средне" },
  { value: "many", label: "Густо" },
];

export interface ThemeControl {
  mode: ThemeMode;
  setMode: (mode: ThemeMode) => void;
}

interface AppearanceProps extends AppearanceApi {
  theme: ThemeControl;
}

export function Appearance({ theme, appearance, setAppearance }: AppearanceProps) {
  const ids = useId();
  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead id={`${ids}-title`} title="Внешний вид" />
      <div className="st-fields">
        <Card>
          <fieldset className="st-group">
            <legend className="st-label">Тема</legend>
            <div className="st-radios st-radios--inline">
              {THEMES.map((item) => (
                <label key={item.value} className="st-radio">
                  <input
                    type="radio"
                    name={`${ids}-theme`}
                    value={item.value}
                    checked={theme.mode === item.value}
                    onChange={() => theme.setMode(item.value)}
                  />
                  {item.label}
                </label>
              ))}
            </div>
          </fieldset>
        </Card>
        <Card>
          <Switch
            label="Фон «Созвездия»"
            checked={appearance.background}
            onChange={(background) => setAppearance({ background })}
          />
          <fieldset className="st-group" disabled={!appearance.background}>
            <legend className="st-label">Густота звёзд</legend>
            <div className="st-radios st-radios--inline">
              {DENSITIES.map((item) => (
                <label key={item.value} className="st-radio">
                  <input
                    type="radio"
                    name={`${ids}-density`}
                    value={item.value}
                    checked={appearance.density === item.value}
                    onChange={() => setAppearance({ density: item.value })}
                  />
                  {item.label}
                </label>
              ))}
            </div>
          </fieldset>
          <Switch
            label="Меньше движения"
            hint="Без анимаций; фон — один неподвижный кадр."
            checked={appearance.reduceMotion}
            onChange={(reduceMotion) => setAppearance({ reduceMotion })}
          />
        </Card>
        <OrbSettings reduceMotion={appearance.reduceMotion} />
      </div>
    </section>
  );
}
