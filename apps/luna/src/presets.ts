export interface Preset {
  baseUrl: string;
  envVar: string | null;
  defaultModel: string;
  sendReasoning?: boolean;
}

/** Временный минимум фазы 1; полный реестр провайдеров — фаза 2. */
export const PRESETS = {
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    envVar: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-chat",
    sendReasoning: true,
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    envVar: "OPENAI_API_KEY",
    defaultModel: "gpt-4.1",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    envVar: "OPENROUTER_API_KEY",
    defaultModel: "openai/gpt-4.1",
  },
  ollama: {
    baseUrl: "http://localhost:11434/v1",
    envVar: null,
    defaultModel: "qwen2.5-coder",
  },
} as const satisfies Record<string, Preset>;

export type PresetName = keyof typeof PRESETS;
export const isPresetName = (name: string): name is PresetName => Object.hasOwn(PRESETS, name);
