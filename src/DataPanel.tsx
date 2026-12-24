// src/DataPanel.tsx
import { useEffect, useMemo, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, readDir, mkdir, copyFile, exists, stat } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { flattenToObsidianMarkdown } from "./noteFormat";
import { flushAll } from "./flushRegistry";
import { writeFileAtomic } from "./safeWrite";
import {
    Upload, Download, Package, FileText, AlertTriangle, Check, Loader2,
    Search, FileUp, FolderOpen, X, ChevronRight, ChevronDown, Folder,
} from "lucide-react";
import {
    listVaultNotes, inspectForExport, exportPack, loadPack, importPack,
    analyzeMarkdown, commitMarkdownImport, collectMarkdownInFolder,
    findMissingFilesInFolder, checkImportedNotesLinks,
    type VaultNote, type LoadedPack, type ImportPlan, type PlannedRef,
    type ImportedLinkIssue,
} from "./notePorting";

// ── Custom Dropdown Component ──────────────────────────────────────────
function CustomDropdown({
    value,
    onChange,
    options,
    placeholder = "Select..."
}: {
    value: string;
    onChange: (val: string) => void;
    options: { value: string; label: string; icon?: string }[];
    placeholder?: string;
}) {
    const [isOpen, setIsOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
                setIsOpen(false);
            }
        };
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, []);

    const selectedOption = options.find(o => o.value === value);

    return (
        <div className="relative" ref={dropdownRef}>
        <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between bg-[#131819] border border-[#2a3136] rounded px-2 py-1.5 text-xs text-gray-200 outline-none hover:border-[#30363d] transition-colors"
        >
        <span className="flex items-center gap-1.5 truncate">
        {selectedOption ? (
            <>
            {selectedOption.icon && <span>{selectedOption.icon}</span>}
            {selectedOption.label}
            </>
        ) : (
            <span className="text-gray-500">{placeholder}</span>
        )}
        </span>
        <ChevronDown size={12} className={`text-gray-500 transition-transform ${isOpen ? "rotate-180" : ""}`} />
        </button>

        {isOpen && (
            <div className="absolute z-50 w-full mt-1 bg-[#1e2327] border border-[#2a3136] rounded shadow-lg max-h-60 overflow-y-auto py-1">
            {options.map((opt) => (
                <button
                key={opt.value}
                type="button"
                onClick={() => {
                    onChange(opt.value);
                    setIsOpen(false);
                }}
                className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 hover:bg-[#2a3136] transition-colors ${
                    value === opt.value ? "text-blue-400 bg-[#161a1d]" : "text-gray-300"
                }`}
                >
                {opt.icon && <span>{opt.icon}</span>}
                {opt.label}
                </button>
            ))}
            </div>
        )}
        </div>
    );
}

type Cat = { id: string; name: string; icon: string; mode: string; dirName: string };

type ExportNode = {
    name: string;
    fullPath: string;
    isFolder: boolean;
    children: ExportNode[];
    notePath?: string;
    noteData?: VaultNote;
};

function IndeterminateCheckbox({ checked, indeterminate, onChange }: { checked: boolean; indeterminate?: boolean; onChange: () => void; }) {
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (ref.current) ref.current.indeterminate = !!indeterminate;
    }, [indeterminate]);
    return <input type="checkbox" ref={ref} checked={checked} onChange={onChange} className="accent-blue-500 cursor-pointer" />;
}

const MEDIA_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|heic|tiff?|mp3|wav|ogg|oga|m4a|aac|flac|opus|mp4|webm|m4v|mov|mkv|ogv|avi|pdf|docx?|xlsx?|pptx?|zip|7z|rar|tar|gz)$/i;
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

    if (isAbs) {
        if (await fileExists(ref)) return ref;
        // fall through to search by basename if the absolute path doesn't exist anymore
    }
    try {
        const sameFolder = await join(noteDir, ref);
        if (await fileExists(sameFolder)) return sameFolder;
    } catch {}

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

    for (const root of assetRoots) {
        const found = await findByName(root, base, 0);
        if (found) return found;
    }
    return null;
}

function fixHtmlBlocks(md: string): string {
    let out = md;
    // Safely add newlines ONLY to div and center tags so Markdown renders inside them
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

async function exportSingleNoteMd(notePath: string, destRoot: string) {
    const fileName = notePath.split(/[\\/]/).pop() || "note.selah";
    const baseName = fileName.replace(/\.selah$/i, "");
    const noteDir = splitDir(notePath);

    const targetDir = await join(destRoot, baseName);
    await mkdir(targetDir, { recursive: true });

    await flushAll();
    const rawMd = flattenToObsidianMarkdown(await readTextFile(notePath));
    const md = convertSelahFormatting(fixHtmlBlocks(rawMd));

    const refMap = new Map<string, string>();
    const add = (raw: string, requireMediaExt: boolean) => {
        const v = raw.trim();
        if (!v) return;
        if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return;
        const clean = v.split("#")[0].split("?")[0];
        if (!clean) return;
        if (NOTE_EXT.test(clean)) return;
        if (requireMediaExt && !MEDIA_EXT.test(clean)) return;
        refMap.set(v, clean);
    };

    let m: RegExpExecArray | null;
    const imgRe = /!\[[^\]]*\]\(([^)]+)\)/g;
    while ((m = imgRe.exec(md))) add(m[1], false);

    // Catch HTML images too
    const htmlImgRe = /<img[^>]+src=["']?([^"'\s>]+)["']?/gi;
    while ((m = htmlImgRe.exec(md))) add(m[1], false);

    const linkRe = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;
    while ((m = linkRe.exec(md))) add(m[1], true);
    const wikiRe = /!?\[\[([^\]]+)\]\]/g;
    while ((m = wikiRe.exec(md))) {
        const p = m[1].split("|")[0].trim();
        add(p, true);
    }

    const rewrites = new Map<string, string>();
    let assetsDir: string | null = null;

    for (const [rawRef, cleanRef] of refMap) {
        const decoded = decodeRef(cleanRef);
        if (!decoded) continue;

        const src = await resolveSource(noteDir, decoded);
        if (!src) continue;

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
        } catch (e) {
            console.warn("[export] copy failed:", src, e);
        }
    }

    let out = md;
    for (const [from, to] of rewrites) {
        const escapedFrom = escapeRegExp(from);
        // Markdown links
        out = out.replace(new RegExp(`\\]\\(<?${escapedFrom}>?\\)`, 'g'), `](${to})`);
        // Wikilinks
        out = out.replace(new RegExp(`\\[\\[<?${escapedFrom}(\\|[^\\]]*)?>?\\]\\]`, 'g'), (_match, alias) => {
            return `[[${to}${alias || ''}]]`;
        });
        // HTML Images
        out = out.replace(new RegExp(`<img([^>]+)src=["']?${escapedFrom}["']?`, 'gi'), `<img$1src="${to}"`);
    }

    await writeFileAtomic(await join(targetDir, `${baseName}.md`), out);
}

function formatPrettyDate(iso: string, fallbackName: string = "", folder: string = ""): string {
  // 1. Check if the filename is a text date like "October 17, 2026"
  const cleanName = fallbackName.replace(/\.selah$/i, "");
  const parsedNameDate = Date.parse(cleanName);
  if (!isNaN(parsedNameDate) && cleanName.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{4})/i)) {
    return new Date(parsedNameDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  // 2. Look for YYYY-MM-DD or YYYY/MM/DD in the filename or folder path
  const textToSearch = `${folder} ${fallbackName}`;
  const match = textToSearch.match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (match) {
    const d = new Date(`${match[1]}-${match[2]}-${match[3]}T12:00:00`);
    if (!isNaN(d.getTime())) {
      return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    }
  }

  // 3. Fallback to the raw ISO timestamp, forcing local noon if it's just a date
  if (iso) {
    const dateOnly = iso.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dateOnly) {
       const d = new Date(`${dateOnly[1]}T12:00:00`);
       if (!isNaN(d.getTime())) return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    } else {
       const d = new Date(iso);
       if (!isNaN(d.getTime())) return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    }
  }
  return "";
}

export default function DataPanel({ vaultPath }: { vaultPath: string }) {
    const [cats, setCats] = useState<Cat[]>([]);
    const [catId, setCatId] = useState("");

    // Folder selection state
    const [folders, setFolders] = useState<string[]>([]);
    const [selectedFolder, setSelectedFolder] = useState("");
    const [isCreatingFolder, setIsCreatingFolder] = useState(false);
    const [newFolderName, setNewFolderName] = useState("");

    // export
    const [notes, setNotes] = useState<VaultNote[] | null>(null);
    const [picking, setPicking] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
    const [query, setQuery] = useState("");
    const [warn, setWarn] = useState<{ types: string[]; byNote: { title: string; types: string[] }[] } | null>(null);

    // import
    const [pack, setPack] = useState<LoadedPack | null>(null);
    const [plan, setPlan] = useState<ImportPlan | null>(null);
    const [importIssues, setImportIssues] = useState<ImportedLinkIssue[] | null>(null);
    const [lastImportedPaths, setLastImportedPaths] = useState<string[]>([]);
    const [fixingIssue, setFixingIssue] = useState<string | null>(null);
    const [issueInputs, setIssueInputs] = useState<Record<string, string>>({});
    const [issueSnippets, setIssueSnippets] = useState<Record<string, { lines: string[]; rawLines: string[] }>>({});
    const [reviewingIssue, setReviewingIssue] = useState<string | null>(null);

    // link picker for missing-note refs & import link issues
    const [linkPick, setLinkPick] = useState<{
        nid?: string;
        token?: string;
        currentTarget: string;
        issue?: ImportedLinkIssue;
    } | null>(null);
    const [linkPickQuery, setLinkPickQuery] = useState("");
    const [linkPickNotes, setLinkPickNotes] = useState<VaultNote[] | null>(null);
    const [linkPickExpanded, setLinkPickExpanded] = useState<Set<string>>(new Set());

    useEffect(() => {
        if (!linkPick && (!importIssues || importIssues.length === 0)) return;
        if (linkPick) setLinkPickQuery("");
        if (linkPickNotes) return;
        (async () => {
            const loaded = await listVaultNotes(vaultPath);
            setLinkPickNotes(loaded);
            const roots = new Set<string>();
            loaded.forEach(n => {
                const p = (n.folder || "").split("/").filter(Boolean);
                if (p.length) roots.add(p[0]);
            });
            setLinkPickExpanded(roots);
        })();
    }, [linkPick, importIssues, linkPickNotes, vaultPath]);

    useEffect(() => {
        if (!linkPick) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") setLinkPick(null);
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [linkPick]);

    useEffect(() => {
        if (!importIssues || importIssues.length === 0) {
            setIssueSnippets({});
            return;
        }
        let cancelled = false;
        (async () => {
            const next: Record<string, { lines: string[]; rawLines: string[] }> = {};
            for (let idx = 0; idx < importIssues.length; idx++) {
                const issue = importIssues[idx];
                const key = `${issue.notePath}-${issue.target}-${idx}`;
                try {
                    const text = await readTextFile(issue.notePath);
                    const allLines = text.split(/\r?\n/);
                    const targetEsc = escapeRegExp(issue.target);
                    const targetRe = new RegExp(`\\[\\[<?${targetEsc}(\\\\?\\|[^\\]]*)?>?\\]\\]`, "i");
                    let matched = allLines.filter(l => targetRe.test(l));
                    if (matched.length === 0) {
                        matched = allLines.filter(l => l.includes("[[") && (l.includes(issue.target) || (issue.display && l.includes(issue.display))));
                    }
                    if (matched.length === 0) {
                        matched = allLines.filter(l => l.includes(issue.target));
                    }
                    const rawLines = matched.slice(0, 4).map(l => {
                        const trimmed = l.trim();
                        return trimmed.length > 220 ? `${trimmed.slice(0, 220)}…` : trimmed;
                    });
                    next[key] = { rawLines, lines: rawLines };
                } catch {
                    next[key] = { rawLines: [], lines: [] };
                }
            }
            if (!cancelled) setIssueSnippets(next);
        })();
        return () => { cancelled = true; };
    }, [importIssues]);

    const [busy, setBusy] = useState<string | null>(null);
    const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);

    useEffect(() => {
        (async () => {
            try {
                const meta = JSON.parse(await readTextFile(await join(vaultPath, ".vault_metadata.json")));
                // Include EVERY category that has an ID
                const list: Cat[] = (meta.categories || [])
                    .filter((c: any) => c && c.id)
                    .map((c: any): Cat => ({
                        id:      c.id,
                        name:    c.name || c.id,
                        icon:    c.icon || "📄",
                        mode:    c.mode || "notes",
                        dirName: c.dirName || c.id,
                    }));
                setCats(list);
                setCatId((prev) => prev || list[0]?.id || "");
            } catch { setCats([]); }
        })();
    }, [vaultPath]);

    // Load existing folders (including nested ones) when a "Notes" category is selected
    useEffect(() => {
        (async () => {
            const c = cats.find(x => x.id === catId);
            if (!c || c.mode !== 'notes') {
                setFolders([]);
                setSelectedFolder("");
                setIsCreatingFolder(false);
                setNewFolderName("");
                return;
            }
            try {
                const dir = await join(vaultPath, c.dirName);
                const allFolders: string[] = [];

                // Recursive function to find all folders
                const walk = async (currentDir: string, currentPath: string, depth: number) => {
                    if (depth > 5) return; // Prevent going too deep
                    try {
                        const entries = await readDir(currentDir);
                        for (const e of entries) {
                            if (!e.name || e.name.startsWith('.') || e.name === 'assets' || e.name === '_attachments') continue;
                            if (e.isDirectory) {
                                const newPath = currentPath ? `${currentPath}/${e.name}` : e.name;
                                allFolders.push(newPath);
                                await walk(await join(currentDir, e.name), newPath, depth + 1);
                            }
                        }
                    } catch {}
                };

                await walk(dir, "", 0);
                setFolders(allFolders.sort());
            } catch {
                setFolders([]);
            }
        })();
    }, [catId, cats, vaultPath]);

    const destDir = async (): Promise<string | null> => {
        const c = cats.find((x) => x.id === catId);
        if (!c) return null;

        const isStructured = ["journal", "journals", "daily", "diary", "entries", "gallery", "abba"].includes(String(c.mode || "").toLowerCase());
        if (isStructured) {
            return await join(vaultPath, c.dirName);
        }

        let finalSub = selectedFolder;
        if (isCreatingFolder && newFolderName.trim()) {
            finalSub = newFolderName.trim().replace(/[\\/:*?"<>|]/g, "-");
        }

        return finalSub ? await join(vaultPath, c.dirName, finalSub) : await join(vaultPath, c.dirName);
    };

    const fail = (e: any) => { console.error(e); setMsg({ text: e?.message ?? String(e), error: true }); setBusy(null); };

    // ── export ────────────────────────────────────────────────────────────
    const openPicker = async () => {
        setPicking(true);
        if (!notes) {
            const loaded = await listVaultNotes(vaultPath);
            setNotes(loaded);
            // Auto-expand root categories so the user sees them immediately
            const rootPaths = new Set<string>();
            loaded.forEach(n => {
                const parts = (n.folder || "").split("/").filter(Boolean);
                if (parts.length > 0) rootPaths.add(parts[0]);
            });
            setExpandedFolders(prev => {
                const next = new Set(prev);
                rootPaths.forEach(p => next.add(p));
                return next;
            });
        }
    };

        const norm = (s: string) => s.toLowerCase().replace(/[,\s]+/g, " ").trim();

        const shown = useMemo(() => {
            const q = norm(query);
            if (!q) return notes || [];
            return (notes || []).filter((n) => {
                const prettyDate = formatPrettyDate(n.created, n.base, n.folder);
                return norm(
                    `${n.title} ${n.base} ${n.folder} ${n.created} ${n.modified} ${prettyDate} ${n.snippet}`
                ).includes(q);
            });
        }, [notes, query]);

        const toggle = (p: string) =>
        setSelected((prev) => { const n = new Set(prev); n.has(p) ? n.delete(p) : n.add(p); return n; });

    const buildExportTree = (notesList: VaultNote[]): ExportNode[] => {
        const root: ExportNode = { name: "Vault", fullPath: "", isFolder: true, children: [] };

        for (const note of notesList) {
            let folderParts = (note.folder || "").split("/").filter(Boolean);
            let current = root;
            let currentPath = "";
            for (const part of folderParts) {
                currentPath = currentPath ? `${currentPath}/${part}` : part;
                let child = current.children.find(c => c.isFolder && c.name === part);
                if (!child) {
                    child = { name: part, fullPath: currentPath, isFolder: true, children: [] };
                    current.children.push(child);
                }
                current = child;
            }
            current.children.push({
                name: note.title || note.base,
                fullPath: note.path,
                isFolder: false,
                children: [],
                notePath: note.path,
                noteData: note
            });
        }

        const sortTree = (node: ExportNode) => {
            node.children.sort((a, b) => {
                if (a.isFolder && !b.isFolder) return -1;
                if (!a.isFolder && b.isFolder) return 1;
                return a.name.localeCompare(b.name);
            });
            node.children.forEach(sortTree);
        };
        sortTree(root);
        return root.children;
    };

    const tree = useMemo(() => buildExportTree(shown), [shown]);

    const linkPickTree = useMemo(() => {
        if (!linkPickNotes) return [];
        const q = norm(linkPickQuery);
        const filtered = !q ? linkPickNotes : linkPickNotes.filter(n =>
            norm(`${n.title} ${n.base} ${n.folder} ${n.created}`).includes(q)
        );
        return buildExportTree(filtered);
    }, [linkPickNotes, linkPickQuery]);

    const getNotePaths = (node: ExportNode): string[] => {
        if (!node.isFolder) return [node.notePath!];
        return node.children.flatMap(getNotePaths);
    };

    const renderNode = (node: ExportNode, depth = 0): React.ReactNode => {
        const isExpanded = expandedFolders.has(node.fullPath);

        if (node.isFolder) {
            const childPaths = getNotePaths(node);
            const selectedCount = childPaths.filter(p => selected.has(p)).length;
            const allSelected = childPaths.length > 0 && selectedCount === childPaths.length;
            const someSelected = selectedCount > 0 && selectedCount < childPaths.length;

            return (
                <div key={node.fullPath}>
                    <div
                        className="flex items-center gap-1.5 px-2 py-1.5 hover:bg-[#141819] cursor-pointer rounded-sm select-none"
                        style={{ paddingLeft: depth * 16 + 8 }}
                        onClick={() => {
                            setExpandedFolders(prev => {
                                const next = new Set(prev);
                                if (next.has(node.fullPath)) next.delete(node.fullPath);
                                else next.add(node.fullPath);
                                return next;
                            });
                        }}
                    >
                        <div onClick={e => e.stopPropagation()} className="flex items-center">
                            <IndeterminateCheckbox
                                checked={allSelected}
                                indeterminate={someSelected}
                                onChange={() => {
                                    if (allSelected) {
                                        setSelected(prev => { const next = new Set(prev); childPaths.forEach(p => next.delete(p)); return next; });
                                    } else {
                                        setSelected(prev => { const next = new Set(prev); childPaths.forEach(p => next.add(p)); return next; });
                                    }
                                }}
                            />
                        </div>
                        <div className="w-4 h-4 flex items-center justify-center text-gray-500">
                            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </div>
                        {isExpanded ? <FolderOpen size={14} className="text-blue-400/80" /> : <Folder size={14} className="text-blue-400/80" />}
                        <span className="text-xs text-gray-200 truncate font-medium">{node.name}</span>
                        <span className="text-[10px] text-gray-500 ml-1">{childPaths.length}</span>
                    </div>
                    {isExpanded && (
                        <div>
                            {node.children.map(child => renderNode(child, depth + 1))}
                        </div>
                    )}
                </div>
            );
        } else {
            const n = node.noteData!;
            const topFolder = n.folder.split("/")[0];
            const catName = cats.find(c => c.dirName === topFolder)?.name || topFolder;
            const dateStr = formatPrettyDate(n.created || n.modified, n.base, n.folder);

            return (
                <label
                    key={n.path}
                    className="flex items-center gap-1.5 px-2 py-1.5 hover:bg-[#141819] cursor-pointer select-none"
                    style={{ paddingLeft: depth * 16 + 8 }}
                >
                    <input type="checkbox" checked={selected.has(n.path)} onChange={() => toggle(n.path)} className="accent-blue-500 cursor-pointer" />
                    <div className="w-4 h-4" />
                    <span className="w-5 text-center flex-shrink-0">{n.icon || "📄"}</span>
                    <span className="flex-1 min-w-0">
                        <span className="block text-xs text-gray-200 truncate">{n.title}</span>
                        {(catName || dateStr) && (
                            <span className="block text-[10px] text-gray-500 truncate">
                                {[catName, dateStr].filter(Boolean).join(" · ")}
                            </span>
                        )}
                    </span>
                </label>
            );
        }
    };

        const runExport = async () => {
            setWarn(null);
            try {
                const dest = await save({
                    defaultPath: "Selah-notes.selahpack",
                        filters: [{ name: "Selah note pack", extensions: ["selahpack"] }],
                });
                if (!dest) return;
                setBusy("Exporting…"); setMsg(null);
                const r = await exportPack(Array.from(selected), dest, setBusy);
                setBusy(null);
                setMsg({ text: `Exported ${r.notes} note${r.notes === 1 ? "" : "s"} with ${r.files} media file${r.files === 1 ? "" : "s"}.` });
            } catch (e) { fail(e); }
        };

        const startExport = async () => {
            if (selected.size === 0) return;
            setMsg(null);
            try {
                setBusy("Checking notes…");
                const info = await inspectForExport(Array.from(selected));
                setBusy(null);
                if (info.types.length > 0) { setWarn(info); return; }
                await runExport();
            } catch (e) { fail(e); }
        };

        const runExportMarkdown = async () => {
            try {
                const destRoot = await open({
                    directory: true,
                    multiple: false,
                    title: "Choose export destination folder",
                });
                if (!destRoot || typeof destRoot !== "string") return;
                setBusy("Exporting to Markdown…"); setMsg(null);
                let count = 0;
                for (const path of Array.from(selected)) {
                    setBusy(`Exporting ${count + 1}/${selected.size}...`);
                    await exportSingleNoteMd(path, destRoot);
                    count++;
                }
                setBusy(null);
                setMsg({ text: `Exported ${count} note${count === 1 ? "" : "s"} as Markdown folders.` });
            } catch (e) { fail(e); }
        };

        // ── import: pack ──────────────────────────────────────────────────────
        const pickPack = async () => {
            setMsg(null); setPlan(null); setImportIssues(null);
            try {
                const picked = await open({ multiple: false, filters: [{ name: "Selah note pack", extensions: ["selahpack"] }] });
                if (!picked || typeof picked !== "string") return;
                setBusy("Reading pack…");
                setPack(await loadPack(picked));
                setBusy(null);
            } catch (e) { fail(e); }
        };

        const runPackImport = async () => {
            if (!pack) return;
            try {
                const dir = await destDir();
                if (!dir) { setMsg({ text: "Pick a destination category first.", error: true }); return; }
                setImportIssues(null);
                setBusy("Importing…");
                const catForImport = cats.find((x) => x.id === catId);
                const isJournalImport = ["journal", "journals", "daily", "diary"].includes(String(catForImport?.mode || "").toLowerCase());
                const r = await importPack(pack, dir, setBusy, isJournalImport);
                let issues: ImportedLinkIssue[] = [];
                try {
                    setBusy("Checking links…");
                    issues = await checkImportedNotesLinks(r.imported, vaultPath);
                } catch (err) {
                    console.warn("[import] link check failed:", err);
                }
                setBusy(null); setPack(null);
                setImportIssues(issues.length > 0 ? issues : null);
                setLastImportedPaths(r.imported);
                setMsg({
                    text: `Imported ${r.imported.length} note${r.imported.length === 1 ? "" : "s"}.` +
                        (issues.length ? ` ${issues.length} link issue${issues.length === 1 ? "" : "s"} found.` : ""),
                });
            } catch (e) { fail(e); }
        };

        // ── import: markdown ──────────────────────────────────────────────────
        const analyze = async (sources: { absPath: string; rootDir: string | null }[]) => {
            const dir = await destDir();
            if (!dir) { setMsg({ text: "Pick a destination category first.", error: true }); return; }
            if (sources.length === 0) { setMsg({ text: "No markdown files found.", error: true }); return; }
            setBusy("Reading files and checking links…");
            const c = cats.find((x) => x.id === catId);
            const isJournal = ["journal", "journals", "daily", "diary"].includes(String(c?.mode || "").toLowerCase());
            setPlan(await analyzeMarkdown(sources, dir, isJournal));
            setBusy(null);
        };

        const pickMdFiles = async () => {
            setMsg(null); setPack(null); setImportIssues(null);
            try {
                const picked = await open({ multiple: true, filters: [{ name: "Markdown", extensions: ["md", "markdown"] }] });
                if (!picked) return;
                const list = (Array.isArray(picked) ? picked : [picked]).filter((p): p is string => typeof p === "string");
                await analyze(list.map((absPath) => ({ absPath, rootDir: null })));
            } catch (e) { fail(e); }
        };

        const pickMdFolder = async () => {
            setMsg(null); setPack(null); setImportIssues(null);
            try {
                const picked = await open({ directory: true, multiple: false });
                if (!picked || typeof picked !== "string") return;
                setBusy("Scanning folder…");
                const files = await collectMarkdownInFolder(picked);
                await analyze(files.map((absPath) => ({ absPath, rootDir: picked })));
            } catch (e) { fail(e); }
        };

        const patchRef = (nid: string, token: string, p: Partial<PlannedRef>) =>
        setPlan((pl) => pl && {
            ...pl,
            notes: pl.notes.map((n) => n.id !== nid ? n : {
                ...n, refs: n.refs.map((r) => r.token !== token ? r : { ...r, ...p }),
            }),
        });

        const browseFor = async (nid: string, r: PlannedRef) => {
            const picked = await open({ multiple: false });
            if (picked && typeof picked === "string") patchRef(nid, r.token, { resolved: picked, decision: "accepted" });
        };

        const browseForFolder = async (nid: string, r: PlannedRef) => {
            const picked = await open({ directory: true, multiple: false });
            if (!picked || typeof picked !== "string") return;
            setBusy("Searching folder…");
            try {
                const foundMap = await findMissingFilesInFolder(picked, [r.name]);
                const match = foundMap.get(r.name.toLowerCase());
                if (match) {
                    patchRef(nid, r.token, { resolved: match, decision: "accepted" });
                } else {
                    setMsg({ text: `Couldn't find "${r.name}" in that folder.`, error: true });
                }
            } catch (e) { fail(e); }
            setBusy(null);
        };

        const searchFolderBulk = async () => {
            if (!plan) return;
            const picked = await open({ directory: true, multiple: false });
            if (!picked || typeof picked !== "string") return;
            setBusy("Scanning folder for missing files…");
            try {
                const pendingRefs = plan.notes.flatMap(n => n.refs.filter(r => r.decision === "pending"));
                if (pendingRefs.length === 0) return;

                const uniqueNames = Array.from(new Set(pendingRefs.map(r => r.name)));
                const foundMap = await findMissingFilesInFolder(picked, uniqueNames);

                let foundCount = 0;
                const newPlan = { ...plan };
                newPlan.notes = newPlan.notes.map(n => ({
                    ...n,
                    refs: n.refs.map(r => {
                        if (r.decision === "pending") {
                            const match = foundMap.get(r.name.toLowerCase());
                            if (match) {
                                foundCount++;
                                return { ...r, resolved: match, decision: "accepted" as const };
                            }
                        }
                        return r;
                    })
                }));

                setPlan(newPlan);
                setBusy(null);

                if (foundCount > 0) {
                    setMsg({ text: `Found ${foundCount} missing file${foundCount === 1 ? "" : "s"} in that folder!` });
                } else {
                    setMsg({ text: `Couldn't find any of the missing files in that folder.`, error: true });
                }
            } catch (e) { fail(e); }
        };

        const skipAll = () =>
        setPlan((pl) => pl && {
            ...pl,
            notes: pl.notes.map((n) => ({
                ...n, refs: n.refs.map((r) => r.decision === "pending" ? { ...r, decision: "skipped" as const } : r),
            })),
        });

        const pending = useMemo(() => {
            if (!plan) return [] as { nid: string; title: string; ref: PlannedRef }[];
            return plan.notes.flatMap((n) =>
            n.refs.filter((r) => r.decision === "pending").map((ref) => ({ nid: n.id, title: n.base, ref })));
        }, [plan]);

        const runMdImport = async () => {
            if (!plan) return;
            try {
                const importedPaths = plan.notes.map((n) => n.notePath);
                setImportIssues(null);
                setBusy("Importing…");
                const r = await commitMarkdownImport(plan, setBusy);
                let issues: ImportedLinkIssue[] = [];
                try {
                    setBusy("Checking links…");
                    issues = await checkImportedNotesLinks(importedPaths, vaultPath);
                } catch (err) {
                    console.warn("[import] link check failed:", err);
                }
                setBusy(null); setPlan(null);
                setImportIssues(issues.length > 0 ? issues : null);
                setLastImportedPaths(importedPaths);
                setMsg({
                    text: `Imported ${r.notes} note${r.notes === 1 ? "" : "s"}, copied ${r.copied} file${r.copied === 1 ? "" : "s"}` +
                    (r.skipped ? `, ${r.skipped} reference${r.skipped === 1 ? "" : "s"} left as "missing"` : "") +
                    (issues.length ? `; ${issues.length} link issue${issues.length === 1 ? "" : "s"} found.` : "."),
                });
            } catch (e) { fail(e); }
        };

        const btn = "flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 disabled:opacity-40 cursor-pointer";
        const primary = "flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded disabled:opacity-40 cursor-pointer font-medium";

        const totalRefs = plan ? plan.notes.reduce((n, x) => n + x.refs.length, 0) : 0;

        const getNoteLinkTarget = (n: VaultNote, allNotes: VaultNote[] | null): string => {
            const sameName = (allNotes || []).filter(x => x.base === n.base);
            if (sameName.length > 1 && n.folder) {
                return `${n.folder.split("/")[0]}/${n.base}`;
            }
            return n.base;
        };

        const getIssueCandidates = (issue: ImportedLinkIssue): VaultNote[] => {
            if (!linkPickNotes) return [];
            const t = norm(issue.target || "");
            if (!t) return [];
            return linkPickNotes.filter(n =>
                norm(n.base) === t ||
                norm(n.title) === t ||
                norm(n.base.replace(/\.selah$/i, "")) === t
            );
        };

        const fixImportIssue = async (issue: ImportedLinkIssue, newTargetRaw: string) => {
            const newTarget = newTargetRaw.trim();
            if (!newTarget) return;
            setBusy("Fixing link…");
            setFixingIssue(issue.notePath);
            try {
                const raw = await readTextFile(issue.notePath);
                const escaped = escapeRegExp(issue.target);
                const exactRe = new RegExp(`(!?)\\[\\[<?${escaped}>?(\\\\?\\|[^\\]]*)?>?\\]\\]`, "g");
                let replaced = false;
                let updated = raw.replace(exactRe, (_m, bang, alias) => {
                    replaced = true;
                    return `${bang}[[${newTarget}${alias || ""}]]`;
                });

                if (!replaced) {
                    const looseRe = /(!?)\[\[<?([^\]|>]+)>?(\\?\|[^\]]*)?>?\]\]/g;
                    updated = raw.replace(looseRe, (m, bang, rawTarget, alias) => {
                        if (
                            rawTarget.trim() === issue.target.trim() ||
                            decodeRef(rawTarget.trim()) === issue.target.trim()
                        ) {
                            replaced = true;
                            return `${bang}[[${newTarget}${alias || ""}]]`;
                        }
                        return m;
                    });
                }

                if (!replaced) {
                    throw new Error(`Couldn't find [[${issue.target}]] in ${issue.noteName}.`);
                }

                await writeFileAtomic(issue.notePath, updated);

                let remaining = (importIssues || []).filter(
                    x => !(x.notePath === issue.notePath && x.target === issue.target)
                );
                if (lastImportedPaths.length > 0) {
                    try {
                        remaining = await checkImportedNotesLinks(lastImportedPaths, vaultPath);
                    } catch (err) {
                        console.warn("[fix] link recheck failed:", err);
                    }
                }

                setImportIssues(remaining.length > 0 ? remaining : null);
                setMsg({
                    text: remaining.length > 0
                        ? `Updated link to [[${newTarget}]]. ${remaining.length} link issue${remaining.length === 1 ? "" : "s"} remaining.`
                        : `Fixed link to [[${newTarget}]]. All link issues resolved.`,
                });
            } catch (e) {
                fail(e);
            } finally {
                setBusy(null);
                setFixingIssue(null);
            }
        };

        const renderLinkPickNode = (node: ExportNode, depth = 0): React.ReactNode => {
            const isExpanded = linkPickExpanded.has(node.fullPath);

            if (node.isFolder) {
                return (
                    <div key={node.fullPath}>
                        <div
                            className="flex items-center gap-1.5 px-2 py-1.5 hover:bg-[#141819] cursor-pointer rounded-sm select-none"
                            style={{ paddingLeft: depth * 16 + 8 }}
                            onClick={() => {
                                setLinkPickExpanded(prev => {
                                    const next = new Set(prev);
                                    if (next.has(node.fullPath)) next.delete(node.fullPath);
                                    else next.add(node.fullPath);
                                    return next;
                                });
                            }}
                        >
                            <div className="w-4 h-4 flex items-center justify-center text-gray-500">
                                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            </div>
                            {isExpanded ? <FolderOpen size={14} className="text-blue-400/80" /> : <Folder size={14} className="text-blue-400/80" />}
                            <span className="text-xs text-gray-200 truncate font-medium">{node.name}</span>
                        </div>
                        {isExpanded && node.children.map(child => renderLinkPickNode(child, depth + 1))}
                    </div>
                );
            }

            const n = node.noteData!;
            const topFolder = n.folder.split("/")[0];
            const catName = cats.find(c => c.dirName === topFolder)?.name || topFolder;
            const dateStr = formatPrettyDate(n.created || n.modified, n.base, n.folder);

            return (
                <button
                    key={n.path}
                    type="button"
                    onClick={() => {
                        if (!linkPick) return;
                        const sameName = (linkPickNotes || []).filter(x => x.base === n.base);
                        const target = sameName.length > 1 && n.folder
                            ? `${n.folder.split("/")[0]}/${n.base}`
                            : n.base;
                        if (linkPick.issue) {
                            fixImportIssue(linkPick.issue, target);
                        } else if (linkPick.nid && linkPick.token) {
                            patchRef(linkPick.nid, linkPick.token, { resolved: target, decision: "accepted" });
                        }
                        setLinkPick(null);
                    }}
                    className="w-full text-left flex items-center gap-1.5 px-2 py-1.5 hover:bg-[#141819] cursor-pointer select-none"
                    style={{ paddingLeft: depth * 16 + 28 }}
                >
                    <span className="w-5 text-center flex-shrink-0">{n.icon || "📄"}</span>
                    <span className="flex-1 min-w-0">
                        <span className="block text-xs text-gray-200 truncate">{n.title}</span>
                        {(catName || dateStr) && (
                            <span className="block text-[10px] text-gray-500 truncate">
                                {[catName, dateStr].filter(Boolean).join(" · ")}
                            </span>
                        )}
                    </span>
                </button>
            );
        };

        return (
            <div className="p-5 space-y-6">
            {msg && (
                <div className={`flex items-start gap-2 rounded-md border p-3 text-xs ${
                    msg.error ? "border-red-500/30 bg-red-500/5 text-red-300" : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"}`}>
                    {msg.error ? <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" /> : <Check size={13} className="mt-0.5 flex-shrink-0" />}
                    <span className="flex-1 break-words">{msg.text}</span>
                    <button onClick={() => setMsg(null)}><X size={12} /></button>
                    </div>
            )}
            {busy && (
                <div className="flex items-center gap-2 text-xs text-gray-400">
                <Loader2 size={13} className="animate-spin" /> {busy}
                </div>
            )}
            {importIssues && importIssues.length > 0 && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-2">
                    <div className="flex items-center gap-2 text-amber-200 font-medium">
                        <AlertTriangle size={14} className="flex-shrink-0" />
                        <span>Link issues in imported notes ({importIssues.length})</span>
                        <button
                            onClick={() => setImportIssues(null)}
                            className="ml-auto text-amber-300/70 hover:text-amber-100 p-0.5"
                            title="Dismiss"
                        >
                            <X size={12} />
                        </button>
                    </div>
                    <div className="space-y-1.5 max-h-56 overflow-y-auto">
                        {importIssues.map((issue, idx) => (
                            <div key={`${issue.notePath}-${issue.target}-${idx}`} className="rounded border border-[#2a3136] bg-[#0f1315] p-2">
                                <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-200">
                                    <FileText size={11} className="text-gray-500 flex-shrink-0" />
                                    <span className="text-gray-400 truncate max-w-[200px]" title={issue.noteName}>
                                        {issue.noteName}
                                    </span>
                                    <span className="text-gray-600">→</span>
                                    <span className="font-mono text-amber-200">[[{issue.target}]]</span>
                                    {issue.display && issue.display !== issue.target && (
                                        <span className="text-gray-500 truncate">shown as “{issue.display}”</span>
                                    )}
                                    <span className={`text-[9px] px-1.5 py-0.5 rounded-full border ${
                                        issue.reason === "ambiguous"
                                            ? "bg-amber-500/20 text-amber-200 border-amber-500/30"
                                            : "bg-red-500/20 text-red-200 border-red-500/30"
                                    }`}>
                                        {issue.reason}
                                    </span>
                                </div>
                                <div className="text-[10px] text-gray-500 mt-1">
                                    {issue.reason === "ambiguous"
                                        ? `Ambiguous — ${issue.detail}.`
                                        : `Missing — ${issue.detail}.`}
                                </div>
                                <div className="mt-1.5">
                                    <button
                                        className={btn}
                                        onClick={() => {
                                            window.dispatchEvent(
                                                new CustomEvent("open-note", { detail: { path: issue.notePath } })
                                            );
                                        }}
                                    >
                                        <FileText size={11} /> Review
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* ── EXPORT ─────────────────────────────────────────────────── */}
            <div>
            <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
            <Upload size={10} /> Export notes
            </div>
            <p className="text-[11px] text-gray-500 mb-3 leading-snug">
            Bundles the notes you pick, plus all their photos, audio, video and files, into one
            <span className="font-mono"> .selahpack</span> file you can import into another vault or send to a friend.
            Links between notes ([[wiki links]]) aren't followed, so export linked notes together.
            </p>

            {!picking ? (
                <button className={btn} onClick={openPicker}><Package size={12} /> Choose notes…</button>
            ) : (
                <div className="rounded-md border border-[#2a3136] bg-[#131819]">
                <div className="p-2 border-b border-[#2a3136] flex items-center gap-2">
                <div className="relative flex-1">
                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
                <input
                value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search notes…"
                className="w-full bg-[#0f1315] border border-[#30363d] rounded pl-8 pr-2 py-1.5 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
                />
                </div>
                <button className="text-[11px] text-gray-400 hover:text-gray-100 px-2"
                onClick={() => setSelected(new Set(shown.map((n) => n.path)))}>Select shown</button>
                <button className="text-[11px] text-gray-400 hover:text-gray-100 px-2"
                onClick={() => setSelected(new Set(notes?.map(n => n.path) || []))}>Whole Vault</button>
                <button className="text-[11px] text-gray-400 hover:text-gray-100 px-2"
                onClick={() => setSelected(new Set())}>None</button>
                </div>
                <div className="max-h-64 overflow-y-auto p-2 space-y-0.5">
                {notes === null && <div className="p-3 text-xs text-gray-500">Loading notes…</div>}
                {notes && shown.length === 0 && <div className="p-3 text-xs text-gray-500 italic">No notes found.</div>}
                {tree.map(node => renderNode(node, 0))}
                </div>
                <div className="p-2 border-t border-[#2a3136] flex items-center justify-between">
                <span className="text-[11px] text-gray-500">{selected.size} selected</span>
                <div className="flex items-center gap-2">
                <button className={btn} disabled={selected.size === 0 || !!busy} onClick={runExportMarkdown}>
                Export as Markdown Folder…
                </button>
                <button className={primary} disabled={selected.size === 0 || !!busy} onClick={startExport}>
                <Download size={12} /> Export .selahpack
                </button>
                </div>
                </div>
                </div>
            )}

            {warn && (
                <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-[11px] text-amber-300">
                <div className="flex items-center gap-2 font-medium mb-1"><AlertTriangle size={13} /> Some notes use plugin blocks</div>
                <p className="leading-snug mb-2">
                Whoever opens this pack needs the plugin(s) that provide these block types, otherwise those blocks may not display:
                </p>
                <ul className="mb-2 space-y-0.5">
                {warn.byNote.map((b) => (
                    <li key={b.title}><span className="text-amber-200">{b.title}</span> — <span className="font-mono">{b.types.join(", ")}</span></li>
                ))}
                </ul>
                <div className="flex gap-2">
                <button className={btn} onClick={() => setWarn(null)}>Cancel</button>
                <button className={primary} onClick={runExport}>Ignore & export anyway</button>
                </div>
                </div>
            )}
            </div>

            {/* ── IMPORT ─────────────────────────────────────────────────── */}
            <div className="border-t border-[#2a3136] pt-5">
            <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
            <Download size={10} /> Import notes
            </div>

            <div className={`grid ${!["journal", "journals", "daily", "diary", "entries", "gallery", "abba"].includes(String(cats.find(c => c.id === catId)?.mode || "").toLowerCase()) ? "grid-cols-2" : "grid-cols-1"} gap-2 mb-3`}>
            <div>
            <label className="text-[10px] uppercase tracking-wider text-gray-500 block mb-1">Destination category</label>
            <CustomDropdown
                value={catId}
                placeholder="No categories — create one first"
                onChange={(val) => {
                    setCatId(val);
                    setSelectedFolder("");
                    setIsCreatingFolder(false);
                    setNewFolderName("");
                }}
                options={cats.map((c) => ({ value: c.id, label: c.name, icon: c.icon }))}
            />
            </div>

            {/* Folder Dropdown for Notes Categories */}
            {!["journal", "journals", "daily", "diary", "entries", "gallery", "abba"].includes(String(cats.find(c => c.id === catId)?.mode || "").toLowerCase()) && (
                <div>
                <label className="text-[10px] uppercase tracking-wider text-gray-500 block mb-1">Into folder (optional)</label>
                {!isCreatingFolder ? (
                    <CustomDropdown
                        value={selectedFolder}
                        onChange={(val) => {
                            if (val === "__NEW__") {
                                setIsCreatingFolder(true);
                                setSelectedFolder("");
                            } else {
                                setSelectedFolder(val);
                            }
                        }}
                        options={[
                            { value: "", label: "(Root - No folder)" },
                            ...folders.map(f => ({ value: f, label: f })),
                            { value: "__NEW__", label: "+ Create new folder..." }
                        ]}
                    />
                ) : (
                    <div className="flex gap-2">
                        <input
                            autoFocus
                            value={newFolderName}
                            onChange={(e) => setNewFolderName(e.target.value)}
                            placeholder="New folder name..."
                            className="w-full bg-[#131819] border border-[#2a3136] rounded px-2 py-1.5 text-xs text-gray-200 outline-none"
                        />
                        <button
                            onClick={() => setIsCreatingFolder(false)}
                            className="px-2 py-1.5 bg-[#2a3136] hover:bg-[#30363d] rounded text-xs text-gray-200"
                        >
                            Cancel
                        </button>
                    </div>
                )}
                </div>
            )}
            </div>

            <div className="flex flex-wrap gap-2">
            <button className={btn} onClick={pickPack} disabled={!!busy || !catId}><Package size={12} /> Selah pack…</button>
            <button className={btn} onClick={pickMdFiles} disabled={!!busy || !catId}><FileUp size={12} /> Markdown files…</button>
            <button className={btn} onClick={pickMdFolder} disabled={!!busy || !catId}><FolderOpen size={12} /> Markdown folder…</button>
            </div>
            <p className="text-[10px] text-gray-600 mt-2 leading-snug">
            For Notion or Obsidian, import the whole <strong>folder</strong> (unzip a Notion export first) so images and
            linked notes can be found. Links between the imported notes are converted to Selah [[links]] and
            image paths are rewritten.
            </p>
            <p className="text-[10px] text-gray-500 mt-1.5 leading-snug">
            Using Obsidian? Export notes with the{" "}
            <a
                href="https://github.com/El3ctricFX/obsidian-selah-export"
                target="_blank"
                rel="noreferrer"
                className="text-blue-400 hover:text-blue-300 underline"
            >
                Selah Exporter
            </a>{" "}
            plugin, then import the resulting <span className="font-mono">.selahpack</span> above.
            </p>

            {/* pack preview */}
            {pack && (
                <div className="mt-3 rounded-md border border-[#2a3136] bg-[#131819] p-3 text-xs">
                <div className="text-gray-200 mb-1">{pack.manifest.notes.length} note{pack.manifest.notes.length === 1 ? "" : "s"} in this pack</div>
                <div className="text-[11px] text-gray-500 mb-2 max-h-24 overflow-y-auto">
                {pack.manifest.notes.map((n) => <div key={n.dir} className="truncate">• {n.title}</div>)}
                </div>
                {pack.missingPluginTypes.length > 0 && (
                    <div className="mb-2 rounded border border-amber-500/30 bg-amber-500/5 p-2 text-[11px] text-amber-300">
                    <div className="flex items-center gap-1.5 font-medium"><AlertTriangle size={12} /> Missing plugin blocks</div>
                    These notes use block types you don't have installed:{" "}
                    <span className="font-mono">{pack.missingPluginTypes.join(", ")}</span>. They may not display until you install the matching plugin.
                    </div>
                )}
                <div className="flex gap-2">
                <button className={btn} onClick={() => setPack(null)}>Cancel</button>
                <button className={primary} onClick={runPackImport} disabled={!!busy}>
                {pack.missingPluginTypes.length > 0 ? "Ignore & import anyway" : "Import"}
                </button>
                </div>
                </div>
            )}

            {/* markdown plan */}
            {plan && (
                <div className="mt-3 rounded-md border border-[#2a3136] bg-[#131819] p-3 text-xs">
                <div className="text-gray-200">
                {plan.notes.length} note{plan.notes.length === 1 ? "" : "s"} ready ·{" "}
                {totalRefs} image/file reference{totalRefs === 1 ? "" : "s"} ·{" "}
                {totalRefs - pending.length} found
                {pending.length > 0 && <span className="text-amber-300"> · {pending.length} need your help</span>}
                </div>

                {pending.length > 0 && (
                    <div className="mt-3 space-y-2">
                    <div className="flex items-center justify-between mb-3 border-b border-[#2a3136] pb-2">
                        <span className="text-[11px] text-amber-200 font-medium">Missing files & links ({pending.length})</span>
                        <button className={btn} onClick={searchFolderBulk} disabled={!!busy}>
                            <FolderOpen size={11} /> Search Folder for all…
                        </button>
                    </div>
                    {pending.map(({ nid, title, ref }) =>
                        ref.kind === "link" ? (
                        <div key={ref.token} className="rounded border border-amber-500/30 bg-amber-500/5 p-2">
                        <div className="text-[11px] text-amber-200 flex items-center gap-1.5">
                        <FileText size={11} /> <span className="truncate">{title}</span>
                        </div>
                        <div className="text-[11px] text-gray-300 mt-0.5">
                        Broken link: <span className="font-mono">[[{ref.linkTarget ?? ref.name}]]</span>
                        </div>
                        <div className="flex flex-wrap gap-2 mt-1.5">
                        <button
                        className={btn}
                        onClick={() => setLinkPick({ nid, token: ref.token, currentTarget: ref.linkTarget ?? ref.name })}
                        >
                        Choose note…
                        </button>
                        <button className={btn} onClick={() => patchRef(nid, ref.token, { decision: "skipped" })}>
                        Ignore
                        </button>
                        </div>
                        </div>
                        ) : (
                        <div key={ref.token} className="rounded border border-amber-500/30 bg-amber-500/5 p-2">
                        <div className="text-[11px] text-amber-200 flex items-center gap-1.5">
                        <FileText size={11} /> <span className="truncate">{title}</span>
                        </div>
                        <div className="text-[11px] text-gray-300 mt-0.5">
                        Couldn't find <span className="font-mono">{ref.name}</span>
                        </div>
                        <div className="text-[10px] text-gray-500 font-mono break-all">{ref.raw}</div>

                        {ref.candidates.length > 0 && (
                            <div className="mt-1.5">
                            <div className="text-[11px] text-gray-300 mb-1">Is this the right file?</div>
                            {ref.candidates.map((c) => (
                                <div key={c} className="flex items-center gap-2 mb-1">
                                <span className="flex-1 text-[10px] text-gray-400 font-mono break-all">{c}</span>
                                <button className={primary} onClick={() => patchRef(nid, ref.token, { resolved: c, decision: "accepted" })}>
                                Yes, use it
                                </button>
                                </div>
                            ))}
                            </div>
                        )}
                        <div className="flex flex-wrap gap-2 mt-1.5">
                        <button className={btn} onClick={() => browseFor(nid, ref)}>
                        <FileUp size={11} /> {ref.candidates.length ? "Pick a different file…" : "Find file…"}
                        </button>
                        <button className={btn} onClick={() => browseForFolder(nid, ref)}>
                        <FolderOpen size={11} /> Find folder…
                        </button>
                        <button className={btn} onClick={() => patchRef(nid, ref.token, { decision: "skipped" })}>Skip</button>
                        </div>
                        </div>
                        )
                    )}
                    <button className="text-[11px] text-gray-400 hover:text-gray-100" onClick={skipAll}>
                    Skip all {pending.length} remaining
                    </button>
                    </div>
                )}

                <div className="flex gap-2 mt-3">
                <button className={btn} onClick={() => setPlan(null)}>Cancel</button>
                <button className={primary} onClick={runMdImport} disabled={!!busy || pending.length > 0}>
                Import {plan.notes.length} note{plan.notes.length === 1 ? "" : "s"}
                </button>
                </div>
                {pending.length > 0 && (
                    <p className="text-[10px] text-gray-600 mt-1.5">Resolve or skip the items above to continue.</p>
                )}
                </div>
            )}
            </div>
            {linkPick && (
                <div
                    className="fixed inset-0 z-[800] bg-black/70 flex items-center justify-center p-6"
                    onClick={() => setLinkPick(null)}
                >
                    <div
                        data-opaque
                        className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[600px] max-w-[94vw] max-h-[80vh] flex flex-col overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2a3136] bg-[#1a1e21] flex-shrink-0">
                            <span className="text-sm font-medium text-gray-100">Choose a note to link to</span>
                            <button
                                onClick={() => setLinkPick(null)}
                                className="ml-auto text-gray-500 hover:text-gray-300 p-0.5"
                            >
                                <X size={14} />
                            </button>
                        </div>
                        <div className="p-2 border-b border-[#2a3136] flex-shrink-0">
                            <div className="relative">
                                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
                                <input
                                    autoFocus
                                    value={linkPickQuery}
                                    onChange={(e) => setLinkPickQuery(e.target.value)}
                                    placeholder="Search notes…"
                                    className="w-full bg-[#0f1315] border border-[#30363d] rounded pl-8 pr-2 py-1.5 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
                                />
                            </div>
                        </div>
                        <div className="flex-1 overflow-y-auto p-2">
                            {linkPickNotes === null && <div className="p-3 text-xs text-gray-500">Loading notes…</div>}
                            {linkPickNotes && linkPickTree.length === 0 && (
                                <div className="p-3 text-xs text-gray-500 italic">No notes found.</div>
                            )}
                            {linkPickTree.map(node => renderLinkPickNode(node, 0))}
                        </div>
                        <div className="p-2 border-t border-[#2a3136] text-[10px] text-gray-500 flex-shrink-0">
                            Current target: <span className="font-mono text-gray-400">{linkPick.currentTarget}</span>
                        </div>
                    </div>
                </div>
            )}
            </div>
        );
}
