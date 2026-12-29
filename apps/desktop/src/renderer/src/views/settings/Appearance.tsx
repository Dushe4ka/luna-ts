/** @jsxImportSource react */
// Оформление окна хранится в localStorage, фоновый режим и автозапуск — в main.

import { useId, useState } from "react";
import type { LunaBridge } from "../../../../shared/bridge.ts";
import { ConstellationBackground } from "../../components/ConstellationBackground.tsx";
import type { Density } from "../../lib/constellation.ts";
import { OrbSettings, type OrbView } from "../../orb/OrbSettings.tsx";
import type { AppearanceApi } from "../../state/appearance.ts";
import { setSuggestAutomations, suggestAutomations } from "../../state/automationSuggestions.ts";
import type { ThemeMode } from "../../state/theme.ts";
import { BackgroundControls } from "./BackgroundControls.tsx";
import { SectionHead, Switch } from "./controls.tsx";

const THEMES: readonly { value: ThemeMode; label: string }[] = [
  { value: "system", label: "Система" },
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
  bridge?: LunaBridge | undefined;
  theme: ThemeControl;
}

export function Appearance({
  bridge = window.luna,
  theme,
  appearance,
  setAppearance,
}: AppearanceProps) {
  const ids = useId();
  const [view, show] = useState<OrbView | "window">("window");
  const [offers, setOffers] = useState(suggestAutomations);
  const panel = view !== "window" && view !== "icon";
  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead id={`${ids}-title`} title="Внешний вид" />
      <div className="orb-settings">
        <fieldset aria-label="Разделы внешнего вида" className="appearance-tabs">
          <button type="button" aria-pressed={view === "window"} onClick={() => show("window")}>
            Окно и фон
          </button>
          <button type="button" aria-pressed={view === "icon"} onClick={() => show("icon")}>
            Значок
          </button>
          <button type="button" aria-pressed={panel} onClick={() => show("input")}>
            Быстрая панель
          </button>
        </fieldset>
        {view === "window" && (
          <div className="orb-layout">
            <div className="orb-controls">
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
              <Switch
                label="Предлагать автоматизации в чате"
                hint="Если выключить, Луна предложит схему только по вашей просьбе."
                checked={offers}
                onChange={(value) => {
                  setOffers(value);
                  setSuggestAutomations(value);
                }}
              />
              {bridge?.backgroundGet && bridge.backgroundSet && bridge.platform !== "linux" && (
                <BackgroundControls
                  platform={bridge.platform}
                  read={bridge.backgroundGet}
                  save={bridge.backgroundSet}
                />
              )}
            </div>
            <div className="orb-demo">
              <div className="orb-line">
                <strong>Предпросмотр</strong>
              </div>
              <div className="orb-desk appearance-chat">
                <ConstellationBackground
                  enabled={appearance.background}
                  density={appearance.density}
                  still={appearance.reduceMotion}
                />
                <div>Что у нас на сегодня?</div>
                <div>
                  <strong>Luna</strong>
                  <br />В 11:00 встреча с командой. После обеда — проверка макетов.
                </div>
              </div>
            </div>
          </div>
        )}
        <OrbSettings view={view} show={show} reduceMotion={appearance.reduceMotion} />
      </div>
    </section>
  );
}
