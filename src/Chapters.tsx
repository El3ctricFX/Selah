import { createPortal } from "react-dom";
import { MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Trash2, Type } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useModal } from "./Modal";

type Chapter = { id: string; title: string; blocks: string[] };
type Menu = { x: number; y: number; chapter: Chapter } | null;

const OPEN_KEY = "selah-topics-open";
const ITEM = "w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-[#2a3136] cursor-pointer";

/**
 * Every Heading 1 starts a topic. Picking one hides the other blocks with CSS
 * only, so the note itself is never changed and stays a single file.
 */
export default function Chapters({ enabled, slot, canAdd, onAdd, onRename, onRemove, children }: {
    enabled: boolean; slot: HTMLElement | null; canAdd: boolean;
    onAdd: (title: string) => string;
    onRename: (id: string, title: string) => void;
    onRemove: (id: string, withNotes: boolean) => void;
    children: ReactNode;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    const root = useRef<HTMLDivElement>(null);
    const [chapters, setChapters] = useState<Chapter[]>([]);
    const [selected, setSelected] = useState("");

    useEffect(() => {
        const el = root.current;
        if (!el || !enabled) return;
        const scan = () => {
            const next: Chapter[] = [];
            el.querySelectorAll(".bn-editor > .bn-block-group > .bn-block-outer").forEach((block) => {
                const id = block.getAttribute("data-id") ?? "";
                const content = block.querySelector(":scope > .bn-block > .bn-block-content");
                const isChapter = content?.getAttribute("data-content-type") === "heading"
                && (content.getAttribute("data-level") ?? "1") === "1";
                if (isChapter) next.push({ id, title: content?.textContent?.trim() || "Untitled", blocks: [id] });
                else next[next.length - 1]?.blocks.push(id);
            });
                setChapters((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        };
        scan();
        const observer = new MutationObserver(scan);
        observer.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
        return () => observer.disconnect();
    }, [enabled]);

    // null = no choice made yet: show the list only if the note has topics.
    const [pref, setPref] = useState<boolean | null>(() => {
        try {
            const v = localStorage.getItem(OPEN_KEY);
            return v === null ? null : v === "1";
        } catch { return null; }
    });
    const [menu, setMenu] = useState<Menu>(null);
    const [renaming, setRenaming] = useState("");
    const { modal, confirmAsync } = useModal();

    useEffect(() => {
        if (!menu) return;
        const close = () => setMenu(null);
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
        document.addEventListener("mousedown", close);
        document.addEventListener("keydown", onKey);
        window.addEventListener("resize", close);
        return () => {
            document.removeEventListener("mousedown", close);
            document.removeEventListener("keydown", onKey);
            window.removeEventListener("resize", close);
        };
    }, [menu]);

    const open = pref ?? chapters.length > 0;
    const toggle = (next: boolean) => {
        setPref(next);
        // Minimizing keeps the current topic; only an unfinished new name is dropped.
        if (!next) setDraft(null);
        try { localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch {}
    };
    const active = chapters.some((c) => c.id === selected) ? selected : "";
    const keep = chapters.find((c) => c.id === active)?.blocks;
    // T opens or minimizes the list, except while typing.
    useEffect(() => {
        if (!enabled) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key.toLowerCase() !== "t" || e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.defaultPrevented) return;
            const t = e.target as HTMLElement;
            if (t.isContentEditable || t.closest("input, textarea, select")) return;
            if (!canAdd && chapters.length === 0) return;
            e.preventDefault();
            toggle(!open);
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    });
    const create = (value: string) => {
        const title = value.trim();
        if (title) setSelected(onAdd(title));
        setDraft(null);
    };
    const rename = (chapter: Chapter, value: string) => {
        const title = value.trim();
        if (title && title !== chapter.title) onRename(chapter.id, title);
        setRenaming("");
    };
    const openMenu = (x: number, y: number, chapter: Chapter) => {
        if (!canAdd) return;
        setMenu({ x: Math.min(x, window.innerWidth - 228), y: Math.min(y, window.innerHeight - 130), chapter });
    };
    const deleteAll = async (chapter: Chapter) => {
        if (await confirmAsync(`Delete "${chapter.title}" and all the notes under it?`)) onRemove(chapter.id, true);
    };
    const finishKeys = (e: React.KeyboardEvent<HTMLInputElement>, reset: string) => {
        if (e.key === "Escape") { e.stopPropagation(); e.currentTarget.value = reset; }
        if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
    };
        const field = "w-full rounded-md bg-[#161a1d] border border-[#30363d] px-2.5 py-1.5 text-sm text-gray-100 outline-none focus:border-blue-500";

        return (
            <div ref={root}>
            {keep && (
                <style>{`.bn-editor > .bn-block-group > .bn-block-outer:not(${keep.map((id) => `[data-id="${id}"]`).join(",")}){display:none}`}</style>
            )}
            {children}
            {modal}
            {enabled && slot && (canAdd || chapters.length > 0) && createPortal(
                !open ? (
                    <div className="pl-3 pt-3">
                    <button type="button" onClick={() => toggle(true)} title={active ? `Show topics (T), viewing ${chapters.find((c) => c.id === active)?.title}` : "Show topics (T)"}
                    aria-label="Show topics"
                    className="relative p-1.5 rounded-md text-gray-500 hover:text-gray-100 hover:bg-[#1e2327] cursor-pointer">
                    <PanelLeftOpen size={16} />
                    {/* dot: only one topic of the note is showing */}
                    {active && <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-blue-400" />}
                    </button>
                    </div>
                ) : (
                    <nav aria-label="Topics" className="w-52 max-h-[70vh] flex flex-col gap-0.5 overflow-y-auto pl-3 pr-2 py-3">
                    <div className="flex items-center justify-between pl-2.5 mb-1">
                    <span className="text-xs font-medium text-gray-500">Topics</span>
                    <button type="button" onClick={() => toggle(false)} title="Minimize topics (T)" aria-label="Minimize topics"
                    className="p-1.5 rounded-md text-gray-500 hover:text-gray-100 hover:bg-[#1e2327] cursor-pointer">
                    <PanelLeftClose size={14} />
                    </button>
                    </div>
                    {chapters.length > 0 && [{ id: "", title: "Whole note", blocks: [] as string[] }, ...chapters].map((c) => {
                        const on = active === c.id;
                        if (c.id && renaming === c.id) return (
                            <input key={c.id} autoFocus defaultValue={c.title} aria-label="Topic name" className={field}
                            onFocus={(e) => e.currentTarget.select()}
                            onBlur={(e) => rename(c, e.currentTarget.value)}
                            onKeyDown={(e) => finishKeys(e, c.title)} />
                        );
                        return (
                            <div key={c.id} className={`group flex items-center rounded-md ${
                                on ? "bg-[#1e2327] text-gray-100" : "text-gray-400 hover:text-gray-200 hover:bg-[#161a1d]"}`}
                                onContextMenu={(e) => { e.preventDefault(); if (c.id) openMenu(e.clientX, e.clientY, c); }}>
                                <button type="button" onClick={() => setSelected(c.id)} title={c.title} aria-current={on}
                                onDoubleClick={() => { if (c.id && canAdd) setRenaming(c.id); }}
                                className="flex-1 min-w-0 truncate px-2.5 py-1.5 text-left text-sm cursor-pointer">
                                {c.title}
                                </button>
                                {c.id && canAdd && (
                                    <button type="button" aria-label={`Options for ${c.title}`}
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, c); }}
                                    className="mr-1 p-1 rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[#2a3136] cursor-pointer">
                                    <MoreHorizontal size={14} />
                                    </button>
                                )}
                                </div>
                        );
                    })}
                    {canAdd && (draft !== null ? (
                        <input autoFocus value={draft} placeholder="Topic name" aria-label="Topic name" className={field}
                        onChange={(e) => setDraft(e.target.value)} onBlur={(e) => create(e.currentTarget.value)}
                        onKeyDown={(e) => finishKeys(e, "")} />
                    ) : (
                        <button type="button" onClick={() => setDraft("")}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-sm text-gray-500 hover:text-gray-200 hover:bg-[#161a1d] cursor-pointer">
                        <Plus size={14} /> New topic
                        </button>
                    ))}
                    </nav>
                ), slot)}
                {menu && canAdd && createPortal(
                    <div className="fixed z-[400] w-[220px] rounded-md border border-[#2a3136] bg-[#1e2327] py-1 text-gray-200 shadow-2xl"
                    style={{ top: menu.y, left: menu.x }} onMouseDown={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.preventDefault()}>
                    <button type="button" className={ITEM}
                    onClick={() => { setRenaming(menu.chapter.id); setMenu(null); }}>
                    <Pencil size={13} /> Rename
                    </button>
                    <button type="button" className={ITEM}
                    onClick={() => { onRemove(menu.chapter.id, false); setMenu(null); }}>
                    <Type size={13} /> Remove topic, keep notes
                    </button>
                    <button type="button" className={`${ITEM} text-red-400 border-t border-[#2a3136]`}
                    onClick={() => { const c = menu.chapter; setMenu(null); void deleteAll(c); }}>
                    <Trash2 size={13} /> Delete topic and notes
                    </button>
                    </div>, document.body)}
                    </div>
        );
}
