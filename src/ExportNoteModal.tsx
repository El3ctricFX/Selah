// src/ExportNoteModal.tsx
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
    readTextFile, copyFile, mkdir, exists, stat, readDir,
} from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { Package, FileText, FolderOpen, X, Loader2, Check, AlertTriangle } from "lucide-react";
import { exportPack } from "./notePorting";
import { flattenToObsidianMarkdown } from "./noteFormat";
import { writeFileAtomic } from "./safeWrite";
import { flushAll } from "./flushRegistry";

// ── Formatting helpers ───────────────────────────────────────────────────
// Convert Selah's custom inline formatting (e.g. {{c=red;b=blue}}text{{/}})
// into standard HTML spans that Obsidian and other markdown readers can render.
function fixHtmlBlocks(md: string): string {
    let out = md;
    out = out.replace(/<div([^>]*)>/gi, (match) => `${match}\n\n`);
    out = out.replace(/<\/div>/gi, (match) => `\n\n${match}`);
    out = out.replace(/<center([^>]*)>/gi, (match) => `${match}\n\n`);
    out = out.replace(/<\/center>/gi, (match) => `\n\n${match}`);
    return out.replace(/\n{3,}/g, '\n\n');
}

function convertSelahFormatting(text: string): string {
    return text.replace(/\{\{([^}]+)\}\}([\s\S]*?)\{\{\/\}\}/g, (_match, styleString, content) => {
        const styles = styleString.split(';').map((s: string) => {
            const [k, v] = s.split('=').map(x => x.trim());
            if (k === 'c') return `color: ${v};`;
            if (k === 'b' || k === 'bg') return `background-color: ${v};`;
            if (k === 'u') return `text-decoration: underline;`;
            if (k === 'i') return `font-style: italic;`;
            if (k === 's') return `text-decoration: line-through;`;
            return '';
        }).filter(Boolean).join(' ');

        return styles ? `<span style="${styles}">${content}</span>` : content;
    });
    }

    // ── Media reference resolution ───────────────────────────────────────────
    const MEDIA_EXT =
    /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|heic|tiff?|mp3|wav|ogg|oga|m4a|aac|flac|opus|mp4|webm|m4v|mov|mkv|ogv|avi|pdf|docx?|xlsx?|pptx?|zip|7z|rar|tar|gz)$/i;
    const NOTE_EXT = /\.(selah|md|markdown|html?|txt)$/i;

    function escapeRegExp(string: string) {
        return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function decodeRef(raw: string): string {
        let r = raw.trim();
        r = r.replace(/^<|>$/g, "");
        r = r.replace(/^file:\/\//i, "");
        r = r.replace(/^\.\//, "");
        try { r = decodeURIComponent(r); } catch { /* not URL encoded */ }
        return r;
    }

    const splitDir = (p: string): string => {
        const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
        return cut >= 0 ? p.slice(0, cut) : ".";
    };

    async function fileExists(p: string): Promise<boolean> {
        try { return await exists(p); } catch { return false; }
    }

    async function findByName(startDir: string, base: string, depth: number): Promise<string | null> {
        if (depth > 4) return null;
        let entries: { name?: string; isDirectory?: boolean }[] = [];
        try { entries = await readDir(startDir); } catch { return null; }

        for (const e of entries) {
            if (e.name === base) {
                const full = await join(startDir, e.name!);
                if (await fileExists(full)) return full;
            }
        }
        for (const e of entries) {
            if (!e.isDirectory || !e.name || e.name.startsWith(".")) continue;
            const found = await findByName(await join(startDir, e.name), base, depth + 1);
            if (found) return found;
        }
        return null;
    }

    async function resolveSource(noteDir: string, ref: string): Promise<string | null> {
        if (!ref) return null;
        const isAbs = ref.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(ref);

        // 1. Direct hit
        if (isAbs) {
            if (await fileExists(ref)) return ref;
            // fall through to search by basename if the absolute path doesn't exist anymore
        }
        try {
            const sameFolder = await join(noteDir, ref);
            if (await fileExists(sameFolder)) return sameFolder;
        } catch {}

        // 2. Collect every `assets` / `_attachments` folder on the way up
        const assetRoots: string[] = [];
        let dir = noteDir;
        for (let i = 0; i < 10 && dir; i++) {
            for (const sub of ["assets", "Assets", "_attachments", "_Attachments"]) {
                try {
                    const p = await join(dir, sub);
                    if (await fileExists(p)) assetRoots.push(p);
                } catch {}
            }
            const parent = splitDir(dir);
            if (!parent || parent === dir) break;
            dir = parent;
        }

        const base = ref.split(/[\\/]/).pop() || ref;

        // 3. `<assetsRoot>/<full ref>` and `<assetsRoot>/<basename>`
        for (const root of assetRoots) {
            try {
                const full = await join(root, ref);
                if (await fileExists(full)) return full;
            } catch {}
            try {
                const justBase = await join(root, base);
                if (await fileExists(justBase)) return justBase;
            } catch {}
        }

        // 4. Bounded recursive basename search under each assets root
        for (const root of assetRoots) {
            const found = await findByName(root, base, 0);
            if (found) return found;
        }
        return null;
    }

    async function exportMarkdownWithAssets(
        notePath: string,
        destRoot: string,
        setBusy: (s: string | null) => void
    ): Promise<{ copied: number; missing: string[] }> {
        const fileName = notePath.split(/[\\/]/).pop() || "note.selah";
        const baseName = fileName.replace(/\.selah$/i, "");
        const noteDir = splitDir(notePath);

        const targetDir = await join(destRoot, baseName);
        await mkdir(targetDir, { recursive: true });

        setBusy("Reading note…");
        await flushAll();
        const rawMd = flattenToObsidianMarkdown(await readTextFile(notePath));
        const md = convertSelahFormatting(fixHtmlBlocks(rawMd));

        // Map of rawRef -> cleanRef
        const refMap = new Map<string, string>();
        const add = (raw: string, requireMediaExt: boolean) => {
            const v = raw.trim();
            if (!v) return;
            if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return;

            // Strip #anchors and ?query-strings
            const clean = v.split("#")[0].split("?")[0];
            if (!clean) return;
            if (NOTE_EXT.test(clean)) return;
            if (requireMediaExt && !MEDIA_EXT.test(clean)) return;
            refMap.set(v, clean);
        };

        let m: RegExpExecArray | null;
        // ![](path) — always a media reference
        const imgRe = /!\[[^\]]*\]\(([^)]+)\)/g;
        while ((m = imgRe.exec(md))) add(m[1], false);
        // <img src="path" /> — raw HTML images
        const htmlImgRe = /<img[^>]+src=["']?([^"'\s>]+)["']?/gi;
        while ((m = htmlImgRe.exec(md))) add(m[1], false);
        // [](path) — only if it points at a file we recognise as media
        const linkRe = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;
        while ((m = linkRe.exec(md))) add(m[1], true);
        // ![[path]] / [[path|alias]] — only if it has a media extension
        const wikiRe = /!?\[\[([^\]]+)\]\]/g;
        while ((m = wikiRe.exec(md))) {
            const p = m[1].split("|")[0].trim();
            add(p, true);
        }

        let copied = 0;
        const missing: string[] = [];
        const rewrites = new Map<string, string>();
        let assetsDir: string | null = null;
        let i = 0;

        for (const [rawRef, cleanRef] of refMap) {
            i++;
            const decoded = decodeRef(cleanRef);
            if (!decoded) continue;
            if (refMap.size > 1) setBusy(`Copying media (${i}/${refMap.size})…`);

            const src = await resolveSource(noteDir, decoded);
            if (!src) { missing.push(rawRef); continue; }

            try {
                const info = await stat(src).catch(() => null);
                if (info?.isDirectory) continue;

                if (!assetsDir) {
                    assetsDir = await join(targetDir, "assets");
                    await mkdir(assetsDir, { recursive: true });
                }

                const fname = src.split(/[\\/]/).pop() || "file";
                const dot = fname.lastIndexOf(".");
                const stem = dot > 0 ? fname.slice(0, dot) : fname;
                const ext = dot > 0 ? fname.slice(dot) : "";

                let relOut = `assets/${fname}`;
                let out = await join(targetDir, "assets", fname);
                let n = 1;
                while (await fileExists(out)) {
                    relOut = `assets/${stem}-${n}${ext}`;
                    out = await join(targetDir, "assets", `${stem}-${n}${ext}`);
                    n++;
                }

                await copyFile(src, out);
                rewrites.set(rawRef, relOut);
                copied++;
            } catch (e) {
                console.warn("[export] copy failed:", src, e);
                missing.push(rawRef);
            }
        }

        // Rewrite references. Because we mapped exact strings like
        // `path/img.png?w=740`, the regex replacement will accurately find and
        // swap the path without leaving the query string behind.
        let out = md;
        for (const [from, to] of rewrites) {
            const escapedFrom = escapeRegExp(from);
            // Markdown Links: ](from) or ](<from>)
            out = out.replace(new RegExp(`\\]\\(<?${escapedFrom}>?\\)`, 'g'), `](${to})`);
            // Wikilinks: [[from]] or [[from|alias]]
            out = out.replace(new RegExp(`\\[\\[<?${escapedFrom}(\\|[^\\]]*)?>?\\]\\]`, 'g'), (_match, alias) => {
                return `[[${to}${alias || ''}]]`;
            });
            // HTML Images
            out = out.replace(new RegExp(`<img([^>]+)src=["']?${escapedFrom}["']?`, 'gi'), `<img$1src="${to}"`);
        }

        setBusy("Writing markdown…");
        await writeFileAtomic(await join(targetDir, `${baseName}.md`), out);

        return { copied, missing };
    }

    export default function ExportNoteModal() {
        const [path, setPath] = useState<string | null>(null);
        const [busy, setBusy] = useState<string | null>(null);
        const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);

        useEffect(() => {
            const h = (e: Event) => {
                const p = (e as CustomEvent).detail?.path as string | undefined;
                if (!p) return;
                setMsg(null);
                setBusy(null);
                setPath(p);
            };
            window.addEventListener("export-note-request", h);
            return () => window.removeEventListener("export-note-request", h);
        }, []);

        useEffect(() => {
            if (!path) return;
            const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) setPath(null); };
            document.addEventListener("keydown", onKey);
            return () => document.removeEventListener("keydown", onKey);
        }, [path, busy]);

        if (!path) return null;
        const base = (path.split(/[/\\]/).pop() || "note").replace(/\.selah$/i, "");

        const asPack = async () => {
            try {
                const dest = await save({
                    defaultPath: `${base}.selahpack`,
                        filters: [{ name: "Selah note pack", extensions: ["selahpack"] }],
                });
                if (!dest) return;
                setMsg(null);
                setBusy("Exporting…");
                const r = await exportPack([path], dest, setBusy);
                setMsg({ text: `Exported with ${r.files} media file${r.files === 1 ? "" : "s"}.` });
            } catch (e: any) {
                setMsg({ text: e?.message ?? String(e), error: true });
            } finally { setBusy(null); }
        };

        const asMarkdown = async () => {
            try {
                const dest = await save({
                    defaultPath: `${base}.md`,
                        filters: [{ name: "Markdown", extensions: ["md"] }],
                });
                if (!dest) return;
                setMsg(null);
                setBusy("Exporting…");
                await flushAll();
                const rawMd = flattenToObsidianMarkdown(await readTextFile(path));
                const md = convertSelahFormatting(fixHtmlBlocks(rawMd));
                await writeFileAtomic(dest, md);
                setMsg({ text: "Exported as Markdown." });
            } catch (e: any) {
                setMsg({ text: e?.message ?? String(e), error: true });
            } finally { setBusy(null); }
        };

        const asMarkdownWithAssets = async () => {
            try {
                const destRoot = await open({
                    directory: true,
                    multiple: false,
                    title: "Choose export destination",
                });
                if (!destRoot) return;
                setMsg(null);
                setBusy("Preparing…");
                const r = await exportMarkdownWithAssets(path, destRoot as string, setBusy);

                if (r.missing.length === 0) {
                    setMsg({ text: `Exported ${r.copied} media file${r.copied === 1 ? "" : "s"}.` });
                } else {
                    const shown = r.missing.slice(0, 3).map((x) => `"${x}"`).join(", ");
                    const more = r.missing.length > 3 ? ", …" : "";
                    setMsg({
                        error: r.copied === 0,
                        text:
                        `Copied ${r.copied} of ${r.copied + r.missing.length} media files. ` +
                        `Could not resolve: ${shown}${more}`,
                    });
                }
            } catch (e: any) {
                setMsg({ text: e?.message ?? String(e), error: true });
            } finally { setBusy(null); }
        };

        const opt =
        "w-full text-left flex items-start gap-3 px-3 py-2.5 rounded-md border border-[#2a3136] bg-[#161a1d] hover:border-[#3a4147] hover:bg-[#1a1e21] disabled:opacity-40 cursor-pointer transition-colors";

                    return createPortal(
                        <div
                        className="fixed inset-0 z-[850] bg-black/70 flex items-center justify-center p-6"
                        onClick={() => { if (!busy) setPath(null); }}
                        >
                        <div
                        data-opaque
                        className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[440px] max-w-[92vw] overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                        >
                        <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2a3136] bg-[#1a1e21]">
                        <span className="text-sm font-medium text-gray-100">Export note</span>
                        <span className="text-[11px] text-gray-500 truncate">{base}</span>
                        <button onClick={() => setPath(null)} disabled={!!busy}
                        className="ml-auto text-gray-500 hover:text-gray-300 p-0.5 disabled:opacity-40">
                        <X size={14} />
                        </button>
                        </div>

                        <div className="p-4 space-y-2">
                        <button className={opt} disabled={!!busy} onClick={asPack}>
                        <Package size={16} className="text-blue-400 mt-0.5 flex-shrink-0" />
                        <div>
                        <div className="text-sm text-gray-100">Selah pack (.selahpack)</div>
                        <div className="text-[11px] text-gray-500">Note plus all its photos, audio, video and files. Importable into any vault.</div>
                        </div>
                        </button>
                        <button className={opt} disabled={!!busy} onClick={asMarkdown}>
                        <FileText size={16} className="text-emerald-400 mt-0.5 flex-shrink-0" />
                        <div>
                        <div className="text-sm text-gray-100">Markdown (.md)</div>
                        <div className="text-[11px] text-gray-500">Plain text only. Media files are not included.</div>
                        </div>
                        </button>
                        <button className={opt} disabled={!!busy} onClick={asMarkdownWithAssets}>
                        <FolderOpen size={16} className="text-amber-400 mt-0.5 flex-shrink-0" />
                        <div>
                        <div className="text-sm text-gray-100">Markdown with assets (folder)</div>
                        <div className="text-[11px] text-gray-500">
                        Markdown file plus an <code className="text-gray-400">assets/</code> folder
                        containing every photo, audio and file it references.
                        </div>
                        </div>
                        </button>

                        {busy && (
                            <div className="flex items-center gap-2 text-xs text-gray-400 pt-1">
                            <Loader2 size={12} className="animate-spin" /> {busy}
                            </div>
                        )}
                        {msg && (
                            <div className={`flex items-start gap-2 text-xs pt-1 ${msg.error ? "text-red-300" : "text-emerald-300"}`}>
                            {msg.error ? <AlertTriangle size={12} className="mt-0.5" /> : <Check size={12} className="mt-0.5" />}
                            <span className="break-words">{msg.text}</span>
                            </div>
                        )}
                        </div>
                        </div>
                        </div>,
                        document.body
                    );
    }
