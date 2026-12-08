import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

// Workspace-пакеты бандлим внутрь сборки: Electron не резолвит их из node_modules.
const bundled = ["@luna/client", "@luna/react", "@luna/protocol"];

export default defineConfig({
  main: {
    build: { externalizeDeps: { exclude: bundled } },
  },
  preload: {
    // sandbox-preload не может require() сторонние модули: один бандл.
    // и обязан быть CommonJS (.cjs): ESM-preload в sandbox не загружается.
    build: {
      externalizeDeps: false,
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    plugins: [react()],
  },
});
