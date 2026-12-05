import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initAppZoom } from "./appZoom";

initAppZoom();
import NoteWindow from "./NoteWindow";

const params = new URLSearchParams(window.location.search);
const note = params.get("note");
const vault = params.get("vault");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
  {note && vault ? <NoteWindow notePath={note} vaultPath={vault} /> : <App />}
  </React.StrictMode>,
);
