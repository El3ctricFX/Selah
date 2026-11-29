// src/NoteMediaManager.tsx
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { readDir, readFile, readTextFile, stat, exists } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
    X, Loader2, Trash2, Plus, MinusCircle, Wrench, Copy, FileText,
    AlertTriangle, RefreshCw, Image as ImageIcon,
} from "lucide-react";
import { assetsDirForNote } from "./imageAssets";
import {
    auditSingleNote, basename, dirname, PROXY_DIR, THUMB_DIR, KEEP_FILE,
    type VaultReport, type BrokenRef,
} from "./mediaVault";
import {
    buildProxiesForNote, buildThumbsForNote, removeProxiesForNote,
    fixOldLayout, fixBrokenRef, removeBrokenRefFromNote, removeFileRefsFromNote,
} from "./mediaFix";
import { parseNoteFile, serializeNoteFile } from "./noteFormat";
import { writeFileAtomic } from "./safeWrite";
import { flushAll } from "./flushRegistry";
import { moveToTrash } from "./trash";
import { proxyFeatureEnabled } from "./proxyFeature";
import { useModal } from "./Modal";

interface FileInfo {
    name: string;
    abs: string;
    size: number;
    isImage: boolean;
    used: boolean;
    hash?: string;
}

const IMG_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|tiff?)$/i;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const norm = (p: string) => p.replace(/\\/g, "/");
const encSeg = (s: string) =>
s.replace(/%/g, "%25").replace(/ /g, "%20").replace(/#/g, "%23")
.replace(/\?/g, "%3F").replace(/\(/g, "%28").replace(/\)/g, "%29");

function isUsed(text: string, name: string): boolean {
    const n = name.normalize("NFC");
    const alts = Array.from(new Set([n, n.replace(/ /g, "%20"), encodeURIComponent(n)]))
    .map(esc).join("|");
    return new RegExp(`(?:/|%2F)(?:${alts})(?:\\.web[pm])?(?![A-Za-z0-9._%-])`, "i").test(text);
}

function fmtBytes(n: number): string {
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
}

async function sha256(path: string): Promise<string> {
    const bytes = await readFile(path);
    const d = await crypto.subtle.digest("SHA-256", bytes as any);
    return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fixText(b: BrokenRef): string {
    const f = b.fix;
    if (f.kind === "unfixable") return "Can't be found anywhere in this vault";
    if (f.kind === "copy") return `Found a copy: ${basename(f.from)}`;
    if (f.kind === "move") return `Move ${basename(f.from)} back to where the note expects it`;
    if (f.kind === "downgrade") return `Use the original: ${basename(f.original)}`;
    return `Rebuild from ${basename(f.source)}`;
}

export default function NoteMediaManager() {
    const [path, setPath] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const [files, setFiles] = useState<FileInfo[]>([]);
    const [report, setReport] = useState<VaultReport | null>(null);
    const [onlyUnused, setOnlyUnused] = useState(false);
    const [msg, setMsg] = useState<string | null>(null);
    const { modal, confirmAsync } = useModal();

    const base = path ? basename(path).replace(/\.(selah|md)$/i, "") : "";

    const load = useCallback(async (p: string) => {
        setLoading(true);
        try {
            await flushAll();
            const dir = await assetsDirForNote(p);
            let raw = "";
            try { raw = await readTextFile(p); } catch {}
            const text = (raw + "\n" + safeDecode(raw)).normalize("NFC");

            const out: FileInfo[] = [];
            try {
                for (const e of await readDir(dir)) {
                    if (e.isDirectory || !e.name || e.name === KEEP_FILE) continue;
                    const abs = await join(dir, e.name);
                    let size = 0;
                    try { size = (await stat(abs)).size || 0; } catch {}
                    out.push({ name: e.name, abs, size, isImage: IMG_RE.test(e.name), used: isUsed(text, e.name) });
                }
            } catch {}
            out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

            // Duplicate detection: only hash files that share a size with another file.
            const bySize = new Map<number, FileInfo[]>();
            for (const f of out) {
                if (f.size <= 0) continue;
                const l = bySize.get(f.size);
                if (l) l.push(f); else bySize.set(f.size, [f]);
            }
            for (const g of bySize.values()) {
                if (g.length < 2) continue;
                for (const f of g) {
                    if (f.size > 300 * 1024 * 1024) continue;
                    try { f.hash = await sha256(f.abs); } catch {}
                }
            }
            setFiles(out);
            setReport(await auditSingleNote(p));
        } catch (e: any) {
            setMsg(e?.message ?? String(e));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const onOpen = (e: Event) => {
            const p = (e as CustomEvent).detail?.path as string | undefined;
            if (!p) return;
            setMsg(null);
            setOnlyUnused(false);
            setPath(p);
            void load(p);
        };
        window.addEventListener("open-note-media", onOpen);
        return () => window.removeEventListener("open-note-media", onOpen);
    }, [load]);

    useEffect(() => {
        if (!path) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !busy) setPath(null);
        };
            document.addEventListener("keydown", onKey);
            return () => document.removeEventListener("keydown", onKey);
    }, [path, busy]);

    const dupGroups = useMemo(() => {
        const m = new Map<string, FileInfo[]>();
        for (const f of files) {
            if (!f.hash) continue;
            const l = m.get(f.hash);
            if (l) l.push(f); else m.set(f.hash, [f]);
        }
        return Array.from(m.values()).filter((g) => g.length > 1);
    }, [files]);

    const dupNames = useMemo(() => new Set(dupGroups.flat().map((f) => f.name)), [dupGroups]);

    const run = async (label: string, fn: () => Promise<void>) => {
        if (!path) return;
        setBusy(label);
        setMsg(null);
        try { await fn(); }
        catch (e: any) { setMsg(e?.message ?? String(e)); }
        finally { await load(path); setBusy(null); }
    };

    const trashFile = async (f: FileInfo) => {
        const dir = dirname(f.abs);
        await moveToTrash(f.abs);
        const extras = [
            await join(dir, PROXY_DIR, `${f.name}.webp`),
            await join(dir, PROXY_DIR, THUMB_DIR, `${f.name}.webp`),
        ];
        for (const p of extras) {
            try { if (await exists(p)) await moveToTrash(p); } catch {}
        }
    };

    const notInBody = "It's used inside a gallery, archive or video block, so it can't be removed automatically. Remove it inside the note first.";

    const addToNote = (f: FileInfo) =>
    run("Adding to note…", async () => {
        if (!path) return;
        await flushAll();
        const raw = await readTextFile(path);
        const { frontmatter, body } = parseNoteFile(raw);
        const rel = `assets/${encSeg(base)}/${encSeg(f.name)}`;
        const md = f.isImage
        ? `![image](${rel})`
        : `::: attachment src="${rel.replace(/"/g, "&quot;")}" caption="" fileName="${f.name.replace(/"/g, "&quot;")}"`;
        await writeFileAtomic(path, serializeNoteFile(frontmatter, body.replace(/\s+$/, "") + "\n\n" + md + "\n"));
        window.dispatchEvent(new CustomEvent("note-rewritten", { detail: { path } }));
        window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
    });

    const removeFromNote = (f: FileInfo) =>
    run("Removing from note…", async () => {
        if (!path) return;
        if (!(await removeFileRefsFromNote(path, f.name))) throw new Error(notInBody);
    });

        const deleteFile = async (f: FileInfo) => {
            const ok = await confirmAsync(
                f.used
                ? `"${f.name}" is used in this note. Remove it from the note AND move the file to the trash?`
                : `Move "${f.name}" to the trash?`
            );
            if (!ok) return;
            await run("Deleting…", async () => {
                if (f.used && path && !(await removeFileRefsFromNote(path, f.name))) throw new Error(notInBody);
                await trashFile(f);
            });
        };

        const deleteUnusedCopies = (g: FileInfo[]) => {
            const keep = g.find((f) => f.used) ?? g[0];
            const kill = g.filter((f) => f !== keep && !f.used);
            if (kill.length === 0) return;
            void (async () => {
                const ok = await confirmAsync(
                    `Keep "${keep.name}" and move ${kill.length} unused cop${kill.length === 1 ? "y" : "ies"} to the trash?`
                );
                if (!ok) return;
                await run("Deleting copies…", async () => { for (const f of kill) await trashFile(f); });
            })();
        };

        const removeBrokenRef = async (b: BrokenRef) => {
            const ok = await confirmAsync(
                `Remove this broken reference from the note?\n\n${b.raw}\n\nThe note will stop showing it. No files are deleted.`
            );
            if (!ok) return;
            await run("Removing reference…", async () => {
                if (!(await removeBrokenRefFromNote(b.notePath, b.raw))) throw new Error(notInBody);
            });
        };

        if (!path) return null;

        const same = (a: string) => norm(a) === norm(path);
    const mp = report?.missingProxies.find((m) => same(m.notePath));
    const mt = report?.missingThumbs.find((m) => same(m.notePath));
    const off = report?.proxiesOff.find((m) => same(m.notePath));
    const old = report?.oldLayout.find((m) => same(m.notePath));
    const proxyOn = proxyFeatureEnabled();
    const broken = report?.brokenRefs.filter((b) => same(b.notePath)) ?? [];
    const shown = onlyUnused ? files.filter((f) => !f.used) : files;
    const unusedCount = files.filter((f) => !f.used).length;

    const btn = "flex items-center gap-1.5 px-2.5 py-1 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 disabled:opacity-40 cursor-pointer";
    const primary = "flex items-center gap-1.5 px-2.5 py-1 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded disabled:opacity-40 cursor-pointer";

    return createPortal(
        <div
        className="fixed inset-0 z-[850] bg-black/70 flex items-center justify-center p-6"
        onClick={() => { if (!busy) setPath(null); }}
        >
        {modal}
        <div
        data-opaque
        className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[900px] max-w-[95vw] max-h-[88vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
        >
        <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2a3136] bg-[#1a1e21] flex-shrink-0">
        <ImageIcon size={14} className="text-blue-400" />
        <span className="text-sm font-medium text-gray-100">Photos &amp; files in this note</span>
        <span className="text-[11px] text-gray-500 truncate">{base}</span>
        <button
        onClick={() => void load(path)}
        disabled={loading || !!busy}
        className="ml-auto text-gray-500 hover:text-gray-200 p-1 disabled:opacity-40"
        title="Rescan this note"
        >
        <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
        </button>
        <button
        onClick={() => setPath(null)}
        disabled={!!busy}
        className="text-gray-500 hover:text-gray-300 p-0.5 disabled:opacity-40"
        >
        <X size={14} />
        </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-5">
        {msg && (
            <div className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/5 p-2 text-[11px] text-red-300">
            <AlertTriangle size={12} className="flex-shrink-0 mt-0.5" />
            <span className="flex-1 break-words">{msg}</span>
            <button onClick={() => setMsg(null)}><X size={11} /></button>
            </div>
        )}

        {loading && files.length === 0 ? (
            <div className="flex items-center gap-2 justify-center py-10 text-sm text-gray-400">
            <Loader2 size={15} className="animate-spin" /> Scanning this note…
            </div>
        ) : (
            <>
            <div className="text-xs text-gray-400">
            {files.length} file{files.length === 1 ? "" : "s"} ·{" "}
            <span className="text-gray-200">{files.length - unusedCount} in the note</span> ·{" "}
            <span className={unusedCount ? "text-amber-300" : ""}>{unusedCount} not in the note</span> ·{" "}
            <span className={dupGroups.length ? "text-amber-300" : ""}>
            {dupGroups.length} duplicate group{dupGroups.length === 1 ? "" : "s"}
            </span>
            </div>

            {/* ── Optimization / layout ─────────────────────────── */}
            {((proxyOn && (mp || mt || off)) || old) && (
                <div className="rounded-md border border-[#2a3136] bg-[#0f1315] p-3 space-y-2">
                <div className="text-[10px] uppercase tracking-wider text-gray-500">Optimization</div>
                <div className="flex flex-wrap gap-2">
                {proxyOn && mp && (
                    <button className={primary} disabled={!!busy}
                    onClick={() => run("Optimizing…", async () => { await buildProxiesForNote(mp); })}>
                    <Wrench size={11} /> Optimize {mp.sources.length} image{mp.sources.length === 1 ? "" : "s"}
                    </button>
                )}
                {proxyOn && !mp && mt && (
                    <button className={primary} disabled={!!busy}
                    onClick={() => run("Building thumbnails…", async () => { await buildThumbsForNote(mt); })}>
                    <Wrench size={11} /> Build {mt.sources.length} thumbnail{mt.sources.length === 1 ? "" : "s"}
                    </button>
                )}
                {proxyOn && off && (
                    <button className={btn} disabled={!!busy}
                    onClick={() => run("Removing proxies…", async () => { await removeProxiesForNote(off); })}>
                    <Trash2 size={11} /> Remove {off.files} leftover proxy file{off.files === 1 ? "" : "s"}
                    </button>
                )}
                {old && (
                    <button className={btn} disabled={!!busy}
                    onClick={() => run("Migrating folder…", async () => { await fixOldLayout(old); })}>
                    <Wrench size={11} /> Migrate old folder layout
                    </button>
                )}
                </div>
                </div>
            )}

            {/* ── Missing files ─────────────────────────────────── */}
            {broken.length > 0 && (
                <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-xs text-amber-300 font-medium">
                <AlertTriangle size={12} /> {broken.length} reference{broken.length === 1 ? "" : "s"} point at a missing file
                </div>
                {broken.map((b) => (
                    <div key={b.raw} className="rounded border border-[#2a3136] bg-[#0f1315] p-2">
                    <div className="text-[10px] text-gray-400 font-mono break-all">{b.raw}</div>
                    <div className="text-[11px] text-gray-300 mt-1">{fixText(b)}</div>
                    <div className="flex gap-2 mt-2">
                    {b.fix.kind !== "unfixable" && (
                        <button className={primary} disabled={!!busy}
                        onClick={() => run("Repairing…", async () => { await fixBrokenRef(b); })}>
                        <Wrench size={11} /> Repair
                        </button>
                    )}
                    <button className={btn} disabled={!!busy} onClick={() => void removeBrokenRef(b)}>
                    <MinusCircle size={11} /> Remove reference
                    </button>
                    </div>
                    </div>
                ))}
                </div>
            )}

            {/* ── Duplicates ────────────────────────────────────── */}
            {dupGroups.length > 0 && (
                <div className="rounded-md border border-[#2a3136] bg-[#0f1315] p-3 space-y-3">
                <div className="flex items-center gap-1.5 text-xs text-gray-200 font-medium">
                <Copy size={12} /> Exact duplicates
                </div>
                {dupGroups.map((g, i) => {
                    const killable = g.filter((f) => !f.used).length - (g.some((f) => f.used) ? 0 : 1);
                    return (
                        <div key={i} className="flex items-center gap-3 flex-wrap">
                        <div className="flex gap-2">
                        {g.map((f) => (
                            <div key={f.name} className="w-16" title={f.name}>
                            <div className={`aspect-square rounded overflow-hidden border ${f.used ? "border-blue-500/60" : "border-[#2a3136]"} bg-black/30`}>
                            {f.isImage && <img src={convertFileSrc(f.abs)} loading="lazy" decoding="async" className="w-full h-full object-cover" />}
                            </div>
                            <div className="text-[9px] text-gray-500 truncate mt-0.5">{f.name}</div>
                            <div className={`text-[9px] ${f.used ? "text-blue-300" : "text-amber-300"}`}>{f.used ? "in note" : "not in note"}</div>
                            </div>
                        ))}
                        </div>
                        <div className="flex-1" />
                        <button className={primary} disabled={!!busy || killable <= 0} onClick={() => deleteUnusedCopies(g)}
                        title="Keeps the copy the note uses (or the first one) and trashes the unused copies">
                        <Trash2 size={11} /> Delete unused copies
                        </button>
                        </div>
                    );
                })}
                </div>
            )}

            {/* ── All files ─────────────────────────────────────── */}
            <div>
            <div className="flex items-center gap-3 mb-2">
            <div className="text-[10px] uppercase tracking-wider text-gray-500">All files</div>
            <label className="flex items-center gap-1.5 text-[11px] text-gray-400 cursor-pointer">
            <input type="checkbox" className="accent-blue-500" checked={onlyUnused} onChange={(e) => setOnlyUnused(e.target.checked)} />
            Only files not in the note
            </label>
            </div>
            {shown.length === 0 ? (
                <p className="text-xs text-gray-500 italic py-4 text-center">
                {files.length === 0 ? "This note has no files in its assets folder." : "Everything is in the note."}
                </p>
            ) : (
                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2.5">
                {shown.map((f) => (
                    <div key={f.name} className="group relative rounded-md overflow-hidden border border-[#2a3136] bg-[#0f1315]">
                    <div className="aspect-square bg-black/30 flex items-center justify-center">
                    {f.isImage
                        ? <img src={convertFileSrc(f.abs)} loading="lazy" decoding="async" alt={f.name} className="w-full h-full object-cover" />
                        : <FileText size={26} className="text-gray-600" />}
                        </div>
                        <div className="px-1.5 py-1">
                        <div className="text-[10px] text-gray-300 truncate" title={f.name}>{f.name}</div>
                        <div className="text-[9px] text-gray-500">{fmtBytes(f.size)}</div>
                        </div>
                        <div className="absolute top-1 left-1 flex gap-1">
                        <span className={`text-[9px] px-1.5 py-0.5 rounded-full backdrop-blur-sm ${f.used ? "bg-blue-600/80 text-white" : "bg-amber-500/80 text-black"}`}>
                        {f.used ? "in note" : "not in note"}
                        </span>
                        {dupNames.has(f.name) && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-black/70 text-white">dup</span>
                        )}
                        </div>
                        <div className="absolute inset-x-0 top-0 aspect-square bg-black/55 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5">
                        {!f.used ? (
                            <button disabled={!!busy} onClick={() => void addToNote(f)}
                            className="p-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white" title="Add to the end of the note">
                            <Plus size={13} />
                            </button>
                        ) : (
                            <button disabled={!!busy} onClick={() => void removeFromNote(f)}
                            className="p-1.5 rounded bg-black/70 hover:bg-black text-white" title="Remove from the note (keeps the file)">
                            <MinusCircle size={13} />
                            </button>
                        )}
                        <button disabled={!!busy} onClick={() => void deleteFile(f)}
                        className="p-1.5 rounded bg-black/70 hover:bg-red-600 text-white" title="Move file to trash">
                        <Trash2 size={13} />
                        </button>
                        </div>
                        </div>
                ))}
                </div>
            )}
            </div>
            </>
        )}
        </div>

        {busy && (
            <div className="border-t border-[#2a3136] bg-[#1a1e21] px-4 py-2.5 flex items-center gap-2 text-xs text-gray-400">
            <Loader2 size={12} className="animate-spin" /> {busy}
            </div>
        )}
        </div>
        </div>,
        document.body
    );
}
