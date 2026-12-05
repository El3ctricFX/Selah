// src/ZoomIndicator.tsx
import { useEffect, useRef, useState } from "react";
import { Minus, Plus, Search } from "lucide-react";
import { getZoom, zoomIn, zoomOut, resetZoom, ZOOM_EVENT } from "./appZoom";

export default function ZoomIndicator() {
    const [zoom, setZoom] = useState(getZoom());
    const [open, setOpen] = useState(false);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hovered = useRef(false);

    const arm = () => {
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
            if (!hovered.current) setOpen(false);
        }, 3500);
    };

    useEffect(() => {
        const onChange = (e: Event) => {
            setZoom((e as CustomEvent).detail);
            setOpen(true);
            arm();
        };
        const onSilent = (e: Event) => setZoom((e as CustomEvent).detail);
        window.addEventListener(ZOOM_EVENT, onChange);
        window.addEventListener(ZOOM_EVENT + "-silent", onSilent);
        return () => {
            window.removeEventListener(ZOOM_EVENT, onChange);
            window.removeEventListener(ZOOM_EVENT + "-silent", onSilent);
            if (timer.current) clearTimeout(timer.current);
        };
    }, []);

    const pct = Math.round(zoom * 100);
    // Cancel the webview zoom so the indicator stays a constant size.
    const counter: React.CSSProperties = {
        transform: `scale(${1 / zoom})`,
        transformOrigin: "top right",
    };

    const btn =
    "flex items-center justify-center w-6 h-6 rounded text-gray-300 hover:text-gray-100 hover:bg-[#2a3136] transition-colors cursor-pointer";

        return (
            <>
            {open && (
                <div className="fixed top-3 right-3 z-[1100]" style={counter} data-no-marquee>
                <div
                data-menu
                className="flex items-center gap-1 bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl px-2 py-1.5"
                onMouseEnter={() => { hovered.current = true; if (timer.current) clearTimeout(timer.current); }}
                onMouseLeave={() => { hovered.current = false; arm(); }}
                >
                <button type="button" className={btn} onClick={() => void zoomOut()} title="Zoom out (Ctrl -)">
                <Minus size={13} />
                </button>
                <span className="text-xs text-gray-100 tabular-nums w-11 text-center">{pct}%</span>
                <button type="button" className={btn} onClick={() => void zoomIn()} title="Zoom in (Ctrl +)">
                <Plus size={13} />
                </button>
                <button
                type="button"
                onClick={() => void resetZoom()}
                disabled={pct === 100}
                className="ml-1 px-2 h-6 text-xs rounded border border-[#30363d] text-gray-200 hover:bg-[#2a3136] disabled:opacity-40 disabled:cursor-default cursor-pointer"
                title="Reset to 100% (Ctrl 0)"
                >
                Reset
                </button>
                </div>
                </div>
            )}

            {!open && pct !== 100 && (
                <div className="fixed bottom-3 z-[90]" style={{ right: "3.5rem", transform: `scale(${1 / zoom})`, transformOrigin: "bottom right" }}>
                <button
                type="button"
                onClick={() => { setOpen(true); arm(); }}
                className="flex items-center gap-1 px-2 py-1 rounded bg-[#1e2327] border border-[#2a3136] text-[11px] text-gray-400 hover:text-gray-100 cursor-pointer opacity-70 hover:opacity-100 transition-opacity"
                title="Zoom settings"
                >
                <Search size={11} /> {pct}%
                </button>
                </div>
            )}
            </>
        );
}
