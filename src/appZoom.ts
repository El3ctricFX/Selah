// src/appZoom.ts
import { getCurrentWebview } from "@tauri-apps/api/webview";

export const ZOOM_EVENT = "app-zoom-changed";
const KEY = "selah-zoom";
const LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

let zoom = (() => {
    try {
        const v = parseFloat(localStorage.getItem(KEY) || "");
        return Number.isFinite(v) ? Math.min(3, Math.max(0.5, v)) : 1;
    } catch { return 1; }
})();

export function getZoom(): number { return zoom; }

async function apply(next: number, silent = false) {
    zoom = next;
    try { localStorage.setItem(KEY, String(zoom)); } catch {}
    try { await getCurrentWebview().setZoom(zoom); }
    catch (e) { console.warn("[zoom] setZoom failed:", e); }
    if (!silent) window.dispatchEvent(new CustomEvent(ZOOM_EVENT, { detail: zoom }));
    else window.dispatchEvent(new CustomEvent(ZOOM_EVENT + "-silent", { detail: zoom }));
}

export const zoomIn = () =>
apply(LEVELS.find((l) => l > zoom + 0.001) ?? LEVELS[LEVELS.length - 1]);
export const zoomOut = () =>
apply([...LEVELS].reverse().find((l) => l < zoom - 0.001) ?? LEVELS[0]);
export const resetZoom = () => apply(1);

export function initAppZoom(): () => void {
    void apply(zoom, true);
    const onKey = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (e.key === "+" || e.key === "=" || e.code === "NumpadAdd") {
            e.preventDefault(); e.stopPropagation(); void zoomIn();
        } else if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
            e.preventDefault(); e.stopPropagation(); void zoomOut();
        } else if (e.key === "0" || e.code === "Numpad0") {
            e.preventDefault(); e.stopPropagation(); void resetZoom();
        }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
}
