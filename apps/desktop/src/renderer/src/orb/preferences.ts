import { useCallback, useEffect, useState } from "react";
import { type OrbPrefs, orbPrefs } from "../../../shared/orb.ts";

const key = "luna.orb";
const changed = "luna-orb-change";
function read(): OrbPrefs {
  try {
    return orbPrefs(JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return orbPrefs(null);
  }
}
export function useOrbPrefs(): [OrbPrefs, (p: OrbPrefs) => void] {
  const [value, setValue] = useState(read);
  useEffect(() => {
    const receive = (event: Event) => setValue((event as CustomEvent<OrbPrefs>).detail);
    window.addEventListener(changed, receive);
    return () => window.removeEventListener(changed, receive);
  }, []);
  const update = useCallback((raw: OrbPrefs) => {
    const prefs = orbPrefs(raw);
    try {
      window.localStorage.setItem(key, JSON.stringify(prefs));
    } catch {
      /* Keep session preferences. */
    }
    window.dispatchEvent(new CustomEvent(changed, { detail: prefs }));
  }, []);
  return [value, update];
}

export interface Dictation {
  lang: string;
  processLocally: boolean;
  start(): void;
  abort(): void;
  onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onend: () => void;
  onerror: () => void;
}
interface Engine {
  new (): Dictation;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
}
export function localEngine() {
  const host = window as Window & { SpeechRecognition?: Engine; webkitSpeechRecognition?: Engine };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition;
}
// Never send speech to a remote recognizer or prompt while probing devices.
export function useMicAvailable() {
  const [available, set] = useState(false);
  useEffect(() => {
    const media = navigator.mediaDevices;
    const engine = localEngine();
    if (!media || !engine?.available || !("processLocally" in engine.prototype)) return;
    let generation = 0;
    let permission: PermissionStatus | undefined;
    const refresh = async () => {
      const id = ++generation;
      try {
        const devices = await media.enumerateDevices();
        const usable =
          devices.some((d) => d.kind === "audioinput") &&
          permission?.state !== "denied" &&
          (await engine.available?.({ langs: ["ru-RU"], processLocally: true })) === "available";
        if (id === generation) set(usable);
      } catch {
        if (id === generation) set(false);
      }
    };
    let active = true;
    void navigator.permissions
      ?.query({ name: "microphone" as PermissionName })
      .then((p) => {
        if (!active) return;
        permission = p;
        p.addEventListener("change", refresh);
        void refresh();
      })
      .catch(() => {});
    void refresh();
    media.addEventListener("devicechange", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      generation++;
      media.removeEventListener("devicechange", refresh);
      permission?.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return available;
}
