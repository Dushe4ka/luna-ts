/** @jsxImportSource react */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/workshop.css";
import "./styles/chat.css";
import "./styles/settings.css";
import "./styles/wizard.css";
import { App } from "./App.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("Нет корневого элемента #root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
