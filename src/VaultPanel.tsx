// src/VaultPanel.tsx
import { useState } from "react";
import { rename, exists } from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { join } from "@tauri-apps/api/path";
import {
    FolderOpen, Copy, Check, Pencil, Trash2, EyeOff, AlertTriangle, X,
} from "lucide-react";
import { moveToTrash } from "./trash";
import { flushAll } from "./flushRegistry";
import { useModal } from "./Modal";

const btn =
"flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 disabled:opacity-40 cursor-pointer";
const danger =
"flex items-center gap-1.5 px-3 py-1.5 text-xs bg-red-600 hover:bg-red-500 text-white rounded disabled:opacity-40 cursor-pointer font-medium";

export default function VaultPanel({
    vaultPath,
    onRenamed,
    onLeave,
}: {
    vaultPath: string;
    onRenamed: (newPath: string) => void;
    onLeave: () => void;
}) {
    const { modal, promptAsync, confirmAsync } = useModal();
    const [busy, setBusy] = useState<string | null>(null);
    const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
    const [copied, setCopied] = useState(false);

    const trimmed = vaultPath.replace(/[\\/]+$/, "");
    const name = trimmed.split(/[\\/]/).pop() || "Vault";
    const parent = trimmed.replace(/[\\/][^\\/]+$/, "");

    const openFolder = async () => {
        try { await revealItemInDir(vaultPath); }
        catch (e: any) { setMsg({ text: e?.message ?? String(e), error: true }); }
    };

    const copyPath = async () => {
        try {
            await navigator.clipboard.writeText(vaultPath);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch {}
    };

    const renameVault = async () => {
        setMsg(null);
        const raw = await promptAsync("Rename vault:", name);
        if (!raw || raw === name) return;
        const safe = raw.trim().replace(/[\\/:*?"<>|]/g, "-");
        if (!safe || safe === name) return;
        try {
            setBusy("Renaming…");
            const dest = await join(parent, safe);
            if (await exists(dest)) {
                setMsg({ text: `A folder named "${safe}" already exists next to this vault.`, error: true });
                setBusy(null);
                return;
            }
            await flushAll();
            await rename(vaultPath, dest);
            setBusy(null);
            onRenamed(dest);
        } catch (e: any) {
            console.error("[vault] rename failed:", e);
            setMsg({
                text: `Could not rename: ${e?.message ?? String(e)}. The vault may be open in another program.`,
                   error: true,
            });
            setBusy(null);
        }
    };

    const forgetVault = async () => {
        const ok = await confirmAsync(
            `Remove "${name}" from your recent vaults?\n\nNothing is deleted. You can open it again later with "Open Vault".`
        );
        if (!ok) return;
        onLeave();
    };

    const deleteVault = async () => {
        setMsg(null);
        const typed = await promptAsync(
            `This moves the ENTIRE vault folder (every note, photo and file) to the trash.\n\nType "${name}" to confirm:`
        );
        if (typed === null) return;
        if (typed.trim() !== name) {
            setMsg({ text: "The name didn't match, so nothing was deleted.", error: true });
            return;
        }
        try {
            setBusy("Moving vault to trash…");
            await flushAll();
            await moveToTrash(vaultPath);
            setBusy(null);
            onLeave();
        } catch (e: any) {
            console.error("[vault] delete failed:", e);
            setMsg({ text: `Could not delete: ${e?.message ?? String(e)}`, error: true });
            setBusy(null);
        }
    };

    return (
        <div className="p-5 space-y-6">
        {modal}

        {msg && (
            <div
            className={`flex items-start gap-2 rounded-md border p-3 text-xs ${
                msg.error
                ? "border-red-500/30 bg-red-500/5 text-red-300"
                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
            }`}
            >
            {msg.error ? <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" /> : <Check size={13} className="mt-0.5 flex-shrink-0" />}
            <span className="flex-1 break-words">{msg.text}</span>
            <button onClick={() => setMsg(null)}><X size={12} /></button>
            </div>
        )}

        {/* Info */}
        <div className="rounded-lg border border-[#2a3136] bg-[#131819] p-4">
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Vault name</div>
        <div className="text-sm text-gray-100 font-medium mb-3">{name}</div>
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Location</div>
        <div className="text-[11px] text-gray-400 font-mono break-all mb-3">{vaultPath}</div>
        <div className="flex flex-wrap gap-2">
        <button className={btn} onClick={openFolder}><FolderOpen size={12} /> Show in file manager</button>
        <button className={btn} onClick={copyPath}>
        {copied ? <Check size={12} className="text-green-400" /> : <Copy size={12} />}
        {copied ? "Copied" : "Copy path"}
        </button>
        </div>
        </div>

        {/* Manage */}
        <div>
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2">Manage</div>
        <div className="space-y-2">
        <div className="flex items-center gap-3 rounded-md border border-[#2a3136] bg-[#131819] px-3 py-2.5">
        <div className="flex-1 min-w-0">
        <div className="text-xs text-gray-200">Rename vault</div>
        <div className="text-[10px] text-gray-500">Renames the vault's folder on disk.</div>
        </div>
        <button className={btn} onClick={renameVault} disabled={!!busy}><Pencil size={12} /> Rename…</button>
        </div>

        <div className="flex items-center gap-3 rounded-md border border-[#2a3136] bg-[#131819] px-3 py-2.5">
        <div className="flex-1 min-w-0">
        <div className="text-xs text-gray-200">Remove from recent vaults</div>
        <div className="text-[10px] text-gray-500">Forgets the vault in Selah. Files stay on disk.</div>
        </div>
        <button className={btn} onClick={forgetVault} disabled={!!busy}><EyeOff size={12} /> Remove…</button>
        </div>
        </div>
        </div>

        {/* Danger zone */}
        <div className="border-t border-[#2a3136] pt-5">
        <div className="text-[10px] uppercase tracking-wider text-red-400/80 mb-2 flex items-center gap-1.5">
        <AlertTriangle size={10} /> Danger zone
        </div>
        <div className="flex items-center gap-3 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2.5">
        <div className="flex-1 min-w-0">
        <div className="text-xs text-gray-200">Delete vault</div>
        <div className="text-[10px] text-gray-500">
        Moves the whole vault folder to your system trash. You can restore it from there.
        </div>
        </div>
        <button className={danger} onClick={deleteVault} disabled={!!busy}><Trash2 size={12} /> Delete…</button>
        </div>
        </div>

        {busy && (
            <div className="text-xs text-gray-400">{busy}</div>
        )}
        </div>
    );
}
