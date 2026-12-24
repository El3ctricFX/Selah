// src/NoteMediaManager.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { readDir, readFile, readTextFile, stat, exists } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
    X, Loader2, Trash2, Plus, MinusCircle, Wrench, Copy, FileText,
    AlertTriangle, RefreshCw, Image as ImageIcon, EyeOff, Search,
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
import { listVaultNotes, type VaultNote } from "./notePorting";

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

function prettyNoteDate(iso: string): string {
    if (!iso) return "";
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    const d = dateOnly
        ? new Date(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T12:00:00`)
        : new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

async function findVaultRoot(notePath: string): Promise<string | null> {
    let dir = dirname(notePath);
    for (let i = 0; i < 10; i++) {
        try {
            if (await exists(await join(dir, ".vault_metadata.json"))) return dir;
        } catch {}
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
    return null;
}

interface VaultLinkIndex {
    baseCounts: Map<string, number>;
    baseCategories: Map<string, string[]>;
    catBaseCounts: Map<string, number>;
    titleCounts: Map<string, number>;
    catTitleCounts: Map<string, number>;
}

async function buildVaultLinkIndex(vaultRoot: string): Promise<VaultLinkIndex> {
    const index: VaultLinkIndex = {
        baseCounts: new Map(),
        baseCategories: new Map(),
        catBaseCounts: new Map(),
        titleCounts: new Map(),
        catTitleCounts: new Map(),
    };
    const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1);
    const normRoot = norm(vaultRoot).replace(/\/+$/, "");
    const walk = async (dir: string, depth: number) => {
        if (depth > 8) return;
        try {
            const entries = await readDir(dir);
            for (const e of entries) {
                if (!e.name || e.name.startsWith(".")) continue;
                if (e.name === "assets" || e.name === "_attachments") continue;
                const p = await join(dir, e.name);
                if (e.isDirectory) { await walk(p, depth + 1); continue; }
                if (!e.name.endsWith(".selah")) continue;
                const base = e.name.replace(/\.selah$/i, "");
                const baseLower = base.toLowerCase();
                const normP = norm(p);
                const rel = normP.startsWith(normRoot + "/") ? normP.slice(normRoot.length + 1) : normP;
                const parts = rel.split("/");
                const category = parts.length >= 2 ? parts[0].toLowerCase() : "";

                inc(index.baseCounts, baseLower);
                if (category) {
                    const list = index.baseCategories.get(baseLower) || [];
                    list.push(category);
                    index.baseCategories.set(baseLower, list);
                    inc(index.catBaseCounts, `${category}/${baseLower}`);
                }

                let title = base;
                try {
                    const raw = await readTextFile(p);
                    const parsed = parseNoteFile(raw);
                    if (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) {
                        title = parsed.frontmatter.title.trim();
                    }
                } catch {}
                const titleLower = title.toLowerCase();
                inc(index.titleCounts, titleLower);
                if (category) inc(index.catTitleCounts, `${category}/${titleLower}`);
            }
        } catch {}
    };
    await walk(vaultRoot, 0);
    return index;
}

type BrokenLinkInfo = {
    target: string;
    display: string;
    raw: string;
    context: string;
    reason: "missing" | "ambiguous";
    detail: string;
};

function findBrokenLinksInBody(
    body: string,
    index: VaultLinkIndex
): BrokenLinkInfo[] {
    const broken: BrokenLinkInfo[] = [];

    // Mask out fenced code blocks and Selah ::: plugin blocks while
    // preserving string length, so match indices still line up with the
    // original body.
    const masked = body
        .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, " "))
        .replace(/^:::[^\n]*$/gm, (m) => " ".repeat(m.length));

    const re = /\[\[([^\]\n]+?)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
        const inner = m[1];
        const pipeIdx = inner.indexOf("|");
        const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
        const displayRaw = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : rawTarget;
        if (!rawTarget) continue;
        if (/&quot;|&#10;|[{}"]/.test(rawTarget)) continue;

        const nameOnly = rawTarget.split("#")[0].split("^")[0].trim();
        if (!nameOnly) continue;

        const slashIdx = nameOnly.indexOf("/");
        const catPart = slashIdx > 0 ? nameOnly.slice(0, slashIdx).toLowerCase() : "";
        const baseLower = (slashIdx > 0 ? nameOnly.slice(slashIdx + 1) : nameOnly).toLowerCase();

        let reason: "missing" | "ambiguous" | null = null;
        let detail = "";

        if (catPart) {
            const inCatBase = index.catBaseCounts.get(`${catPart}/${baseLower}`) || 0;
            if (inCatBase > 1) {
                reason = "ambiguous";
                detail = `matches ${inCatBase} notes in "${catPart}"`;
            } else if (inCatBase === 0) {
                const inCatTitle = index.catTitleCounts.get(`${catPart}/${baseLower}`) || 0;
                if (inCatTitle > 1) {
                    reason = "ambiguous";
                    detail = `matches ${inCatTitle} notes by title in "${catPart}"`;
                } else if (inCatTitle === 0) {
                    reason = "missing";
                    detail = `not found in category "${catPart}"`;
                }
            }
        } else {
            const globalBase = index.baseCounts.get(baseLower) || 0;
            if (globalBase > 1) {
                reason = "ambiguous";
                detail = `matches ${globalBase} notes across categories — use [[Category/${nameOnly}]] to disambiguate`;
            } else if (globalBase === 0) {
                const globalTitle = index.titleCounts.get(baseLower) || 0;
                if (globalTitle > 1) {
                    reason = "ambiguous";
                    detail = `matches ${globalTitle} notes by title`;
                } else if (globalTitle === 0) {
                    reason = "missing";
                    detail = "not found in this vault";
                }
            }
        }

        if (!reason) continue;

        const raw = body.slice(m.index, m.index + m[0].length);
        const start = Math.max(0, m.index - 48);
        const end = Math.min(body.length, m.index + m[0].length + 48);
        let context = body.slice(start, end).replace(/\s+/g, " ").trim();
        if (start > 0) context = "…" + context;
        if (end < body.length) context = context + "…";

        broken.push({
            target: nameOnly,
            display: displayRaw,
            raw,
            context,
            reason,
            detail,
        });
    }
    return broken;
}

export default function NoteMediaManager() {
    const [path, setPath] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const [files, setFiles] = useState<FileInfo[]>([]);
    const [report, setReport] = useState<VaultReport | null>(null);
    const [onlyUnused, setOnlyUnused] = useState(false);
    const [msg, setMsg] = useState<string | null>(null);
    const [brokenLinks, setBrokenLinks] = useState<BrokenLinkInfo[]>([]);
    const [linkPick, setLinkPick] = useState<BrokenLinkInfo | null>(null);
    const [linkPickNotes, setLinkPickNotes] = useState<VaultNote[] | null>(null);
    const [linkPickQuery, setLinkPickQuery] = useState("");
    const [linkPickIdx, setLinkPickIdx] = useState(0);
    const [linkPickShowAll, setLinkPickShowAll] = useState(false);
    const linkPickInputRef = useRef<HTMLInputElement>(null);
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

            // Detect broken wiki links — targets that don't exist in this
            // vault. Ignored targets are stored in frontmatter.ignoredLinks
            // and filtered out here.
            try {
                const vaultRoot = await findVaultRoot(p);
                if (vaultRoot) {
                    const linkIndex = await buildVaultLinkIndex(vaultRoot);
                    const { frontmatter: fm, body: noteBody } = parseNoteFile(raw);
                    const ignored = Array.isArray(fm.ignoredLinks) ? (fm.ignoredLinks as string[]) : [];
                    const ignoredSet = new Set(ignored.map((s: string) => s.toLowerCase()));
                    const broken = findBrokenLinksInBody(noteBody, linkIndex).filter(
                        (b) => !ignoredSet.has(b.target.toLowerCase())
                    );
                    setBrokenLinks(broken);
                } else {
                    setBrokenLinks([]);
                }
            } catch {
                setBrokenLinks([]);
            }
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
            if (e.key !== "Escape") return;
            if (linkPick) {
                e.preventDefault();
                e.stopImmediatePropagation();
                setLinkPick(null);
                return;
            }
            if (!busy) {
                e.preventDefault();
                e.stopImmediatePropagation();
                setPath(null);
            }
        };
            document.addEventListener("keydown", onKey, true);
            return () => document.removeEventListener("keydown", onKey, true);
    }, [path, busy, linkPick]);

    useEffect(() => {
        if (!linkPick) return;
        setLinkPickQuery("");
        setLinkPickIdx(0);
        setLinkPickShowAll(false);
        const t = setTimeout(() => linkPickInputRef.current?.focus(), 0);
        if (linkPickNotes === null && path) {
            (async () => {
                try {
                    const root = await findVaultRoot(path);
                    setLinkPickNotes(root ? await listVaultNotes(root) : []);
                } catch {
                    setLinkPickNotes([]);
                }
            })();
        }
        return () => clearTimeout(t);
    }, [linkPick, linkPickNotes, path]);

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

    const linkPickFiltered = useMemo(() => {
        const list = linkPickNotes || [];
        const normText = (s: string) => s.toLowerCase().replace(/[,\s]+/g, " ").trim();
        const nq = normText(linkPickQuery);

        if (!nq) {
            return [...list].sort((a, b) =>
                a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
            );
        }

        const scored: { n: VaultNote; score: number }[] = [];
        for (const n of list) {
            const title = normText(n.title);
            const base = normText(n.base);
            const folder = normText(n.folder);

            let createdSearch = "";
            if (n.created) {
                const d = new Date(n.created);
                if (!isNaN(d.getTime())) {
                    createdSearch = normText(
                        `${n.created} ${d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })} ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                    );
                } else {
                    createdSearch = normText(n.created);
                }
            }

            let score = 0;
            if (title === nq || base === nq) score = 1000;
            else if (title.startsWith(nq) || base.startsWith(nq)) score = 800;
            else if (title.includes(nq) || base.includes(nq)) score = 600;
            else if (folder.includes(nq)) score = 400;
            else if (createdSearch.includes(nq)) score = 200;

            if (score > 0) scored.push({ n, score });
        }

        scored.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            return a.n.title.localeCompare(b.n.title, undefined, { sensitivity: "base" });
        });
        return scored.map((s) => s.n);
    }, [linkPickNotes, linkPickQuery]);

    useEffect(() => { setLinkPickIdx(0); }, [linkPickQuery]);

    const linkPickCandidates = useMemo(() => {
        if (!linkPick || !linkPickNotes) return [];
        const normText = (s: string) => s.toLowerCase().replace(/[,\s]+/g, " ").trim();
        const fullTarget = normText(linkPick.target || "");
        const baseTarget = fullTarget.includes("/")
            ? normText(fullTarget.slice(fullTarget.lastIndexOf("/") + 1))
            : fullTarget;
        if (!baseTarget) return [];
        return linkPickNotes.filter((n) => {
            const nb = normText(n.base);
            const nbNoExt = normText(n.base.replace(/\.(selah|md)$/i, ""));
            const nt = normText(n.title || "");
            const folderBase = normText(`${n.folder || ""}/${n.base}`.replace(/^\/+/, ""));
            return nb === baseTarget || nbNoExt === baseTarget || nt === baseTarget || folderBase === fullTarget;
        });
    }, [linkPick, linkPickNotes]);

    const linkPickList = linkPickShowAll ? linkPickFiltered : linkPickCandidates;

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

        const replaceLinkTarget = async (
            b: { target: string; raw: string },
            newTarget: string,
            fallbackDisplay?: string
        ) => {
            if (!path || !newTarget || newTarget === b.target) return;
            await run("Replacing link…", async () => {
                await flushAll();
                const raw = await readTextFile(path);
                const { frontmatter, body } = parseNoteFile(raw);
                const escaped = b.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const re = new RegExp(`\\[\\[${escaped}(?:[#^][^\\]|]*)?(\\|[^\\]]*)?\\]\\]`, 'g');
                const newBody = body.replace(re, (_m, disp) => {
                    const display = disp ? disp.slice(1) : "";
                    if (display && display !== b.target) return `[[${newTarget}|${display}]]`;
                    if (fallbackDisplay && fallbackDisplay !== newTarget) {
                        return `[[${newTarget}|${fallbackDisplay}]]`;
                    }
                    return `[[${newTarget}]]`;
                });
                if (newBody === body) return;
                await writeFileAtomic(path, serializeNoteFile(frontmatter, newBody));
                window.dispatchEvent(new CustomEvent("note-rewritten", { detail: { path } }));
                window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
            });
        };

        const applyLinkReplacement = (entry: VaultNote) => {
            if (!linkPick) return;
            const list = linkPickNotes || [];
            const sameBase = list.filter((n) => n.base === entry.base);
            const topFolder = entry.folder ? entry.folder.split("/")[0] : "";
            const disambiguate = sameBase.length > 1 && !!topFolder;
            const newTarget = disambiguate ? `${topFolder}/${entry.base}` : entry.base;
            const b = linkPick;
            setLinkPick(null);
            void replaceLinkTarget(
                b,
                newTarget,
                disambiguate ? (entry.title || entry.base) : undefined
            );
        };

        const removeLinkRef = async (b: { target: string; raw: string }) => {
            if (!path) return;
            await run("Removing link…", async () => {
                await flushAll();
                const raw = await readTextFile(path);
                const { frontmatter, body } = parseNoteFile(raw);
                const escaped = b.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const re = new RegExp(`\\[\\[${escaped}(?:[#^][^\\]|]*)?(\\|[^\\]]*)?\\]\\]`, 'g');
                const newBody = body.replace(re, (_m, disp) => {
                    const display = disp ? disp.slice(1) : "";
                    return display || b.target;
                });
                if (newBody === body) return;
                await writeFileAtomic(path, serializeNoteFile(frontmatter, newBody));
                window.dispatchEvent(new CustomEvent("note-rewritten", { detail: { path } }));
                window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
            });
        };

        const ignoreLinkRef = async (b: { target: string; raw: string }) => {
            if (!path) return;
            await run("Ignoring link…", async () => {
                await flushAll();
                const raw = await readTextFile(path);
                const { frontmatter, body } = parseNoteFile(raw);
                const ignored = Array.isArray(frontmatter.ignoredLinks) ? (frontmatter.ignoredLinks as string[]) : [];
                if (!ignored.includes(b.target)) ignored.push(b.target);
                const newFm = { ...frontmatter, ignoredLinks: ignored };
                await writeFileAtomic(path, serializeNoteFile(newFm, body));
                window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
                window.dispatchEvent(new CustomEvent("note-frontmatter-changed", { detail: { path } }));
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
        onClick={(e) => { e.stopPropagation(); if (!busy) setPath(null); }}
        >
        {modal}
        {linkPick && (
            <div
                className="fixed inset-0 z-[900] bg-black/70 flex items-center justify-center p-6"
                onClick={(e) => { e.stopPropagation(); setLinkPick(null); }}
            >
                <div
                    data-opaque
                    className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[560px] max-w-[94vw] max-h-[78vh] flex flex-col overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                >
                    <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2a3136] bg-[#1a1e21] flex-shrink-0">
                        <Search size={14} className="text-blue-400" />
                        <span className="text-sm font-medium text-gray-100">
                            {linkPickShowAll ? "Choose any note to replace" : "Matching notes"}
                        </span>
                        <span className="text-[11px] text-gray-500 font-mono truncate">[[{linkPick.target}]]</span>
                        {linkPickShowAll && linkPickCandidates.length > 0 && (
                            <button
                                type="button"
                                onClick={() => setLinkPickShowAll(false)}
                                className="text-[11px] text-gray-400 hover:text-gray-200 px-1.5 py-0.5 rounded border border-[#2a3136]"
                            >
                                ← Suggestions
                            </button>
                        )}
                        <button
                            onClick={() => setLinkPick(null)}
                            className="ml-auto text-gray-500 hover:text-gray-300 p-0.5"
                        >
                            <X size={14} />
                        </button>
                    </div>

                    {linkPickShowAll && (
                        <div className="p-2 border-b border-[#2a3136] flex-shrink-0">
                            <div className="relative">
                                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
                                <input
                                    ref={linkPickInputRef}
                                    value={linkPickQuery}
                                    onChange={(e) => setLinkPickQuery(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Escape") {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setLinkPick(null);
                                        } else if (e.key === "ArrowDown") {
                                            e.preventDefault();
                                            setLinkPickIdx((i) => Math.min(i + 1, Math.max(0, linkPickFiltered.length - 1)));
                                        } else if (e.key === "ArrowUp") {
                                            e.preventDefault();
                                            setLinkPickIdx((i) => Math.max(i - 1, 0));
                                        } else if (e.key === "Enter") {
                                            e.preventDefault();
                                            const picked = linkPickFiltered[linkPickIdx];
                                            if (picked) applyLinkReplacement(picked);
                                        }
                                    }}
                                    placeholder="Search notes by title, folder or date…"
                                    className="w-full bg-[#0f1315] border border-[#30363d] rounded pl-8 pr-2 py-1.5 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
                                />
                            </div>
                        </div>
                    )}

                    <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
                        {linkPickNotes === null && (
                            <div className="flex items-center gap-2 justify-center py-8 text-xs text-gray-500">
                                <Loader2 size={13} className="animate-spin" /> Loading notes…
                            </div>
                        )}

                        {linkPickNotes !== null && !linkPickShowAll && linkPickCandidates.length === 0 && (
                            <div className="p-4 text-xs text-gray-500 italic text-center space-y-3">
                                <div>No direct matches for <span className="font-mono text-amber-200">[[{linkPick.target}]]</span>.</div>
                                <button
                                    type="button"
                                    onClick={() => setLinkPickShowAll(true)}
                                    className="px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded font-medium cursor-pointer"
                                >
                                    Other… (search all notes)
                                </button>
                            </div>
                        )}

                        {linkPickNotes !== null && linkPickShowAll && linkPickFiltered.length === 0 && (
                            <div className="p-4 text-xs text-gray-500 italic text-center">No notes found.</div>
                        )}

                        {linkPickList.map((n, idx) => {
                            const active = idx === linkPickIdx;
                            const folderLabel = n.folder || "";
                            const dateStr = prettyNoteDate(n.created || n.modified);
                            return (
                                <button
                                    key={n.path}
                                    type="button"
                                    ref={(el) => { if (active && el) el.scrollIntoView({ block: "nearest" }); }}
                                    onMouseEnter={() => setLinkPickIdx(idx)}
                                    onClick={() => applyLinkReplacement(n)}
                                    className={`w-full text-left flex items-center gap-2 px-2.5 py-2 rounded transition-colors ${
                                        active ? "bg-blue-600/20 text-blue-100" : "text-gray-300 hover:bg-[#2a3136]"
                                    }`}
                                >
                                    <span className="w-5 text-center flex-shrink-0">{n.icon || "📄"}</span>
                                    <span className="flex-1 min-w-0">
                                        <span className="block text-xs font-medium truncate">{n.title}</span>
                                        <span className="block text-[10px] text-gray-500 truncate">
                                            {[folderLabel, dateStr].filter(Boolean).join(" · ")}
                                        </span>
                                    </span>
                                </button>
                            );
                        })}

                        {!linkPickShowAll && linkPickCandidates.length > 0 && (
                            <div className="pt-2 mt-2 border-t border-[#2a3136]">
                                <button
                                    type="button"
                                    onClick={() => setLinkPickShowAll(true)}
                                    className="w-full text-left flex items-center justify-center gap-1.5 px-2.5 py-2 rounded border border-dashed border-[#30363d] hover:border-blue-500/60 hover:bg-[#2a3136]/50 text-xs text-gray-400 hover:text-gray-200 transition-colors cursor-pointer"
                                >
                                    <Search size={12} /> Other… (search all notes)
                                </button>
                            </div>
                        )}
                    </div>

                    <div className="px-3 py-2 border-t border-[#2a3136] text-[10px] text-gray-500 flex items-center justify-between flex-shrink-0">
                        <span>
                            {linkPickShowAll
                                ? "↑↓ to navigate · Enter to select · Esc to cancel"
                                : "Pick a matching note or choose Other… for all notes"}
                        </span>
                        <span>{linkPickList.length} note{linkPickList.length === 1 ? "" : "s"}</span>
                    </div>
                </div>
            </div>
        )}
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

            {/* ── Link errors ───────────────────────────────────── */}
            {brokenLinks.length > 0 && (
                <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-xs text-amber-300 font-medium">
                <AlertTriangle size={12} /> {brokenLinks.length} note link issue{brokenLinks.length === 1 ? "" : "s"}
                </div>
                {brokenLinks.map((b, idx) => (
                    <div key={`${b.raw}-${idx}`} className="rounded border border-[#2a3136] bg-[#0f1315] p-2">
                    <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-200">
                    <span className="font-mono text-amber-200">[[{b.target}]]</span>
                    {b.display && b.display !== b.target && (
                        <span className="text-gray-400 truncate">shown as “{b.display}”</span>
                    )}
                    {b.reason === "ambiguous" && (
                        <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-200 border border-amber-500/30">
                        ambiguous
                        </span>
                    )}
                    </div>
                    {b.context && (
                        <div className="text-[11px] text-gray-400 mt-1 leading-snug break-words">
                        {b.context}
                        </div>
                    )}
                    <div className="text-[10px] text-gray-500 mt-1">
                    {b.reason === "ambiguous"
                        ? <>Ambiguous link — {b.detail}.</>
                        : <>Target note <span className="font-mono">"{b.target}"</span> not found{b.detail ? ` (${b.detail})` : " in this vault"}.</>}
                    </div>
                    <div className="flex flex-wrap gap-2 mt-2">
                    <button className={primary} disabled={!!busy}
                    onClick={() => setLinkPick(b)}>
                    <Wrench size={11} /> Replace note…
                    </button>
                    <button className={btn} disabled={!!busy}
                    onClick={() => void removeLinkRef(b)}>
                    <MinusCircle size={11} /> Remove
                    </button>
                    <button className={btn} disabled={!!busy}
                    onClick={() => void ignoreLinkRef(b)}>
                    <EyeOff size={11} /> Ignore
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
