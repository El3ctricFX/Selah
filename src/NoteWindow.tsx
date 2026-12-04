import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Editor from "./Editor";
import { useTheme, setThemeVaultPath } from "./theme";
import { setTemplateVault } from "./templates";
import { loadPlugins } from "./plugins";
import { flushAll } from "./flushRegistry";
import "./App.css";

const baseName = (p: string) => p.replace(/\\/g, "/").split("/").pop() || p;

export default function NoteWindow({
    vaultPath,
    notePath,
}: {
    vaultPath: string;
    notePath: string;
}) {
    useTheme();
    const [ready, setReady] = useState(false);
    const [note, setNote] = useState({ path: notePath, name: baseName(notePath) });

    // Theme + plugins must be loaded BEFORE the editor mounts, because the
    // editor reads plugin block specs once at creation.
    useEffect(() => {
        (async () => {
            await setThemeVaultPath(vaultPath);
            setTemplateVault(vaultPath);
            try { await loadPlugins(vaultPath); } catch {}
            setReady(true);
        })();
    }, [vaultPath]);

    // Save pending edits before this window closes.
    useEffect(() => {
        let un: (() => void) | null = null;
        let cancelled = false;
        (async () => {
            const win = getCurrentWindow();
            const u = await win.onCloseRequested(async (e) => {
                e.preventDefault();
                try {
                    await Promise.race([flushAll(), new Promise((r) => setTimeout(r, 2500))]);
                } catch {}
                await win.destroy();
            });
            if (cancelled) u(); else un = u;
        })();
            return () => { cancelled = true; un?.(); };
    }, []);

    if (!ready) {
        return <div className="w-screen h-screen bg-[#0f1315]" />;
    }

    return (
        <div className="w-screen h-screen overflow-hidden bg-[#0f1315]">
        <Editor
        activeNote={note}
        vaultPath={vaultPath}
        tagsDir={vaultPath}
        setActiveNote={setNote}
        onOpenNoteByPath={(p) => setNote({ path: p, name: baseName(p) })}
        />
        </div>
    );
}
