import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/base.css";
import { App } from "./App";
import { restoreLastPalette } from "./lib/palettes";

restoreLastPalette();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
