// src/TemplatesPanel.tsx
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import EmojiPicker, { EmojiStyle, Theme } from "emoji-picker-react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import {
    Plus, Trash2, Pencil, Download, Check, X, Smile, ArrowDownToLine, ArrowUpFromLine, ChevronDown,
} from "lucide-react";
import { parseNoteFile } from "./noteFormat";
import {
    loadTemplateData,
    saveTemplateData,
    TEMPLATE_PRESETS,
    type NoteTemplate,
    type TemplateData,
    type TemplatePreset,
} from "./templates";

type Target = { key: string; label: string; hint: string };
type Msg = { text: string; kind: "warn" | "error" | "success" };

const ABBA_SECTIONS: { id: string; label: string }[] = [
    { id: "prayers", label: "Prayer" },
{ id: "studies", label: "Bible Study" },
{ id: "testimonies", label: "Testimonies" },
{ id: "events", label: "Events" },
];

const btn =
"flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 disabled:opacity-40 cursor-pointer";
const primary =
"flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded disabled:opacity-40 cursor-pointer font-medium";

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
        <div className="relative w-full" ref={dropdownRef}>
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

const newId = () => `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export default function TemplatesPanel({ vaultPath }: { vaultPath: string }) {
    const [data, setData] = useState<TemplateData>({ templates: [], defaults: {} });
    const [targets, setTargets] = useState<Target[]>([]);
    const [editing, setEditing] = useState<NoteTemplate | null>(null);
    const [msg, setMsg] = useState<Msg | null>(null);
    const [iconPicker, setIconPicker] = useState<{ id: string; top: number; left: number } | null>(null);
    const iconPickerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!iconPicker) return;
        const onDown = (e: MouseEvent) => {
            if (iconPickerRef.current?.contains(e.target as Node)) return;
            setIconPicker(null);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") setIconPicker(null);
        };
            document.addEventListener("mousedown", onDown);
            document.addEventListener("keydown", onKey);
            return () => {
                document.removeEventListener("mousedown", onDown);
                document.removeEventListener("keydown", onKey);
            };
    }, [iconPicker]);

    const openIconPicker = (e: React.MouseEvent, id: string) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        const W = 320;
        const H = 404;
        setIconPicker({
            id,
            top: Math.max(12, Math.min(r.bottom + 4, window.innerHeight - H - 12)),
                      left: Math.max(12, Math.min(r.left, window.innerWidth - W - 12)),
        });
    };

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const d = await loadTemplateData(vaultPath);
            let cats: any[] = [];
            try {
                const raw = await readTextFile(await join(vaultPath, ".vault_metadata.json"));
                cats = JSON.parse(raw).categories || [];
            } catch {}
            const t: Target[] = [];
            for (const c of cats) {
                if (!c?.id) continue;
                const name = `${c.icon || ""} ${c.name}`.trim();
                if (c.mode === "journal") t.push({ key: c.id, label: name, hint: "new daily entries" });
                else if (c.mode === "notes") t.push({ key: c.id, label: name, hint: "new notes" });
                else if (c.mode === "entries") t.push({ key: c.id, label: name, hint: "new entries" });
                else if (c.mode === "abba") {
                    for (const s of ABBA_SECTIONS) {
                        t.push({ key: `${c.id}:${s.id}`, label: `${name} › ${s.label}`, hint: "new items" });
                    }
                }
            }
            if (!cancelled) {
                setData(d);
                setTargets(t);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [vaultPath]);

    const persist = async (next: TemplateData) => {
        setData(next);
        try {
            await saveTemplateData(vaultPath, next);
        } catch (e) {
            console.error("[templates] save failed:", e);
        }
    };

    const saveEditing = async () => {
        if (!editing) return;
        const t: NoteTemplate = { ...editing, name: editing.name.trim() || "Untitled template" };
        const exists = data.templates.some((x) => x.id === t.id);
        await persist({
            ...data,
            templates: exists
            ? data.templates.map((x) => (x.id === t.id ? t : x))
            : [...data.templates, t],
        });
        setEditing(null);
    };

    const removeTemplate = async (id: string) => {
        const defaults = { ...data.defaults };
        for (const k of Object.keys(defaults)) if (defaults[k] === id) delete defaults[k];
        await persist({ templates: data.templates.filter((t) => t.id !== id), defaults });
    };

    const addPreset = async (p: TemplatePreset) => {
        await persist({
            ...data,
            templates: [...data.templates, { id: newId(), name: p.name, icon: p.icon, body: p.body, presetId: p.id }],
        });
    };

    const importFromNote = async () => {
        setMsg(null);
        try {
            const picked = await open({
                multiple: false,
                defaultPath: vaultPath,
                    filters: [{ name: "Selah note", extensions: ["selah"] }],
            });
            if (!picked || typeof picked !== "string") return;
            const { frontmatter, body } = parseNoteFile(await readTextFile(picked));
            const base = (picked.split(/[/\\]/).pop() || "Template").replace(/\.selah$/i, "");
            setEditing({
                id: newId(),
                       name: (frontmatter.title as string) || base,
                       icon: (frontmatter.icon as string) || "",
                       body: body.trim(),
            });
            if (body.includes("assets/")) {
                setMsg({
                    text: "This note references images/files. Those don't get copied into new notes, so remove them from the template text.",
                    kind: "warn",
                });
            }
        } catch (e: any) {
            setMsg({ text: e?.message ?? String(e), kind: "error" });
        }
    };

    // ── Export all templates to a JSON file ────────────────────────────
    const exportTemplates = async () => {
        setMsg(null);
        try {
            const out = await save({
                title: "Export templates",
                defaultPath: `selah-templates-${new Date().toISOString().slice(0, 10)}.json`,
                    filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (!out) return;
            const ids = new Set(data.templates.map((t) => t.id));
            // Drop defaults that point at deleted templates.
            const cleanedDefaults: Record<string, string> = {};
            for (const [k, v] of Object.entries(data.defaults)) {
                if (ids.has(v)) cleanedDefaults[k] = v;
            }
            const payload = {
                kind: "selah-templates",
                version: 1,
                exportedAt: new Date().toISOString(),
                templates: data.templates,
                defaults: cleanedDefaults,
            };
            await writeTextFile(out, JSON.stringify(payload, null, 2));
            setMsg({
                text: `Exported ${data.templates.length} template${data.templates.length === 1 ? "" : "s"}.`,
                kind: "success",
            });
        } catch (e: any) {
            setMsg({ text: `Export failed: ${e?.message ?? String(e)}`, kind: "error" });
        }
    };

    // ── Import templates from a JSON file (appends, never overwrites) ──
    const importTemplates = async () => {
        setMsg(null);
        try {
            const picked = await open({
                multiple: false,
                title: "Import templates",
                filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (!picked || typeof picked !== "string") return;
            const parsed = JSON.parse(await readTextFile(picked));
            // Accept: (a) our export format, (b) a bare array of templates,
            // (c) the templates array out of a .vault_metadata.json.
            const incoming: unknown[] = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.templates)
            ? parsed.templates
            : [];
            if (incoming.length === 0) {
                setMsg({ text: "No templates found in that file.", kind: "warn" });
                return;
            }

            const existingIds = new Set(data.templates.map((t) => t.id));
            const idMap = new Map<string, string>(); // old id → new id
            const added: NoteTemplate[] = [];

            for (const raw of incoming) {
                if (!raw || typeof raw !== "object") continue;
                const r = raw as Record<string, unknown>;
                const name =
                typeof r.name === "string" && r.name.trim() ? r.name.trim() : "Untitled template";
                const body = typeof r.body === "string" ? r.body : "";
                const icon = typeof r.icon === "string" ? r.icon : "";
                const presetId = typeof r.presetId === "string" ? r.presetId : undefined;
                let id = typeof r.id === "string" && r.id ? r.id : newId();
                if (existingIds.has(id)) {
                    const old = id;
                    id = newId();
                    idMap.set(old, id);
                } else {
                    idMap.set(id, id);
                }
                existingIds.add(id);
                added.push({ id, name, icon, body, presetId });
            }

            if (added.length === 0) {
                setMsg({ text: "That file didn't contain any valid templates.", kind: "warn" });
                return;
            }

            // Carry over defaults for keys this vault doesn't already have set.
            const nextDefaults: Record<string, string> = { ...data.defaults };
            const incomingDefaults = parsed?.defaults;
            if (incomingDefaults && typeof incomingDefaults === "object") {
                for (const [key, tid] of Object.entries(incomingDefaults as Record<string, unknown>)) {
                    if (typeof tid !== "string") continue;
                    if (key in nextDefaults) continue;
                    const mapped = idMap.get(tid);
                    if (mapped && added.some((t) => t.id === mapped)) {
                        nextDefaults[key] = mapped;
                    }
                }
            }

            await persist({ templates: [...data.templates, ...added], defaults: nextDefaults });
            setMsg({
                text: `Imported ${added.length} template${added.length === 1 ? "" : "s"}.`,
                kind: "success",
            });
        } catch (e: any) {
            setMsg({ text: `Import failed: ${e?.message ?? String(e)}`, kind: "error" });
        }
    };

    const setDefault = async (key: string, templateId: string) => {
        const defaults = { ...data.defaults };
        if (templateId) defaults[key] = templateId;
        else delete defaults[key];
        await persist({ ...data, defaults });
    };

    return (
        <>
        <div className="p-5 space-y-6">
        <p className="text-[11px] text-gray-500 leading-snug">
        Templates are reusable starting text for new notes. None are set by default. Use one
        manually from the <span className="font-mono">/</span> menu (“Insert template”), or pick a
        default below so it fills in automatically. Placeholders:{" "}
        <span className="font-mono">{"{{date}} {{weekday}} {{time}} {{month}} {{year}}"}</span>. For
        journal days, <span className="font-mono">{"{{date}}"}</span> is that day's date.
        </p>

        {msg && (
            <div
            className={
                "rounded border p-2 text-[11px] " +
                (msg.kind === "error"
                ? "border-red-500/30 bg-red-500/5 text-red-300"
                : msg.kind === "success"
                ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-300"
                : "border-amber-500/30 bg-amber-500/5 text-amber-300")
            }
            >
            {msg.text}
            </div>
        )}

        {/* ── My templates ── */}
        <div>
        <div className="flex items-center gap-2 mb-2">
        <div className="text-[10px] uppercase tracking-wider text-gray-500">My templates</div>
        <div className="ml-auto flex gap-2">
        <button className={btn} onClick={importFromNote}>
        <Download size={12} /> From a note…
        </button>
        <button
        className={primary}
        onClick={() => setEditing({ id: newId(), name: "", icon: "", body: "" })}
        >
        <Plus size={12} /> New template
        </button>
        </div>
        </div>

        {data.templates.length === 0 && !editing && (
            <p className="text-xs text-gray-500 italic py-2">
            No templates yet. Create one, import it from a note you've written, or add a preset
            below.
            </p>
        )}

        <div className="space-y-1.5">
        {data.templates.map((t) => (
            <div
            key={t.id}
            className="flex items-center gap-2 rounded-md border border-[#2a3136] bg-[#131819] px-3 py-2"
            >
            <span className="text-base w-6 text-center flex justify-center items-center">
            {t.icon || <Smile size={14} className="text-gray-400" />}
            </span>
            <span className="flex-1 min-w-0 text-xs text-gray-100 truncate">{t.name}</span>
            <button
            className="p-1 text-gray-500 hover:text-gray-100"
            title="Change icon"
            onClick={(e) => openIconPicker(e, t.id)}
            >
            <Smile size={12} />
            </button>
            <button
            className="p-1 text-gray-500 hover:text-gray-100"
            title="Edit"
            onClick={() => setEditing(t)}
            >
            <Pencil size={12} />
            </button>
            <button
            className="p-1 text-gray-500 hover:text-red-400"
            title="Delete"
            onClick={() => removeTemplate(t.id)}
            >
            <Trash2 size={12} />
            </button>
            </div>
        ))}
        </div>

        {editing && (
            <div className="mt-3 rounded-md border border-[#2a3136] bg-[#131819] p-3 space-y-2">
            <div className="flex gap-2">
            <button
            type="button"
            onClick={(e) => openIconPicker(e, editing.id)}
            className="flex items-center justify-center w-12 h-9 bg-[#0f1315] border border-[#30363d] rounded px-1 py-1.5 text-sm text-gray-100 hover:border-blue-500 outline-none"
            title="Change icon"
            >
            {editing.icon ? (
                <span className="text-sm leading-none">{editing.icon}</span>
            ) : (
                <Smile size={14} className="text-gray-400" />
            )}
            </button>
            <input
            value={editing.name}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            placeholder="Template name"
            className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1.5 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
            />
            </div>
            <textarea
            value={editing.body}
            onChange={(e) => setEditing({ ...editing, body: e.target.value })}
            spellCheck={false}
            placeholder={"## Heading\n- bullet\n- [ ] checkbox\n\nWrite the template as Markdown."}
            className="w-full h-56 bg-[#0f1315] border border-[#30363d] rounded p-2 text-xs text-gray-200 font-mono leading-relaxed outline-none focus:ring-1 focus:ring-blue-500 resize-y"
            />
            <label className="flex items-center gap-2 text-xs text-gray-200 cursor-pointer">
            <input
            type="checkbox"
            checked={!!editing.slash}
            onChange={(e) => setEditing({ ...editing, slash: e.target.checked })}
            />
            <span>Add as a / command</span>
            </label>
            {editing.slash && (
                <div className="flex items-center gap-1">
                <span className="text-xs font-mono text-gray-500">/</span>
                <input
                value={editing.slashName ?? ""}
                onChange={(e) => setEditing({ ...editing, slashName: e.target.value.toLowerCase().replace(/^\/+/, "").replace(/\s+/g, "-") })}
                placeholder={editing.name.trim().toLowerCase().replace(/\s+/g, "-") || "command"}
                aria-label="Command name"
                className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1.5 text-xs font-mono text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
                />
                </div>
            )}
            <div className="flex gap-2 justify-end">
            <button className={btn} onClick={() => setEditing(null)}>
            Cancel
            </button>
            <button className={primary} onClick={saveEditing}>
            <Check size={12} /> Save template
            </button>
            </div>
            </div>
        )}
        </div>

        {/* ── Auto-apply ── */}
        <div className="border-t border-[#2a3136] pt-5">
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2">
        Use automatically
        </div>
        {targets.length === 0 ? (
            <p className="text-xs text-gray-500 italic">No categories found.</p>
        ) : (
            <div className="space-y-1.5">
            {targets.map((t) => (
                <div key={t.key} className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                <div className="text-xs text-gray-200 truncate">{t.label}</div>
                <div className="text-[10px] text-gray-600">{t.hint}</div>
                </div>
                <div className="w-48 flex-shrink-0">
                <CustomDropdown
                value={data.templates.some((x) => x.id === data.defaults[t.key]) ? data.defaults[t.key] : ""}
                onChange={(val) => setDefault(t.key, val)}
                options={[
                    { value: "", label: "None" },
                    ...data.templates.map((x) => ({ value: x.id, label: x.name, icon: x.icon })),
                ]}
                />
                </div>
                </div>
            ))}
            </div>
        )}
        </div>

        {/* ── Presets ── */}
        <div className="border-t border-[#2a3136] pt-5">
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2">
        Presets (optional)
        </div>
        <div className="space-y-1.5">
        {TEMPLATE_PRESETS.map((p) => {
            const added = data.templates.some((t) => t.presetId === p.id);
            return (
                <div
                key={p.id}
                className="flex items-center gap-2 rounded-md border border-[#2a3136] bg-[#131819] px-3 py-2"
                >
                <span className="text-base w-6 text-center">{p.icon}</span>
                <div className="flex-1 min-w-0">
                <div className="text-xs text-gray-100 truncate">{p.name}</div>
                <div className="text-[10px] text-gray-500 truncate">{p.description}</div>
                </div>
                {added ? (
                    <span className="text-[11px] text-green-400 flex items-center gap-1">
                    <Check size={12} /> Added
                    </span>
                ) : (
                    <button className={btn} onClick={() => addPreset(p)}>
                    <Plus size={11} /> Add
                    </button>
                )}
                </div>
            );
        })}
        </div>
        <p className="text-[10px] text-gray-600 mt-2">
        Adding a preset copies it into “My templates”, where you can edit it freely.
        </p>
        </div>

        {/* ── Backup ── */}
        <div className="border-t border-[#2a3136] pt-5">
        <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2">
        Backup
        </div>
        <div className="flex gap-2">
        <button className={btn} onClick={importTemplates}>
        <ArrowDownToLine size={12} /> Import templates
        </button>
        <button
        className={btn}
        onClick={exportTemplates}
        disabled={data.templates.length === 0}
        >
        <ArrowUpFromLine size={12} /> Export templates
        </button>
        </div>
        <p className="text-[10px] text-gray-600 mt-2">
        Import merges templates from a JSON file into your library (yours are never overwritten).
        Export writes all your templates to a JSON file you can back up or share.
        </p>
        </div>
        </div>

        {iconPicker && createPortal(
            <div
            ref={iconPickerRef}
            className="fixed z-[420] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden"
            style={{ top: iconPicker.top, left: iconPicker.left }}
            >
            <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136]">
            <span className="text-xs text-gray-400">Choose icon</span>
            <button onClick={() => setIconPicker(null)}
            className="text-gray-500 hover:text-gray-300 p-0.5" title="Close">
            <X size={12} />
            </button>
            </div>
            <EmojiPicker
            theme={Theme.DARK}
            emojiStyle={EmojiStyle.NATIVE}
            lazyLoadEmojis={false}
            onEmojiClick={(d) => {
                // Use functional state update to ensure no stale closures
                setData(prev => {
                    const next = prev.templates.map(x => x.id === iconPicker.id ? { ...x, icon: d.emoji } : x);
                    const nextData = { ...prev, templates: next };
                    saveTemplateData(vaultPath, nextData).catch(console.error);
                    return nextData;
                });
                if (editing && editing.id === iconPicker.id) {
                    setEditing({ ...editing, icon: d.emoji });
                }
                setIconPicker(null);
            }}
            width={320}
            height={360}
            previewConfig={{ showPreview: false }}
            />
            <button
            onClick={() => {
                setData(prev => {
                    const next = prev.templates.map(x => x.id === iconPicker.id ? { ...x, icon: "" } : x);
                    const nextData = { ...prev, templates: next };
                    saveTemplateData(vaultPath, nextData).catch(console.error);
                    return nextData;
                });
                if (editing && editing.id === iconPicker.id) {
                    setEditing({ ...editing, icon: "" });
                }
                setIconPicker(null);
            }}
            className="w-full text-left text-xs text-gray-500 hover:text-red-400 hover:bg-[#2a3136] px-3 py-2 border-t border-[#2a3136]"
            >
            Remove icon (use default)
            </button>
            </div>,
            document.body
        )}
        </>
    );
}
