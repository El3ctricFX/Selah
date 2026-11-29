// src/cleanupFeature.ts
import { useEffect, useState } from "react";

const KEY = "cleanup-feature-enabled";

export function cleanupFeatureEnabled(): boolean {
    try { return localStorage.getItem(KEY) === "true"; } catch { return false; }
}

export function setCleanupFeatureEnabled(on: boolean): void {
    try { localStorage.setItem(KEY, String(on)); } catch {}
    window.dispatchEvent(new Event("cleanup-feature-changed"));
}

export function useCleanupFeature(): boolean {
    const [on, setOn] = useState(cleanupFeatureEnabled);
    useEffect(() => {
        const fn = () => setOn(cleanupFeatureEnabled());
        window.addEventListener("cleanup-feature-changed", fn);
        return () => window.removeEventListener("cleanup-feature-changed", fn);
    }, []);
    return on;
}
