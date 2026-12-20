// src/JournalView.tsx
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft, ChevronRight, CalendarDays, Pencil, BookOpen,
  Image as ImageIcon, Smile, X, Palette, Trash2, Type as TypeIcon,
  Sparkles, Sliders, Move, Columns2, Columns3, Columns4, Square, RectangleHorizontal,
  GripHorizontal, ArrowUp, ArrowDown, Minus, Upload, Link as LinkIcon,
  List, Code2, Copy, Plus, Check, Maximize2, Minimize2, LayoutGrid, Zap, ExternalLink,
} from "lucide-react";
import {
  exists, rename as renameFs, readDir, readTextFile,
} from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import EmojiPicker, { Theme, EmojiStyle } from "emoji-picker-react";

import NoteBody, { type NoteBodyHandle } from "./NoteBody";
import JournalTimeline from "./JournalTimeline";
import PhotoLightbox from "./PhotoLightbox";
import { Lock, Unlock } from "lucide-react";
import { useEncryptionFeature, encryptNoteFile, decryptNoteFile } from "./noteCrypto";
import PasswordModal from "./PasswordModal";
import ThumbImg from "./ThumbImg";
import { useNoteMode } from "./useNoteMode";
import { usePaneActive } from "./paneContext";
import { useModal } from "./Modal";
import { parseNoteFile, type Frontmatter } from "./noteFormat";
import { saveImageToNoteAssets, assetsDirForNote, coverValueToRelative, setProxyPref } from "./imageAssets";
import { writeFileAtomic } from "./safeWrite";
import { useProxyFeature } from "./proxyFeature";
import DateTimePickerModal from "./DateTimePickerModal";
import { moveJournalNoteToDate } from "./journalDateMove";
import { openNoteInNewWindow } from "./openNoteWindow";

interface JournalViewProps {
  vaultPath: string;
  journalDir: string;
  categoryName?: string;
  initialDate?: { year: number; month: number; day: number };
  initialMode?: "day" | "month" | "year";
  initialViewMode?: "day" | "timeline";
  focusMode?: boolean;
  onToggleFocus?: () => void;
  onOpenNoteByPath?: (path: string) => void;
}

function pad(n: number) { return n.toString().padStart(2, "0"); }

function formatDayName(year: number, month: number, day: number): string {
  const d = new Date(year, month - 1, day);
  return `${d.toLocaleString("en-US", { month: "long" })} ${day}, ${year}`;
}

function formatDate(iso?: unknown): string {
  if (typeof iso !== "string" || !iso) return "—";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString("en-US", {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit",
    });
  } catch { return iso; }
}

type Anchor = "above" | "in" | "below";

const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;

async function listNoteImages(notePath: string): Promise<{ name: string; abs: string }[]> {
  try {
    const dir = await assetsDirForNote(notePath);
    const entries = await readDir(dir);
    const names = entries
      .filter((e) => !e.isDirectory && !!e.name && IMAGE_FILE_RE.test(e.name))
      .map((e) => e.name!)
      .sort((a, b) => a.localeCompare(b));
    const out: { name: string; abs: string }[] = [];
    for (const name of names) {
      out.push({ name, abs: await join(dir, name) });
    }
    // Originals may have been trashed after optimizing; still offer their
    // WebP proxies as cover choices.
    try {
      const proxyDir = await join(dir, "proxy");
      const have = new Set(names);
      const pEntries = await readDir(proxyDir);
      for (const e of pEntries) {
        if (e.isDirectory || !e.name || !/\.webp$/i.test(e.name)) continue;
        const src = e.name.slice(0, -5);
        if (have.has(src) || !IMAGE_FILE_RE.test(src)) continue;
        out.push({ name: src, abs: await join(proxyDir, e.name) });
      }
    } catch {}
    return out;
  } catch {
    return [];
  }
}

function resolveCoverUrl(value: string, noteDir: string): string {
  if (!value) return "";
  if (/^(https?:|data:|blob:)/i.test(value)) return value;
  if (/^([a-zA-Z]:[\\/]|\/)/.test(value)) {
    try { return convertFileSrc(value); } catch { return value; }
  }
  const sep = noteDir.includes("\\") ? "\\" : "/";
  const abs = noteDir.replace(/[\\/]+$/, "") + sep + value.replace(/^[\\/]+/, "");
  try { return convertFileSrc(abs); } catch { return abs; }
}

const COVER_GRADIENTS: { id: string; label: string; value: string }[] = [
  { id: "sunset",   label: "Sunset",   value: "linear-gradient(135deg, #ff9a9e 0%, #fad0c4 100%)" },
  { id: "peach",    label: "Peach",    value: "linear-gradient(135deg, #ffecd2 0%, #fcb69f 100%)" },
  { id: "ocean",    label: "Ocean",    value: "linear-gradient(135deg, #667eea 0%, #764ba2 100%)" },
  { id: "forest",   label: "Forest",   value: "linear-gradient(135deg, #134e5e 0%, #71b280 100%)" },
  { id: "dawn",     label: "Dawn",     value: "linear-gradient(135deg, #f6d365 0%, #fda085 100%)" },
  { id: "dusk",     label: "Dusk",     value: "linear-gradient(135deg, #4e54c8 0%, #8f94fb 100%)" },
  { id: "midnight", label: "Midnight", value: "linear-gradient(135deg, #232526 0%, #414345 100%)" },
  { id: "rose",     label: "Rose",     value: "linear-gradient(135deg, #ee9ca7 0%, #ffdde1 100%)" },
  { id: "sky",      label: "Sky",      value: "linear-gradient(135deg, #56ccf2 0%, #2f80ed 100%)" },
  { id: "sand",     label: "Sand",     value: "linear-gradient(135deg, #e6dada 0%, #274046 100%)" },
];

const TITLE_FONTS: { id: string; label: string; stack: string }[] = [
  { id: "default",     label: "Default",      stack: "inherit" },
  { id: "serif",       label: "Serif",        stack: "Georgia, 'Times New Roman', 'Liberation Serif', 'DejaVu Serif', serif" },
  { id: "mono",        label: "Mono",         stack: "'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', 'DejaVu Sans Mono', monospace" },
  { id: "rounded",     label: "Rounded",      stack: "'SF Pro Rounded', 'Nunito', 'Quicksand', system-ui, sans-serif" },
  { id: "cursive",     label: "Cursive",      stack: "'Brush Script MT', 'URW Chancery L', 'Z003', 'Apple Chancery', 'Lucida Handwriting', cursive" },
  { id: "elegant",     label: "Elegant",      stack: "'URW Bookman L', 'Bookman Old Style', Georgia, 'DejaVu Serif', serif" },
  { id: "display",     label: "Display",      stack: "Impact, 'Haettenschweiler', 'Arial Narrow Bold', 'Liberation Sans Narrow', sans-serif" },
  { id: "handwritten", label: "Handwritten",  stack: "'Comic Sans MS', 'Chalkboard SE', 'Comic Neue', 'Segoe Print', cursive" },
  { id: "italic",      label: "Italic Serif", stack: "Georgia, 'Liberation Serif', serif" },
];

const DOC_WIDTHS = [
  { id: "narrow",  label: "Narrow",  icon: Square,   wrap: "max-w-xl w-full mx-auto px-10" },
  { id: "default", label: "Default", icon: Columns2, wrap: "max-w-3xl w-full mx-auto px-10" },
  { id: "wide",    label: "Wide",    icon: Columns3, wrap: "max-w-[58rem] w-full mx-auto px-10" },
  { id: "xwide",   label: "Extra wide", icon: RectangleHorizontal, wrap: "max-w-[76rem] w-full mx-auto px-8" },
  { id: "full",    label: "Full",    icon: Columns4, wrap: "w-full mx-auto px-4" },
] as const;

type DocWidthId = (typeof DOC_WIDTHS)[number]["id"];

function fmValueToString(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v)) return `[${v.join(", ")}]`;
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function stringToFmValue(s: string): unknown {
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1).split(",").map(x => x.trim()).filter(Boolean);
  }
  return s;
}

export default function JournalView({
  vaultPath,
  journalDir,
  categoryName,
  initialDate,
  initialMode,
  initialViewMode,
  focusMode = false,
  onToggleFocus,
  onOpenNoteByPath,
}: JournalViewProps) {
  const [date, setDate] = useState(() =>
    initialDate
      ? new Date(initialDate.year, initialDate.month - 1, initialDate.day)
      : new Date()
  );
  const [mode, setMode] = useState<"day" | "month" | "year">(initialMode || "day");
  const [viewMode, setViewMode] = useState<"day" | "timeline">(initialViewMode || "day");
  const [showWeekday, setShowWeekday] = useState<boolean>(() => {
    try { return localStorage.getItem("journal-show-weekday") === "true"; }
    catch { return false; }
  });
  const [dayPath, setDayPath] = useState<string | null>(null);
  const [monthPath, setMonthPath] = useState<string | null>(null);
  const [yearPath, setYearPath] = useState<string | null>(null);

  // Must be defined before the effects below reference it in their deps.
  const currentPath =
    mode === "day" ? dayPath : mode === "month" ? monthPath : yearPath;

  const { mode: rawNoteMode, toggle: toggleNoteMode } = useNoteMode();
  const [noteLocked, setNoteLocked] = useState(false);
  const noteMode = noteLocked ? ("read" as const) : rawNoteMode;
  const paneActive = usePaneActive();
  const paneActiveRef = useRef(paneActive);
  paneActiveRef.current = paneActive;
  const { modal, confirmAsync } = useModal();
  const noteBodyRef = useRef<NoteBodyHandle>(null);

  const [icon, setIcon] = useState("");
  const [showHeaderIcon, setShowHeaderIcon] = useState(true);
  const [title, setTitle] = useState("");
  const [coverType, setCoverType] = useState("");
  const [coverOverlayColor, setCoverOverlayColor] = useState("#000000");
  const [coverOverlayOpacity, setCoverOverlayOpacity] = useState(0);
  const [titleColor, setTitleColor] = useState("");
  const [pickerSize, setPickerSize] = useState<{ w: number; h: number | null }>({ w: 560, h: null });
  const [pickerResizing, setPickerResizing] = useState<
  | { startX: number; startY: number; startW: number; startH: number; edge: "right" | "bottom" | "corner" }
  | null
  >(null);
  const coverPanelRef = useRef<HTMLDivElement>(null);
  const [coverValue, setCoverValue] = useState("");
  const [coverPosX, setCoverPosX] = useState(50);
  const [coverPosY, setCoverPosY] = useState(50);
  const [coverOpacity, setCoverOpacity] = useState(100);
  const [coverBlur, setCoverBlur] = useState(0);
  const [coverRadius, setCoverRadius] = useState(0);
  const [coverFeather, setCoverFeather] = useState(0);
  const [coverTextShadow, setCoverTextShadow] = useState(true);
  const [coverReady, setCoverReady] = useState(false);
const [coverNat, setCoverNat] = useState<{ w: number; h: number } | null>(null);
const [coverHeight, setCoverHeight] = useState(224);
const [coverWidth, setCoverWidth] = useState(100);
const [coverFeatherMode, setCoverFeatherMode] = useState("all");
const coverSideInset = `${(100 - coverWidth) / 2}%`;
  const [iconAnchor, setIconAnchor] = useState<Anchor>("in");
  const [iconPreset, setIconPreset] = useState<"left" | "right" | "custom">("custom");
  const [iconX, setIconX] = useState(8);
  const [iconY, setIconY] = useState(50);
  const [titleAnchor, setTitleAnchor] = useState<Anchor>("in");
  const [titleX, setTitleX] = useState(50);
  const [titleY, setTitleY] = useState(50);
  const [titleFont, setTitleFont] = useState("default");
  const [docWidth, setDocWidth] = useState<DocWidthId>("default");
  const [proxiesOn, setProxiesOn] = useState(false);
  const encFeature = useEncryptionFeature();
  const [noteEncrypted, setNoteEncrypted] = useState(false);
  const [encModal, setEncModal] = useState<null | "encrypt" | "decrypt">(null);
  const proxyFeature = useProxyFeature();
  const [createdAt, setCreatedAt] = useState<string>("");
  const [createdPickerOpen, setCreatedPickerOpen] = useState(false);
  const [modifiedAt, setModifiedAt] = useState<string>("");
  const [wordCount, setWordCount] = useState(0);

  const [lightbox, setLightbox] = useState<
    { srcs: string[]; index: number } | null
  >(null);

  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [properties, setProperties] = useState<Record<string, unknown>>({});
  const [rawSource, setRawSource] = useState("");
  const [sourceDraft, setSourceDraft] = useState("");
  const [sourceSaving, setSourceSaving] = useState(false);
  const [sourceNonce, setSourceNonce] = useState(0);

  // Reload the editor when cleanup rewrites this note's file on disk.
  useEffect(() => {
    const norm = (p: string) => p.replace(/\\/g, "/");
    const onRewritten = (e: Event) => {
      const p = (e as CustomEvent).detail?.path as string | undefined;
      if (p && currentPath && norm(p) === norm(currentPath)) setSourceNonce((n) => n + 1);
    };
    window.addEventListener("note-rewritten", onRewritten);
    const onDeleted = (e: Event) => {
      const p = (e as CustomEvent).detail?.path as string | undefined;
      if (p && currentPath && norm(p) === norm(currentPath)) {
        setTimeout(() => setSourceNonce((n) => n + 1), 300);
      }
    };
    window.addEventListener("note-deleted", onDeleted);
    return () => {
      window.removeEventListener("note-rewritten", onRewritten);
      window.removeEventListener("note-deleted", onDeleted);
    };
  }, [currentPath]);
  const [newPropKey, setNewPropKey] = useState("");
  const [newPropValue, setNewPropValue] = useState("");
  const [copied, setCopied] = useState(false);

  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [widthMenuOpen, setWidthMenuOpen] = useState(false);
  const [coverUrlDraft, setCoverUrlDraft] = useState("");
  const [iconMenu, setIconMenu] = useState<{ x: number; y: number } | null>(null);
  const [titleMenu, setTitleMenu] = useState<{ x: number; y: number } | null>(null);

  const [pickerPos, setPickerPos] = useState({ x: 0, y: 0 });
  const [dragStart, setDragStart] = useState<
    { mx: number; my: number; px: number; py: number } | null
  >(null);

  const [noteImages, setNoteImages] = useState<{ name: string; abs: string }[]>([]);
  const [noteImagesLoading, setNoteImagesLoading] = useState(false);

  const iconMenuRef = useRef<HTMLDivElement>(null);
  const titleMenuRef = useRef<HTMLDivElement>(null);
  const widthMenuRef = useRef<HTMLButtonElement>(null);
  const iconAnchorRef = useRef<HTMLButtonElement | null>(null);
  const iconPickerRef = useRef<HTMLDivElement | null>(null);

  const [titleTextWidth, setTitleTextWidth] = useState(0);

  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const monthName = date.toLocaleString("en-US", { month: "long" });
  const dayName = formatDayName(year, month + 1, day);

  const hasCover = coverType === "color" || coverType === "image";
  const fontStack = TITLE_FONTS.find((f) => f.id === titleFont)?.stack || "inherit";
  const widthOption = DOC_WIDTHS.find((w) => w.id === docWidth) || DOC_WIDTHS[1];
  const contentWrap = widthOption.wrap;
  const WidthIcon = widthOption.icon;

  // Resolving the URL runs `convertFileSrc`, which does string work on
  // every call and produces a fresh string each time. Memoizing it means
  // the browser sees the same `background-image` value across every
  // render — so typing, hovering, or toggling mode can never accidentally
  // invalidate the cover and force a refetch/redecode.
  const noteDir = useMemo(() => {
    if (!currentPath) return "";
    const i = Math.max(currentPath.lastIndexOf("/"), currentPath.lastIndexOf("\\"));
    return i === -1 ? "" : currentPath.substring(0, i);
  }, [currentPath]);

  const resolvedCoverUrl = useMemo(
    () => (coverType === "image" ? resolveCoverUrl(coverValue, noteDir) : ""),
    [coverType, coverValue, noteDir]
  );

  // Preload and decode the cover image before we paint it. Without this,
  // the browser fetches the asset:// URL and decodes the bitmap on the
  // very first render after the cover is applied — which is exactly the
  // frame that jitters. `img.decode()` lets the browser do that work off
  // the paint path, so the cover arrives fully prepared instead of
  // popping in half-decoded.
  useEffect(() => {
    if (coverType !== "image" || !resolvedCoverUrl) {
      setCoverReady(false);
      return;
    }
    let cancelled = false;
    setCoverReady(false);
    const img = new Image();
    img.src = resolvedCoverUrl;
    const done = () => {
  if (cancelled) return;
  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
    setCoverNat({ w: img.naturalWidth, h: img.naturalHeight });
  }
  setCoverReady(true);
};
    if (typeof img.decode === "function") {
      img.decode().then(done).catch(done);
    } else if (img.complete) {
      done();
    } else {
      img.onload = done;
      img.onerror = done;
    }
    return () => { cancelled = true; };
  }, [coverType, resolvedCoverUrl]);

  const hasAboveContent =
    (iconAnchor === "above" && showHeaderIcon && (icon || noteMode === "edit")) ||
    (titleAnchor === "above" && (title || noteMode === "edit"));
  const hasBelowContent =
    (iconAnchor === "below" && showHeaderIcon && (icon || noteMode === "edit")) ||
    (titleAnchor === "below" && (title || noteMode === "edit"));
  const hasInZoneContent =
    (iconAnchor === "in" && showHeaderIcon && (icon || noteMode === "edit")) ||
    (titleAnchor === "in" && (title || noteMode === "edit"));

  const showCoverStrip =
    hasCover || hasInZoneContent || noteMode === "edit";

  const coverStripHeight = hasCover ? "h-56" : hasInZoneContent ? "h-32" : "h-10";

// Close edit-only popovers when switching to read mode.
useEffect(() => {
  if (noteMode !== "edit") {
    setWidthMenuOpen(false);
    setCoverPickerOpen(false);
  }
}, [noteMode]);

  useEffect(() => {
    setIcon(""); setShowHeaderIcon(true); setTitle("");
    setCoverType(""); setCoverValue("");
    setCoverPosX(50); setCoverPosY(50);
    setCoverOpacity(100); setCoverBlur(0);
    setCoverRadius(0); setCoverFeather(0);
    setCoverTextShadow(true);
    setCoverOverlayColor("#000000");
    setCoverOverlayOpacity(0);
    setTitleColor("");
    setPickerSize({ w: 560, h: null });
    setIconAnchor("in"); setIconX(8); setIconY(50);
    setTitleAnchor("in"); setTitleX(50); setTitleY(50);
    setTitleFont("default"); setDocWidth("default");
    setCreatedAt(""); setModifiedAt(""); setWordCount(0);
    setIconPickerOpen(false); setCoverPickerOpen(false);
    setWidthMenuOpen(false); setCoverUrlDraft("");
    setIconMenu(null); setTitleMenu(null); setDragStart(null);
    setPropertiesOpen(false); setSourceOpen(false); setSourceDraft("");
    setNoteImages([]); setNoteImagesLoading(false);
    setNoteLocked(false);
  }, [currentPath]);

  useEffect(() => {
    if (!coverPickerOpen || !currentPath) return;
    let cancelled = false;
    setNoteImagesLoading(true);
    (async () => {
      const imgs = await listNoteImages(currentPath);
      if (cancelled) return;
      setNoteImages(imgs);
      setNoteImagesLoading(false);
    })();
    return () => { cancelled = true; };
  }, [coverPickerOpen, currentPath]);

  useEffect(() => {
    if (!currentPath) return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.path !== currentPath) return;
      (async () => {
        try {
          const raw = await readTextFile(currentPath);
          const { frontmatter } = parseNoteFile(raw);
          setIcon((frontmatter.icon as string) || "");
          setShowHeaderIcon(frontmatter.showHeaderIcon !== false);
          setCreatedAt((frontmatter.created as string) || "");
          setModifiedAt((frontmatter.modified as string) || "");
          setNoteEncrypted(frontmatter.encrypted === true);
          setNoteLocked(frontmatter.locked === true);
        } catch (err) { console.error("[journal] sync failed:", err); }
      })();
    };
    window.addEventListener("note-frontmatter-changed", handler);
    return () => window.removeEventListener("note-frontmatter-changed", handler);
  }, [currentPath]);

  useEffect(() => {
    if (!currentPath) return;
    const onFocus = async () => {
      try {
        const raw = await readTextFile(currentPath);
        const { frontmatter } = parseNoteFile(raw);
        setIcon((frontmatter.icon as string) || "");
        setShowHeaderIcon(frontmatter.showHeaderIcon !== false);
        setCreatedAt((frontmatter.created as string) || "");
        setModifiedAt((frontmatter.modified as string) || "");
        setNoteEncrypted(frontmatter.encrypted === true);
        setNoteLocked(frontmatter.locked === true);
      } catch {}
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [currentPath]);

  useEffect(() => {
    if (!dragStart) return;

    // Prevent text selection while dragging
    document.body.style.userSelect = "none";
    document.body.style.cursor = "move";

    const onMove = (e: MouseEvent) => {
      setPickerPos({
        x: dragStart.px + (e.clientX - dragStart.mx),
        y: dragStart.py + (e.clientY - dragStart.my),
      });
    };
    const onUp = () => setDragStart(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [dragStart]);

  useEffect(() => {
    if (!pickerResizing) return;

    // Prevent text selection while resizing
    document.body.style.userSelect = "none";

    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - pickerResizing.startX;
      const dy = e.clientY - pickerResizing.startY;
      const nextW = pickerResizing.edge === "bottom"
      ? pickerResizing.startW
      : Math.max(380, pickerResizing.startW + dx);
      const nextH = pickerResizing.edge === "right"
      ? pickerResizing.startH
      : Math.max(280, pickerResizing.startH + dy);
      setPickerSize({ w: nextW, h: nextH });
    };
    const onUp = () => setPickerResizing(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
    };
  }, [pickerResizing]);

  useLayoutEffect(() => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context) {
      // text-4xl is 36px, font-bold is 700 weight
      const weight = "700";
      const size = "36px";
      // Canvas doesn't understand "inherit", so we give it a real fallback
      const actualFont = fontStack === "inherit" ? "ui-sans-serif, system-ui, sans-serif" : fontStack;
      const font = `${titleFont === "italic" ? "italic " : ""}${weight} ${size} ${actualFont}`;
      context.font = font;
      const text = title || "Untitled Note";
      const metrics = context.measureText(text);

      // Subtract for tracking-tight (-0.025em) and add for px-2 padding
      const trackingOffset = text.length * (36 * 0.025);
      setTitleTextWidth(metrics.width - trackingOffset + 16);
    }
  }, [title, fontStack, titleFont]);

  useEffect(() => {
    if (!coverPickerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setCoverPickerOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [coverPickerOpen]);

  useEffect(() => {
    if (!iconPickerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setIconPickerOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [iconPickerOpen]);

  useEffect(() => {
    if (!iconPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (iconPickerRef.current?.contains(t)) return;
      if (iconAnchorRef.current?.contains(t)) return;
      setIconPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [iconPickerOpen]);

  useEffect(() => {
    if (!propertiesOpen && !sourceOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (propertiesOpen) setPropertiesOpen(false);
      if (sourceOpen) setSourceOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [propertiesOpen, sourceOpen]);

  useEffect(() => {
    if (!iconMenu) return;
    const onDown = (e: MouseEvent) => {
      if (iconMenuRef.current?.contains(e.target as Node)) return;
      setIconMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setIconMenu(null); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [iconMenu]);

  useEffect(() => {
    if (!titleMenu) return;
    const onDown = (e: MouseEvent) => {
      if (titleMenuRef.current?.contains(e.target as Node)) return;
      setTitleMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setTitleMenu(null); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [titleMenu]);

  useEffect(() => {
    if (!widthMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (widthMenuRef.current?.contains(t)) return;
      const menu = document.getElementById("journal-width-menu");
      if (menu?.contains(t)) return;
      setWidthMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [widthMenuOpen]);

  useEffect(() => {
    const handler = () => {
      try { setShowWeekday(localStorage.getItem("journal-show-weekday") === "true"); } catch {}
    };
    window.addEventListener("journal-show-weekday-changed", handler);
    return () => window.removeEventListener("journal-show-weekday-changed", handler);
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      const monthDir = await join(journalDir, String(year), pad(month + 1));
      const dPath = await join(monthDir, `${dayName}.selah`);
      const mPath = await join(monthDir, `_${year}-${pad(month + 1)}-Month.selah`);
      const yPath = await join(journalDir, String(year), `_${year}-Year.selah`);

      try { /* month folder is created only when a note is actually saved */ } catch (e) {
        console.error("[journal] could not create month dir:", monthDir, e);
      }
      try {
        if (await exists(monthDir)) {
          const entries = await readDir(monthDir);
          for (const entry of entries) {
            const n = entry.name;
            if (!n || !/\.md$/.test(n) || !/^_.+-Month\.md$/.test(n)) continue;
            const np = await join(monthDir, n.replace(/\.md$/, ".selah"));
            try {
              if (!(await exists(np))) await renameFs(await join(monthDir, n), np);
            } catch {}
          }
        }
      } catch {}
      if (mounted) {
        setDayPath(dPath); setMonthPath(mPath); setYearPath(yPath);
        window.dispatchEvent(new CustomEvent("folder-changed", { detail: { path: monthDir } }));
        window.dispatchEvent(new CustomEvent("journal-date-changed", {
          detail: { year, month: month + 1, day, dir: journalDir, mode },
        }));
      }
    })();
    return () => { mounted = false; };
  }, [journalDir, year, month, day, dayName, mode]);

  const shiftDay = (delta: number) => {
    const d = new Date(date); d.setDate(d.getDate() + delta);
    setDate(d); setMode("day");
  };
  const shiftMonth = (delta: number) => {
    const d = new Date(date);
    const keepDay = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + delta);
    const maxDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(keepDay, maxDay));
    setDate(d);
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (viewMode !== "day") return;
      if (lightbox) return;
      if (!paneActiveRef.current) return;
      const active = document.activeElement as HTMLElement | null;
      if (
        active?.closest(".ProseMirror") ||
        active?.tagName === "INPUT" || active?.tagName === "TEXTAREA"
      ) return;
      if (propertiesOpen || sourceOpen || coverPickerOpen) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); shiftDay(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); shiftDay(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); shiftMonth(-1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); shiftMonth(1); }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, viewMode, propertiesOpen, sourceOpen, coverPickerOpen, lightbox]);

  const openProperties = async () => {
    if (!currentPath) return;
    try {
      const raw = await readTextFile(currentPath);
      const { frontmatter } = parseNoteFile(raw);
      setProperties(frontmatter as Record<string, unknown>);
      setNewPropKey(""); setNewPropValue("");
      setPropertiesOpen(true);
    } catch (e) { console.error("[journal] read properties failed:", e); }
  };

  const openSource = async () => {
    if (!currentPath) return;
    try {
      const raw = await readTextFile(currentPath);
      setRawSource(raw); setSourceDraft(raw); setCopied(false);
      setSourceOpen(true);
    } catch (e) { console.error("[journal] read source failed:", e); }
  };

  const refreshFrontmatterFromDisk = async () => {
    if (!currentPath) return;
    try {
      const raw = await readTextFile(currentPath);
      const { frontmatter } = parseNoteFile(raw);
      setProperties(frontmatter as Record<string, unknown>);
      setIcon((frontmatter.icon as string) || "");
      setShowHeaderIcon(frontmatter.showHeaderIcon !== false);
      setTitle((frontmatter.title as string) || "");
      setCoverType((frontmatter.coverType as string) || "");
      setCoverValue((frontmatter.coverValue as string) || "");
      setCreatedAt((frontmatter.created as string) || "");
      setModifiedAt((frontmatter.modified as string) || "");
      setNoteEncrypted(frontmatter.encrypted === true);
    } catch (e) { console.error("[journal] refresh failed:", e); }
  };

  const updateProperty = async (key: string, value: string) => {
    const parsed = stringToFmValue(value);
    setProperties((prev) => ({ ...prev, [key]: parsed }));
    await noteBodyRef.current?.updateFrontmatter({ [key]: parsed });
    await refreshFrontmatterFromDisk();
  };

  const deleteProperty = async (key: string) => {
    const ok = await confirmAsync(`Remove property "${key}"?`);
    if (!ok) return;
    setProperties((prev) => { const n = { ...prev }; delete n[key]; return n; });
    await noteBodyRef.current?.updateFrontmatter({ [key]: "" });
    await refreshFrontmatterFromDisk();
  };

  const addProperty = async () => {
    const key = newPropKey.trim(); if (!key) return;
    const parsed = stringToFmValue(newPropValue);
    setProperties((prev) => ({ ...prev, [key]: parsed }));
    setNewPropKey(""); setNewPropValue("");
    await noteBodyRef.current?.updateFrontmatter({ [key]: parsed });
    await refreshFrontmatterFromDisk();
  };

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(sourceDraft);
      setCopied(true); setTimeout(() => setCopied(false), 1500);
    } catch (e) { console.error("[journal] copy failed:", e); }
  };

  const saveSource = async () => {
    if (!currentPath) return;
    setSourceSaving(true);
    try {
      try { await noteBodyRef.current?.flush(); } catch (e) {
        console.warn("[journal] flush before save failed:", e);
      }
      await writeFileAtomic(currentPath, new TextEncoder().encode(sourceDraft));
      setRawSource(sourceDraft); setSourceNonce((n) => n + 1);
      await refreshFrontmatterFromDisk();
      window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: currentPath } }));
      window.dispatchEvent(new CustomEvent("note-frontmatter-changed", { detail: { path: currentPath } }));
    } catch (e) { console.error("[journal] save source failed:", e); }
    setSourceSaving(false);
  };

  const revertSource = () => setSourceDraft(rawSource);

  const applyIcon = async (newIcon: string) => {
    setIcon(newIcon); setIconPickerOpen(false); setIconMenu(null);
    await noteBodyRef.current?.updateFrontmatter({ icon: newIcon });
  };

  const toggleLock = async () => {
    const next = !noteLocked;
    setNoteLocked(next);
    await noteBodyRef.current?.updateFrontmatter({ locked: next ? true : undefined });
  };

  const toggleShowHeaderIcon = () => {
    const next = !showHeaderIcon;
    setShowHeaderIcon(next);
    noteBodyRef.current?.updateFrontmatter({ showHeaderIcon: next });
  };

  const openIconPicker = () => {
    if (noteMode !== "edit") return;
    setIconPickerOpen(true); setIconMenu(null);
  };

  const handleIconContextMenu = (e: React.MouseEvent) => {
    if (noteMode !== "edit") return;
    e.preventDefault(); e.stopPropagation();
    setIconMenu({ x: e.clientX, y: e.clientY });
    setIconPickerOpen(false);
  };

  const confirmRemoveIcon = async () => {
    setIconMenu(null);
    const ok = await confirmAsync("Remove this icon? This will also remove it from the sidebar.");
    if (ok) await applyIcon("");
  };

  const resetIconPosition = async () => {
    setIconX(8); setIconY(50); setIconAnchor("in"); setIconMenu(null);
    await noteBodyRef.current?.updateFrontmatter({ iconX: 8, iconY: 50, iconAnchor: "in" });
  };

  const saveTitle = async () => {
    const trimmed = title.trim();
    await noteBodyRef.current?.updateFrontmatter({ title: trimmed });
  };

  const handleTitleContextMenu = (e: React.MouseEvent) => {
    if (noteMode !== "edit") return;
    e.preventDefault(); e.stopPropagation();
    setTitleMenu({ x: e.clientX, y: e.clientY });
  };

  const applyCover = async (type: string, value: string) => {
    setCoverType(type); setCoverValue(value); setCoverUrlDraft("");
    setCoverPosX(50); setCoverPosY(50);
    await noteBodyRef.current?.updateFrontmatter({
      coverType: type, coverValue: value, coverPosX: 50, coverPosY: 50,
    });
  };

  const uploadCover = async () => {
    if (!currentPath) return;
    try {
      const picked = await open({
        multiple: false,
        filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg"] }],
      });
      if (!picked || typeof picked !== "string") return;
      const ext = (picked.split(".").pop() || "png").toLowerCase();
      const destPath = await saveImageToNoteAssets(
        currentPath, picked, `cover-${Date.now()}.${ext}`
      );
      await applyCover("image", coverValueToRelative(destPath, noteDir));
      const imgs = await listNoteImages(currentPath);
      setNoteImages(imgs);
    } catch (e) { console.error("[journal] upload cover failed:", e); }
  };

  const updateCoverStyle = (patch: {
    opacity?: number; blur?: number; radius?: number; feather?: number;
    posX?: number; posY?: number; height?: number; width?: number; featherMode?: string;
  }) => {
    if (patch.opacity !== undefined) setCoverOpacity(patch.opacity);
    if (patch.blur !== undefined) setCoverBlur(patch.blur);
    if (patch.radius !== undefined) setCoverRadius(patch.radius);
    if (patch.feather !== undefined) setCoverFeather(patch.feather);
    if (patch.posX !== undefined) setCoverPosX(patch.posX);
    if (patch.posY !== undefined) setCoverPosY(patch.posY);
if (patch.height !== undefined) setCoverHeight(patch.height);
if (patch.width !== undefined) setCoverWidth(patch.width);
if (patch.featherMode !== undefined) setCoverFeatherMode(patch.featherMode);

    const fm: Record<string, any> = {};
    if (patch.opacity !== undefined) fm.coverOpacity = patch.opacity;
    if (patch.blur !== undefined) fm.coverBlur = patch.blur;
    if (patch.radius !== undefined) fm.coverRadius = patch.radius;
    if (patch.feather !== undefined) fm.coverFeather = patch.feather;
    if (patch.posX !== undefined) fm.coverPosX = patch.posX;
    if (patch.posY !== undefined) fm.coverPosY = patch.posY;
if (patch.height !== undefined) fm.coverHeight = patch.height;
if (patch.width !== undefined) fm.coverWidth = patch.width;
if (patch.featherMode !== undefined) fm.coverFeatherMode = patch.featherMode;
    noteBodyRef.current?.updateFrontmatter(fm);
  };
  const updateCoverOverlay = (patch: { color?: string; opacity?: number }) => {
    if (patch.color !== undefined) setCoverOverlayColor(patch.color);
    if (patch.opacity !== undefined) setCoverOverlayOpacity(patch.opacity);
    const fm: Record<string, any> = {};
    if (patch.color !== undefined) fm.coverOverlayColor = patch.color;
    if (patch.opacity !== undefined) fm.coverOverlayOpacity = patch.opacity;
    noteBodyRef.current?.updateFrontmatter(fm);
  };

  const applyTitleColor = async (color: string) => {
    setTitleColor(color);
    await noteBodyRef.current?.updateFrontmatter({ titleColor: color });
  };

  const startPanelResize =
  (edge: "right" | "bottom" | "corner") => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = coverPanelRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPickerResizing({
      startX: e.clientX,
      startY: e.clientY,
      startW: rect.width,
      startH: rect.height,
      edge,
    });
  };

  const removeCover = async () => {
    setCoverType(""); setCoverValue("");
    setCoverPosX(50); setCoverPosY(50);
    setCoverOpacity(100); setCoverBlur(0);
    setCoverRadius(0); setCoverFeather(0);
    setCoverPickerOpen(false);
    await noteBodyRef.current?.updateFrontmatter({
      coverType: "", coverValue: "", coverPosX: 50, coverPosY: 50,
      coverOpacity: 100, coverBlur: 0, coverRadius: 0, coverFeather: 0,
    });
  };

  const applyTitleFont = async (font: string) => {
    setTitleFont(font); setTitleMenu(null);
    await noteBodyRef.current?.updateFrontmatter({ titleFont: font });
  };

  const toggleTextShadow = async () => {
    const next = !coverTextShadow;
    setCoverTextShadow(next);
    await noteBodyRef.current?.updateFrontmatter({ coverTextShadow: next });
  };

  const toggleProxies = async () => {
    const next = !proxiesOn;
    setProxiesOn(next);
    if (currentPath) setProxyPref(currentPath, next);
    try { window.dispatchEvent(new CustomEvent("proxy-toggle-request", { detail: { path: currentPath, next, writeFlag: () => noteBodyRef.current?.updateFrontmatter({ proxies: next ? true : undefined }) } })); }
    catch (e) { console.error("[journal] toggleProxies failed:", e); }
  };

  const applyDocWidth = async (w: DocWidthId) => {
    setDocWidth(w); setWidthMenuOpen(false);
    try { await noteBodyRef.current?.updateFrontmatter({ docWidth: w }); }
    catch (e) { console.error("[journal] applyDocWidth failed:", e); }
  };

  const updateIconPos = (patch: {
    iconX?: number; iconY?: number; iconAnchor?: Anchor; iconPreset?: "left" | "right" | "custom";
  }) => {
    if (patch.iconX !== undefined) setIconX(patch.iconX);
    if (patch.iconY !== undefined) setIconY(patch.iconY);
    if (patch.iconAnchor !== undefined) setIconAnchor(patch.iconAnchor);
    if (patch.iconPreset !== undefined) setIconPreset(patch.iconPreset);
    noteBodyRef.current?.updateFrontmatter(patch);
  };

  const updateTitlePos = (patch: {
    titleX?: number; titleY?: number; titleAnchor?: Anchor;
  }) => {
    if (patch.titleX !== undefined) setTitleX(patch.titleX);
    if (patch.titleY !== undefined) setTitleY(patch.titleY);
    if (patch.titleAnchor !== undefined) setTitleAnchor(patch.titleAnchor);
    noteBodyRef.current?.updateFrontmatter(patch);
  };

  const openCoverPanel = () => {
    if (coverPickerOpen) {
      setCoverPickerOpen(false);
      return;
    }
    const W = 560;
    setPickerPos({
      x: Math.max(20, Math.floor(window.innerWidth / 2 - W / 2)),
      y: 90,
    });
    setCoverPickerOpen(true);
  };



  const coverBackground: React.CSSProperties = useMemo(() => {
    if (coverType === "color") {
      const preset = COVER_GRADIENTS.find((g) => g.id === coverValue);
      return { backgroundImage: preset?.value || COVER_GRADIENTS[0].value };
    }
    if (coverType === "image" && resolvedCoverUrl) {
      return {
        backgroundImage: `url("${resolvedCoverUrl}")`,
        backgroundSize: "cover",
        backgroundPosition: `${coverPosX}% ${coverPosY}%`,
        backgroundRepeat: "no-repeat",
      };
    }
    return {};
  }, [coverType, coverValue, resolvedCoverUrl, coverPosX, coverPosY]);

  const featherMask =
    coverFeather > 0 && coverFeatherMode === "all"
      ? {
          WebkitMaskImage: `linear-gradient(to right, transparent 0%, black ${coverFeather}%, black ${100 - coverFeather}%, transparent 100%), linear-gradient(to bottom, transparent 0%, black ${coverFeather}%, black ${100 - coverFeather}%, transparent 100%)`,
          maskImage: `linear-gradient(to right, transparent 0%, black ${coverFeather}%, black ${100 - coverFeather}%, transparent 100%), linear-gradient(to bottom, transparent 0%, black ${coverFeather}%, black ${100 - coverFeather}%, transparent 100%)`,
          WebkitMaskComposite: "source-in",
          maskComposite: "intersect",
        }
      : {};

  const modeMask: React.CSSProperties = (() => {
  if (coverFeather <= 0 || coverFeatherMode === "all") return {};
  const f = coverFeather;
  const grad =
    coverFeatherMode === "sides"
      ? `linear-gradient(to right, transparent 0%, black ${f}%, black ${100 - f}%, transparent 100%)`
      : coverFeatherMode === "top"
      ? `linear-gradient(to bottom, transparent 0%, black ${f}%, black 100%)`
      : coverFeatherMode === "bottom"
      ? `linear-gradient(to bottom, black 0%, black ${100 - f}%, transparent 100%)`
      : `linear-gradient(to bottom, transparent 0%, black ${f}%, black ${100 - f}%, transparent 100%)`;
  return { WebkitMaskImage: grad, maskImage: grad };
})();

const blurOver = coverBlur > 0 ? Math.max(16, coverBlur * 2) : 0;
const exactCoverStyle: React.CSSProperties =
  coverType === "image" && blurOver > 0 && coverNat
    ? (() => {
        const r = coverNat.w / coverNat.h;
        return {
          backgroundSize: `max(100cqw, 100cqh * ${r}) auto`,
          backgroundPosition: `calc((100cqw - max(100cqw, 100cqh * ${r})) * ${coverPosX / 100} + ${blurOver}px) calc((100cqh - max(100cqw / ${r}, 100cqh)) * ${coverPosY / 100} + ${blurOver}px)`,
        };
      })()
    : {};

const iconPickerPopup = iconPickerOpen ? (() => {
    const W = 320;
    const H = 420;
    let top = 100;
    let left = 100;
    const btn = iconAnchorRef.current;
    if (btn) {
      const rect = btn.getBoundingClientRect();
      top = rect.bottom + 8;
      left = rect.left + rect.width / 2 - W / 2;
      if (top + H > window.innerHeight - 12) {
        top = Math.max(12, window.innerHeight - H - 12);
      }
      if (left + W > window.innerWidth - 12) {
        left = window.innerWidth - W - 12;
      }
      if (left < 12) left = 12;
    }
    return createPortal(
      <div
        ref={iconPickerRef}
        className="fixed z-[500] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-2xl overflow-hidden"
        style={{ top, left, width: W }}
        onKeyDownCapture={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setIconPickerOpen(false);
          }
        }}
      >
        <EmojiPicker
          theme={Theme.DARK} emojiStyle={EmojiStyle.NATIVE}
          onEmojiClick={(d) => applyIcon(d.emoji)}
          width={W} height={400}
          previewConfig={{ showPreview: false }}
        />
      </div>,
      document.body
    );
  })() : null;

  const iconEl = icon ? (
    <div className="relative">
      <button
        ref={iconAnchorRef}
        onContextMenu={handleIconContextMenu}
        className={`text-5xl leading-none p-1 rounded transition-colors flex-shrink-0 ${
          noteMode === "edit"
            ? hasCover ? "hover:bg-white/10 cursor-pointer" : "hover:bg-[#1e2327] cursor-pointer"
            : "cursor-default"
        }`}
        style={
          hasCover && coverTextShadow && titleAnchor === "in"
            ? { filter: "drop-shadow(0 2px 6px rgba(0,0,0,0.5))" }
            : undefined
        }
        title={noteMode === "edit" ? "Right-click for options" : undefined}
      >
        {icon}
      </button>
      {iconPickerPopup}
    </div>
  ) : null;

  const addIconEl = noteMode === "edit" && !icon ? (
    <div className="relative flex-shrink-0">
      <button
        ref={iconAnchorRef}
        onClick={() => setIconPickerOpen((o) => !o)}
        className={`text-xs flex items-center gap-1.5 px-2 py-1 rounded transition-colors whitespace-nowrap ${
          hasCover
            ? "text-white/90 hover:text-white hover:bg-white/10 bg-black/30 backdrop-blur-sm"
            : "text-gray-500 hover:text-gray-300 hover:bg-[#1e2327]"
        }`}
      >
        <Smile size={12} /> Add icon
      </button>
      {iconPickerPopup}
    </div>
  ) : null;

  const titleInputEl = (title || noteMode === "edit") ? (
    <input
      type="text"
      value={title}
      onChange={(e) => setTitle(e.target.value)}
      onBlur={saveTitle}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      onContextMenu={handleTitleContextMenu}
      readOnly={noteMode !== "edit"}
      placeholder="Add a title…"
      className={`w-full bg-transparent border-none outline-none text-4xl font-bold tracking-tight px-2 py-1 rounded text-center ${
        hasCover && titleAnchor === "in"
          ? "text-white placeholder-white/60"
          : "text-gray-100 placeholder-gray-600"
      } ${noteMode === "edit" ? "focus:bg-white/5" : "cursor-default"}`}
      style={{
        fontFamily: fontStack,
                color: titleColor || undefined,
        fontStyle: titleFont === "italic" ? "italic" : undefined,
        textShadow: hasCover && coverTextShadow && titleAnchor === "in"
          ? "0 2px 10px rgba(0,0,0,0.6)" : undefined,
      }}
      title={noteMode === "edit" ? "Right-click for font options" : undefined}
    />
  ) : null;

  const renderGroupedHeader = (_zone: Anchor) => null;

  const renderIconInZone = (zone: Anchor) => {
    if (!showHeaderIcon) return null;
    if (iconAnchor !== zone) return null;
    if (!icon && noteMode !== "edit") return null;

    const useSidePreset =
    iconAnchor === "in" &&
    iconAnchor === titleAnchor &&
    iconPreset !== "custom";

    if (useSidePreset) {
      const isLeft = iconPreset === "left";
      const gap = 10; // Snug, but still room to breathe
      // Clamp exactly to the inner edge of the input's px-2 padding
      const maxHalfWidth = "calc(min(40%, 24rem) - 8px)";
      const dist = `min(${titleTextWidth / 2}px, ${maxHalfWidth})`;
      return (
        <div
        className="absolute z-10"
        style={{
          left: isLeft
          ? `calc(${titleX}% - ${dist} - ${gap}px)`
          : `calc(${titleX}% + ${dist} + ${gap}px)`,
              top: `${titleY}%`,
              transform: isLeft ? "translate(-100%, -50%)" : "translate(0, -50%)",
        }}
        >
        {icon ? iconEl : addIconEl}
        </div>
      );
    }

    return (
      <div className="absolute z-10" style={{
        left: `${iconX}%`, top: `${iconY}%`,
        transform: "translate(-50%, -50%)",
      }}>
      {icon ? iconEl : addIconEl}
      </div>
    );
  };

  const renderTitleInZone = (zone: Anchor) => {
    if (titleAnchor !== zone) return null;

    return (
      <div className="absolute z-[5]" style={{
        left: `${titleX}%`, top: `${titleY}%`,
        transform: `translate(${titleX < 15 ? "0" : titleX > 85 ? "-100" : "-50"}%, ${titleY < 20 ? "0" : titleY > 80 ? "-100" : "-50"}%)`,
        width: "80%", maxWidth: "48rem",
      }}>
        {titleInputEl}
      </div>
    );
  };

  const openInNewWindow = async () => {
    if (!currentPath) return;
    try { await noteBodyRef.current?.flush(); } catch {}
    await openNoteInNewWindow(currentPath, vaultPath, title || dayName);
  };

  const openFromTimeline = (y: number, m: number, d: number) => {
    setDate(new Date(y, m - 1, d));
    setMode("day"); setViewMode("day");
  };

  const applyEncrypt = async (password: string): Promise<string | void> => {
    if (!currentPath) return "No note is open.";
    try {
      try { await noteBodyRef.current?.flush(); } catch {}
      noteBodyRef.current?.dispose();
      await encryptNoteFile(currentPath, password);
      setNoteEncrypted(true);
      setEncModal(null);
      setSourceNonce((n) => n + 1);
      window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: currentPath } }));
    } catch (e: any) {
      noteBodyRef.current?.rearm();
      return e?.message ?? String(e);
    }
  };

  const applyDecrypt = async (password: string): Promise<string | void> => {
    if (!currentPath) return "No note is open.";
    try {
      try { await noteBodyRef.current?.flush(); } catch {}
      noteBodyRef.current?.dispose();
      await decryptNoteFile(currentPath, password);
      setNoteEncrypted(false);
      setEncModal(null);
      setSourceNonce((n) => n + 1);
      window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: currentPath } }));
    } catch (e: any) {
      noteBodyRef.current?.rearm();
      return e?.message ?? String(e);
    }
  };

  const sourceDirty = sourceDraft !== rawSource;

  return (
    <div className="w-full h-full flex flex-col overflow-hidden bg-[#0f1315]">
      {modal}
      {encModal && (
        <PasswordModal
          title={encModal === "encrypt" ? "Encrypt this note" : "Remove encryption"}
          description={
            encModal === "encrypt"
              ? "Choose a password. You'll need it every time you open this note."
              : "Enter the password. The note will be saved back as a normal, readable .selah file."
          }
          requireConfirm={encModal === "encrypt"}
          submitLabel={encModal === "encrypt" ? "Encrypt" : "Decrypt"}
          onSubmit={encModal === "encrypt" ? applyEncrypt : applyDecrypt}
          onClose={() => setEncModal(null)}
        />
      )}

      {createdPickerOpen && (
        <DateTimePickerModal
          initialIso={createdAt || new Date().toISOString()}
          title={title || dayName}
          onClose={() => setCreatedPickerOpen(false)}
          onSave={async (iso) => {
            const picked = new Date(iso);
            const ny = picked.getFullYear();
            const nm = picked.getMonth() + 1;
            const nd = picked.getDate();
            const sameDay =
              mode !== "day" ||
              (ny === year && nm === month + 1 && nd === day);

            // Same day (or a month note): only the timestamp changes.
            if (sameDay || !currentPath) {
              setCreatedAt(iso);
              await noteBodyRef.current?.updateFrontmatter({ created: iso });
              return;
            }

            // Different day: the entry has to move to that date's file.
            const newLabel = formatDayName(ny, nm, nd);
            const destPath = await join(
              journalDir, String(ny), pad(nm), `${newLabel}.selah`
            );
            try {
              if (await exists(destPath)) {
                const ok = await confirmAsync(
                  `An entry already exists for "${newLabel}". It will be moved to the trash and replaced.\n\nContinue?`
                );
                if (!ok) return;
              }
            } catch {}

            const oldMonthDir = noteDir;
            try {
              // Write the new created time, save any pending edits, then
              // stop this editor from writing to the old file again.
              await noteBodyRef.current?.updateFrontmatter({ created: iso });
              try { await noteBodyRef.current?.flush(); } catch {}
              noteBodyRef.current?.dispose();

              await moveJournalNoteToDate(journalDir, currentPath, ny, nm, nd);

              window.dispatchEvent(
                new CustomEvent("folder-changed", { detail: { path: oldMonthDir } })
              );
              window.dispatchEvent(
                new CustomEvent("folder-changed", {
                  detail: { path: await join(journalDir, String(ny), pad(nm)) },
                })
              );

              setCreatedPickerOpen(false);
              setDate(new Date(ny, nm - 1, nd));
              setMode("day");
            } catch (e: any) {
              console.error("[journal] change created date failed:", e);
              noteBodyRef.current?.rearm();
              await confirmAsync(
                `Could not change the date: ${e?.message ?? String(e)}`
              );
            }
          }}
        />
      )}

      {lightbox && (
        <PhotoLightbox
          srcs={lightbox.srcs} index={lightbox.index}
          onClose={() => setLightbox(null)}
          onIndexChange={(i) =>
            setLightbox((prev) => (prev ? { ...prev, index: i } : null))
          }
        />
      )}

      {focusMode && (
        <button type="button" onClick={onToggleFocus}
          className="fixed top-3 right-3 z-[95] p-2 rounded bg-[#1e2327]/80 border border-[#2a3136] text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] cursor-pointer shadow-lg transition-colors"
          title="Exit focus mode (Esc or Shift+F)">
          <Minimize2 size={14} />
        </button>
      )}

      {iconMenu && (
        <div ref={iconMenuRef}
          className="fixed z-[200] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-xl py-1 w-56"
          style={{ top: iconMenu.y, left: iconMenu.x }}>
          <button onClick={() => { setIconMenu(null); openIconPicker(); }}
            className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
            <Smile size={13} /> <span>Change icon</span>
          </button>
          <button onClick={resetIconPosition}
            className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
            <Move size={13} /> <span>Reset position</span>
          </button>
          <button onClick={confirmRemoveIcon}
            className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
            <Trash2 size={13} /> <span>Remove icon (both)</span>
          </button>
        </div>
      )}

      {titleMenu && (
        <div ref={titleMenuRef}
          className="fixed z-[200] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-xl py-1 w-48 max-h-96 overflow-y-auto"
          style={{ top: titleMenu.y, left: titleMenu.x }}>
          <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
            <TypeIcon size={10} /> Title font
          </div>
          {TITLE_FONTS.map((f) => (
            <button key={f.id} onClick={() => applyTitleFont(f.id)}
              style={{ fontFamily: f.stack, fontStyle: f.id === "italic" ? "italic" : undefined }}
              className={`w-full text-left px-3 py-1.5 text-sm hover:bg-[#2a3136] flex items-center justify-between ${
                f.id === titleFont ? "text-gray-100" : "text-gray-300"
              }`}>
              <span>{f.label}</span>
              {f.id === titleFont && <span className="text-blue-400 text-xs">●</span>}
            </button>
          ))}
        </div>
      )}

      {!focusMode && (
        <div className="flex items-center justify-between px-6 pt-4 pb-3 border-b border-[#2a3136] flex-shrink-0 gap-3">
          <div className="flex items-center space-x-2 text-sm font-medium text-gray-300 whitespace-nowrap flex-shrink-0">
            <CalendarDays size={16} className="text-gray-400 flex-shrink-0" />
            <span>{categoryName || "Daily Journal"}</span>
          </div>

          <div className="flex items-center space-x-2 flex-nowrap overflow-x-auto">
            <div className="flex items-center bg-[#0f1315] border border-[#30363d] rounded p-0.5 flex-shrink-0">
              <button onClick={() => setViewMode("day")}
                className={`flex items-center justify-center w-6 h-6 rounded transition-colors cursor-pointer ${
                  viewMode === "day" ? "bg-[#2a3136] text-gray-100" : "text-gray-500 hover:text-gray-300"
                }`} title="Day view">
                <CalendarDays size={13} />
              </button>
              <button onClick={() => setViewMode("timeline")}
                className={`flex items-center justify-center w-6 h-6 rounded transition-colors cursor-pointer ${
                  viewMode === "timeline" ? "bg-[#2a3136] text-gray-100" : "text-gray-500 hover:text-gray-300"
                }`} title="Timeline view">
                <LayoutGrid size={13} />
              </button>
            </div>

            {viewMode === "day" && (
              <>
                <span className="text-[11px] text-gray-600 hidden lg:inline whitespace-nowrap flex-shrink-0">
                  ← → days · ↑ ↓ months
                </span>

                {noteMode === "edit" && (
                  <>
                <button ref={widthMenuRef} type="button"
                  onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); setWidthMenuOpen((o) => !o); }}
                  className="flex items-center gap-1.5 px-2 h-7 rounded text-xs text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Document width">
                  <WidthIcon size={15} />
                  <span className="hidden xl:inline">{widthOption.label}</span>
                </button>

                <button type="button" onClick={toggleProxies} style={proxyFeature ? undefined : { display: "none" }}
                  className={`flex items-center gap-1.5 px-2 h-7 rounded text-xs hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0 ${proxiesOn ? "text-blue-400" : "text-gray-500"}`}
                  title={proxiesOn
                    ? "Image proxies ON — new photos also get small WebP copies for smoother scrolling (uses extra disk). Click to turn off for this note."
                    : "Image proxies OFF — photos are used as-is, no extra copies. Click to turn on for this note."}>
                  <Zap size={15} />
                  <span className="hidden xl:inline">{proxiesOn ? "Proxies" : "No proxies"}</span>
                </button>
                <button onClick={openProperties}
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Properties">
                  <List size={15} />
                </button>

                <button
                  onClick={() => currentPath && window.dispatchEvent(new CustomEvent("open-note-media", { detail: { path: currentPath } }))}
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Manage photos & files in this note">
                  <ImageIcon size={15} />
                </button>
                <button onClick={openSource}
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Source">
                  <Code2 size={15} />
                </button>

                <button onClick={() => openCoverPanel()}
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Note settings">
                  <Sliders size={15} />
                </button>
                  </>
                )}

                <button onClick={openInNewWindow}
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                  title="Open this note in a new window">
                  <ExternalLink size={15} />
                </button>
                <button onClick={toggleLock}
                  className={`flex items-center justify-center w-7 h-7 rounded hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0 ${noteLocked ? "text-amber-400" : "text-gray-400 hover:text-gray-100"}`}
                  title={noteLocked ? "Locked. Click to unlock" : "Lock this note (read-only, hidden from cleanup)"}>
                  {noteLocked ? <Lock size={15} /> : <Unlock size={15} />}
                </button>
                {!noteLocked && (
                  <button onClick={toggleNoteMode} style={noteLocked ? { display: "none" } : undefined}
                    className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                    title={noteMode === "edit" ? "Read mode" : "Edit mode"}>
                    {noteMode === "edit" ? <BookOpen size={15} /> : <Pencil size={15} />}
                  </button>
                )}
              </>
            )}

            {onToggleFocus && (
              <button type="button" onClick={onToggleFocus}
                className="flex items-center justify-center w-7 h-7 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors cursor-pointer flex-shrink-0"
                title="Focus mode">
                <Maximize2 size={15} />
              </button>
            )}
          </div>
        </div>
      )}

      {viewMode === "day" && !focusMode && (
        <div className="flex items-center justify-center space-x-6 py-3 border-b border-[#2a3136] flex-shrink-0">
          <button onClick={() => shiftMonth(-1)} className="text-gray-500 hover:text-gray-200 cursor-pointer">
            <ChevronLeft size={16} />
          </button>
          <button onClick={() => setMode("month")}
            className={`text-sm transition-colors cursor-pointer ${
              mode === "month" ? "text-gray-100 font-semibold" : "text-gray-500 hover:text-gray-300"
            }`}>
            {monthName}
          </button>
          <button
            onClick={() => setMode("year")}
            className={`text-sm transition-colors cursor-pointer -ml-4 ${
              mode === "year" ? "text-gray-100 font-semibold" : "text-gray-500 hover:text-gray-300"
            }`}
            title="Year note"
          >
            {year}
          </button>
          <button onClick={() => shiftMonth(1)} className="text-gray-500 hover:text-gray-200 cursor-pointer">
            <ChevronRight size={16} />
          </button>
        </div>
      )}

      {viewMode === "day" && !focusMode && mode === "day" && (
        <div className="flex items-center justify-center space-x-6 py-3 flex-shrink-0">
          <button onClick={() => shiftDay(-1)} className="text-gray-500 hover:text-gray-200 cursor-pointer">
            <ChevronLeft size={18} />
          </button>
          <div className="flex flex-col items-center">
            <button onClick={() => setMode("day")}
              className={`text-lg transition-colors cursor-pointer ${
                mode === "day" ? "text-gray-100 font-semibold" : "text-gray-500 hover:text-gray-300"
              }`}>
              {dayName}
            </button>
            {showWeekday && (
              <span className="text-[10px] text-gray-600 uppercase tracking-[0.15em] mt-0.5 select-none">
                {date.toLocaleString("en-US", { weekday: "long" })}
              </span>
            )}
          </div>
          <button onClick={() => shiftDay(1)} className="text-gray-500 hover:text-gray-200 cursor-pointer">
            <ChevronRight size={18} />
          </button>
        </div>
      )}

      {viewMode === "timeline" ? (
        <div className="flex-1 overflow-hidden">
          <JournalTimeline journalDir={journalDir} onOpenDay={openFromTimeline} />
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {currentPath && (
            <>
            {hasAboveContent && (
              <div className="relative w-full h-20">
              {renderIconInZone("above")}
              {renderTitleInZone("above")}
              </div>
            )}

              {showCoverStrip && (
                <div className={`relative w-full ${hasCover ? "" : coverStripHeight} mb-2`} style={hasCover ? { height: coverHeight } : undefined}>
                  {hasCover && (
                    <>
                      <div className="absolute inset-0 overflow-hidden" style={{
                        left: coverSideInset, right: coverSideInset, containerType: "size",
                        borderRadius: coverRadius > 0 ? `${coverRadius}px` : undefined,
                        ...featherMask,
                        ...modeMask,
                      }}>
                        <div
                          data-cover-layer
                          key={`${resolvedCoverUrl}-${coverReady}`}
                          className="absolute"
                          style={{
                            top: coverBlur > 0 ? -Math.max(16, coverBlur * 2) : 0,
                            left: coverBlur > 0 ? -Math.max(16, coverBlur * 2) : 0,
                            right: coverBlur > 0 ? -Math.max(16, coverBlur * 2) : 0,
                            bottom: coverBlur > 0 ? -Math.max(16, coverBlur * 2) : 0,
                            ...coverBackground,
                    ...exactCoverStyle,
                            opacity: coverType === "image"
                              ? (coverReady ? coverOpacity / 100 : 0)
                              : coverOpacity / 100,
                            transition: coverType === "image" ? "opacity 180ms ease-out" : undefined,
                            filter: coverBlur > 0 ? `blur(${coverBlur}px)` : undefined,
                          }}
                        />
                      </div>
                      {coverOverlayOpacity > 0 && (
                        <div
                        className="absolute inset-0 pointer-events-none"
                        style={{
                          backgroundColor: coverOverlayColor,
                          opacity: coverOverlayOpacity / 100,
                          left: coverSideInset,
                          right: coverSideInset,
                          borderRadius: coverRadius > 0 ? `${coverRadius}px` : undefined,
                        }}
                        />
                      )}
                      {coverTextShadow && (
                        <div className="absolute inset-0 bg-gradient-to-t from-black/50 via-black/10 to-transparent pointer-events-none"
                          style={{ left: coverSideInset, right: coverSideInset, borderRadius: coverRadius > 0 ? `${coverRadius}px` : undefined }} />
                      )}
                    </>
                  )}

                  {renderGroupedHeader("in")}
                  {renderIconInZone("in")}
                  {renderTitleInZone("in")}

                  {hasCover && noteMode === "edit" && (
                    <div className="absolute top-3 right-3 flex items-center gap-1">
                      <button onClick={toggleTextShadow}
                        className={`p-1.5 rounded text-white transition-colors ${
                          coverTextShadow ? "bg-black/60 hover:bg-black/80" : "bg-black/30 hover:bg-black/60 text-white/50"
                        }`}
                        title={coverTextShadow ? "Hide text shadow" : "Show text shadow"}>
                        <Sparkles size={12} />
                      </button>
                      <button onClick={openCoverPanel}
                        className="p-1.5 rounded bg-black/60 hover:bg-black/80 text-white"
                        title="Note settings">
                        <Sliders size={12} />
                      </button>
                      <button onClick={removeCover}
                        className="p-1.5 rounded bg-black/60 hover:bg-black/80 text-white"
                        title="Remove cover">
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  {!hasCover && noteMode === "edit" && (
                    <div className="absolute bottom-2 left-1/2 -translate-x-1/2">
                      <button onClick={openCoverPanel}
                        className="text-xs text-gray-500 hover:text-gray-300 flex items-center gap-1.5 px-2 py-1 rounded hover:bg-[#1e2327] transition-colors whitespace-nowrap">
                        <ImageIcon size={12} /> Add cover
                      </button>
                    </div>
                  )}
                </div>
              )}

              {hasBelowContent && (
                <div className="relative w-full h-20">
                  {renderGroupedHeader("below")}
                  {renderIconInZone("below")}
                  {renderTitleInZone("below")}
                </div>
              )}

              <div className={`${contentWrap} pt-2 pb-3`}>
                <div className="flex items-center justify-center space-x-4 text-[11px] text-gray-500">
                  {noteMode === "edit" ? (
                    <button
                      type="button"
                      onClick={() => setCreatedPickerOpen(true)}
                      className="hover:text-gray-200 underline decoration-dotted underline-offset-2 cursor-pointer transition-colors"
                      title="Click to change the created date"
                    >
                      Created: {formatDate(createdAt)}
                    </button>
                  ) : (
                    <span>Created: {formatDate(createdAt)}</span>
                  )}
                  <span>•</span>
                  <span>Modified: {formatDate(modifiedAt)}</span>
                  {wordCount > 0 && (<><span>•</span><span>{wordCount} words</span></>)}
                </div>
              </div>

              <div className={`${contentWrap} pb-6`}>
                <NoteBody
                  ref={noteBodyRef}
                  key={`${currentPath}::${sourceNonce}`}
                  path={currentPath}
                  vaultPath={vaultPath}
                  onWordCountChange={setWordCount}
                  onOpenNoteByPath={onOpenNoteByPath}
                  onImageClick={(srcs, index) => setLightbox({ srcs, index })}
                  onFrontmatterLoaded={(fm: Frontmatter) => {
                    setIcon((fm.icon as string) || "");
                    setShowHeaderIcon(fm.showHeaderIcon !== false);
                    setTitle((fm.title as string) || "");
                    setCoverType((fm.coverType as string) || "");
                    setCoverValue((fm.coverValue as string) || "");
                    setCoverOverlayColor((fm.coverOverlayColor as string) || "#000000");
                    setCoverOverlayOpacity(typeof fm.coverOverlayOpacity === "number" ? fm.coverOverlayOpacity : 0);
                    setTitleColor((fm.titleColor as string) || "");
                    setCoverPosX(typeof fm.coverPosX === "number" ? fm.coverPosX : 50);
                    setCoverPosY(typeof fm.coverPosY === "number" ? fm.coverPosY : 50);
                    setCoverOpacity(typeof fm.coverOpacity === "number" ? fm.coverOpacity : 100);
                    setCoverBlur(typeof fm.coverBlur === "number" ? fm.coverBlur : 0);
                    setCoverRadius(typeof fm.coverRadius === "number" ? fm.coverRadius : 0);
                    setCoverFeather(typeof fm.coverFeather === "number" ? fm.coverFeather : 0);
setCoverHeight(typeof fm.coverHeight === "number" ? fm.coverHeight : 224);
setCoverWidth(typeof fm.coverWidth === "number" ? fm.coverWidth : 100);
setCoverFeatherMode((fm.coverFeatherMode as string) || "all");
                    setCoverTextShadow(fm.coverTextShadow !== false);
                    setIconAnchor(((fm.iconAnchor as Anchor) || "in"));
                    setIconPreset((fm.iconPreset as any) || "custom");
                    setIconX(typeof fm.iconX === "number" ? fm.iconX : 8);
                    setIconY(typeof fm.iconY === "number" ? fm.iconY : 50);
                    setTitleAnchor(((fm.titleAnchor as Anchor) || "in"));
                    setTitleX(typeof fm.titleX === "number" ? fm.titleX : 50);
                    setTitleY(typeof fm.titleY === "number" ? fm.titleY : 50);
                    setTitleFont((fm.titleFont as string) || "default");
                    setDocWidth(((fm.docWidth as string) as DocWidthId) || "default");
                    setProxiesOn(fm.proxies === true);
                    setNoteEncrypted(fm.encrypted === true);
                    setNoteLocked(fm.locked === true);
                    if (currentPath) setProxyPref(currentPath, fm.proxies === true);
                    setCreatedAt((fm.created as string) || "");
                    setModifiedAt((fm.modified as string) || "");
                  }}
                  onSaved={() => { setModifiedAt(new Date().toISOString()); }}
                />
              </div>
            </>
          )}
        </div>
      )}

      {widthMenuOpen && (
        <div id="journal-width-menu"
          className="fixed z-[300] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-xl py-1 w-44"
          style={{
            top: (widthMenuRef.current?.getBoundingClientRect().bottom ?? 60) + 4,
            right: Math.max(8, window.innerWidth - (widthMenuRef.current?.getBoundingClientRect().right ?? window.innerWidth)),
          }}>
          <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-gray-500">
            Document width
          </div>
          {DOC_WIDTHS.map((w) => {
            const WIcon = w.icon;
            return (
              <button key={w.id} onClick={() => applyDocWidth(w.id)}
                className={`w-full text-left px-3 py-1.5 text-sm hover:bg-[#2a3136] flex items-center gap-2 ${
                  w.id === docWidth ? "text-gray-100" : "text-gray-300"
                }`}>
                <WIcon size={13} />
                <span>{w.label}</span>
                {w.id === docWidth && <span className="ml-auto text-blue-400 text-xs">●</span>}
              </button>
            );
          })}
        </div>
      )}

      {propertiesOpen && (
        <div
          className="fixed inset-0 z-[150] bg-black/60 flex items-start justify-center pt-20"
          onMouseDown={(e) => {
            (e.currentTarget as any)._mousedownOnBackdrop = (e.target === e.currentTarget);
          }}
          onMouseUp={(e) => {
            if ((e.currentTarget as any)._mousedownOnBackdrop && e.target === e.currentTarget) {
              setPropertiesOpen(false);
            }
          }}
        >
          <div className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[560px] max-h-[75vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136] bg-[#1a1e21]">
              <div className="flex items-center gap-2 text-sm font-medium text-gray-100">
                <List size={14} /><span>Properties</span>
              </div>
              <button onClick={() => setPropertiesOpen(false)}
                className="text-gray-500 hover:text-gray-300 cursor-pointer" title="Close">
                <X size={14} />
              </button>
            </div>
            <div className="p-4 overflow-y-auto space-y-2">
              {Object.keys(properties).length === 0 && (
                <p className="text-xs text-gray-500 italic text-center py-4">No properties yet.</p>
              )}
              {Object.entries(properties).map(([key, value]) => (
                <div key={key} className="flex items-center gap-2 group">
                  <span className="text-xs text-gray-400 font-mono w-32 flex-shrink-0 truncate" title={key}>{key}</span>
                  <input type="text" defaultValue={fmValueToString(value)}
                    onBlur={(e) => {
                      const next = e.target.value;
                      if (next !== fmValueToString(value)) updateProperty(key, next);
                    }}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                    className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500 font-mono" />
                  <button onClick={() => deleteProperty(key)}
                    className="opacity-0 group-hover:opacity-100 text-gray-500 hover:text-red-400 p-1 transition-opacity"
                    title="Delete property">
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              <div className="border-t border-[#2a3136] mt-3 pt-3">
                <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2">Add property</div>
                <div className="flex items-center gap-2">
                  <input type="text" value={newPropKey} onChange={(e) => setNewPropKey(e.target.value)}
                    placeholder="key"
                    className="bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500 font-mono w-32" />
                  <input type="text" value={newPropValue} onChange={(e) => setNewPropValue(e.target.value)}
                    placeholder="value"
                    onKeyDown={(e) => { if (e.key === "Enter") addProperty(); }}
                    className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500 font-mono" />
                  <button onClick={addProperty} disabled={!newPropKey.trim()}
                    className="flex items-center gap-1 px-3 py-1 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded whitespace-nowrap">
                    <Plus size={12} /> Add
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {sourceOpen && (
        <div
          className="fixed inset-0 z-[150] bg-black/70 flex items-start justify-center pt-16"
          onMouseDown={(e) => {
            (e.currentTarget as any)._mousedownOnBackdrop = (e.target === e.currentTarget);
          }}
          onMouseUp={(e) => {
            if ((e.currentTarget as any)._mousedownOnBackdrop && e.target === e.currentTarget) {
              setSourceOpen(false);
            }
          }}
        >
          <div className="bg-[#0f1315] border border-[#2a3136] rounded-lg shadow-2xl w-[820px] max-w-[92vw] max-h-[80vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136] bg-[#1a1e21] flex-shrink-0">
              <div className="flex items-center gap-2 text-sm font-medium text-gray-100 min-w-0">
                <Code2 size={14} className="flex-shrink-0" /><span className="flex-shrink-0">Source</span>
                <span className="text-[10px] text-gray-500 font-mono ml-2 truncate">{currentPath?.split(/[/\\]/).pop()}</span>
                {sourceDirty && <span className="text-[10px] text-amber-400 flex-shrink-0">• unsaved</span>}
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                {sourceDirty && (
                  <button onClick={revertSource} disabled={sourceSaving}
                    className="flex items-center gap-1.5 px-2 py-1 text-xs text-gray-400 hover:text-gray-100 hover:bg-[#2a3136] rounded transition-colors disabled:opacity-40">
                    <X size={12} /><span>Revert</span>
                  </button>
                )}
                <button onClick={saveSource} disabled={!sourceDirty || sourceSaving}
                  className="flex items-center gap-1.5 px-2.5 py-1 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded transition-colors font-medium">
                  {sourceSaving ? <span>Saving…</span> : <><Check size={12} /><span>Save</span></>}
                </button>
                <button onClick={copySource}
                  className="flex items-center gap-1.5 px-2 py-1 text-xs text-gray-400 hover:text-gray-100 hover:bg-[#2a3136] rounded transition-colors">
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copied ? "Copied" : "Copy"}</span>
                </button>
                <button onClick={() => setSourceOpen(false)}
                  className="text-gray-500 hover:text-gray-300 cursor-pointer p-1" title="Close">
                  <X size={14} />
                </button>
              </div>
            </div>
            <textarea value={sourceDraft} onChange={(e) => setSourceDraft(e.target.value)}
              spellCheck={false} autoCorrect="off" autoCapitalize="off"
              className="flex-1 w-full bg-transparent p-4 text-xs text-gray-300 font-mono leading-relaxed outline-none resize-none border-0"
              style={{ tabSize: 2, minHeight: "60vh" }} />
          </div>
        </div>
      )}

      {coverPickerOpen && (
        <div
          ref={coverPanelRef}
          data-no-marquee
          className="fixed z-[100] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden flex flex-col"
          style={{
            top: pickerPos.y,
            left: pickerPos.x,
            width: pickerSize.w,
            maxHeight: "85vh",
            ...(pickerSize.h !== null ? { height: pickerSize.h } : {}),
          }}
        >
        <div
        onMouseDown={startPanelResize("right")}
        className="absolute top-0 right-0 w-1.5 cursor-ew-resize hover:bg-blue-500/40 transition-colors z-10"
        style={{ bottom: 12 }}
        title="Drag to resize"
        />
        <div
        onMouseDown={startPanelResize("bottom")}
        className="absolute bottom-0 left-0 h-1.5 cursor-ns-resize hover:bg-blue-500/40 transition-colors z-10"
        style={{ right: 12 }}
        title="Drag to resize"
        />
        <div
        onMouseDown={startPanelResize("corner")}
        className="absolute bottom-0 right-0 w-3 h-3 cursor-nwse-resize hover:bg-blue-500/60 transition-colors z-20"
        title="Drag to resize"
        />
          <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136] cursor-move select-none bg-[#1a1e21]"
            onMouseDown={(e) => {
              if ((e.target as HTMLElement).closest("[data-no-drag]")) return;
              e.preventDefault();
              e.stopPropagation();
              setDragStart({ mx: e.clientX, my: e.clientY, px: pickerPos.x, py: pickerPos.y });
            }}>
            <div className="flex items-center gap-2 text-sm font-medium text-gray-100">
              <GripHorizontal size={14} className="text-gray-500" />
              <Palette size={14} /><span>Note Settings</span>
            </div>
            <button data-no-drag onClick={() => setCoverPickerOpen(false)}
              className="text-gray-500 hover:text-gray-300 cursor-pointer" title="Close">
              <X size={14} />
            </button>
          </div>
          <div className="p-4 pr-5 overflow-y-auto space-y-4">
            {(encFeature || noteEncrypted) && (
              <div>
                <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
                  <Lock size={10} /> Encryption
                </div>
                <p className="text-[10px] text-gray-600 mb-2 leading-snug">
                  {noteEncrypted
                    ? "This note is encrypted on disk. Its password is required every time you open it."
                    : "Password-protect this note. Its text is encrypted on disk, and the file is safe to send over the internet."}
                </p>
                <button
                  type="button"
                  onClick={() => setEncModal(noteEncrypted ? "decrypt" : "encrypt")}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 cursor-pointer"
                >
                  <Lock size={12} /> {noteEncrypted ? "Remove encryption…" : "Encrypt this note…"}
                </button>
              </div>
            )}
            <div>
              <div className="flex items-center justify-between gap-3 mb-2">
                <span className="text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
                  <Smile size={10} /> Icon
                </span>
                <button type="button" onClick={toggleShowHeaderIcon}
                  className="flex items-center gap-2 flex-shrink-0 cursor-pointer">
                  <span className="text-[10px] text-gray-500">{showHeaderIcon ? "Visible" : "Hidden"}</span>
                  <span className="relative rounded-full transition-colors flex-shrink-0"
                    style={{ width: 28, height: 16, backgroundColor: showHeaderIcon ? "#3b82f6" : "#3a4147" }}>
                    <span className="absolute rounded-full bg-white"
                      style={{ width: 12, height: 12, top: 2, left: showHeaderIcon ? 14 : 2, transition: "left 150ms ease", boxShadow: "0 1px 2px rgba(0,0,0,0.3)" }} />
                  </span>
                </button>
              </div>
              <p className="text-[10px] text-gray-600 mb-3 leading-snug">
                Shared with the sidebar — toggling only hides it here.
              </p>
              <AnchorPicker value={iconAnchor} onChange={(a) => updateIconPos({ iconAnchor: a })} />

              {iconAnchor === "in" ? (
                <div className="mt-3">
                  <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Position relative to title</div>
                  <div className="flex gap-1 bg-[#0f1315] border border-[#30363d] rounded p-0.5 mb-2">
                    <button type="button" onClick={() => updateIconPos({ iconPreset: "left" })}
                      className={`flex-1 py-1 text-[11px] rounded transition-colors ${iconPreset === "left" ? "bg-[#2a3136] text-gray-100" : "text-gray-400 hover:text-gray-200"}`}>
                      Left
                    </button>
                    <button type="button" onClick={() => updateIconPos({ iconPreset: "right" })}
                      className={`flex-1 py-1 text-[11px] rounded transition-colors ${iconPreset === "right" ? "bg-[#2a3136] text-gray-100" : "text-gray-400 hover:text-gray-200"}`}>
                      Right
                    </button>
                    <button type="button" onClick={() => updateIconPos({ iconPreset: "custom" })}
                      className={`flex-1 py-1 text-[11px] rounded transition-colors ${iconPreset === "custom" ? "bg-[#2a3136] text-gray-100" : "text-gray-400 hover:text-gray-200"}`}>
                      Custom
                    </button>
                  </div>
                  {iconPreset === "custom" && (
                    <div className="space-y-2">
                      <SliderRow label="Horizontal" value={iconX} min={0} max={100} unit="%" defaultValue={8} onChange={(v) => updateIconPos({ iconX: v, iconPreset: "custom" })} />
                      <SliderRow label="Vertical" value={iconY} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateIconPos({ iconY: v, iconPreset: "custom" })} />
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-3 space-y-2">
                  <SliderRow label="Horizontal" value={iconX} min={0} max={100} unit="%" defaultValue={8} onChange={(v) => updateIconPos({ iconX: v })} />
                  <SliderRow label="Vertical" value={iconY} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateIconPos({ iconY: v })} />
                </div>
              )}
            </div>

            <div className="border-t border-[#2a3136] pt-3">
              <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
                <TypeIcon size={10} /> Title
              </div>
              <AnchorPicker value={titleAnchor} onChange={(a) => updateTitlePos({ titleAnchor: a })} />
              <div className="mt-3 space-y-2">
                <SliderRow label="Horizontal" value={titleX} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateTitlePos({ titleX: v })} />
                <SliderRow label="Vertical" value={titleY} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateTitlePos({ titleY: v })} />
                <div className="mt-3">
                  <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">
                    Title color
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="relative flex-shrink-0 w-8 h-8 rounded border border-[#30363d] overflow-hidden cursor-pointer hover:border-[#3a4147] transition-colors">
                      <span
                        className="absolute inset-0"
                        style={{ backgroundColor: titleColor || "#f3f4f6" }}
                        aria-hidden="true"
                      />
                      <input
                        type="color"
                        value={titleColor || "#f3f4f6"}
                        onChange={(e) => applyTitleColor(e.target.value)}
                        className="absolute inset-0 opacity-0 cursor-pointer"
                      />
                    </label>
                    <input
                      type="text"
                      value={titleColor}
                      onChange={(e) => {
                        const v = e.target.value.trim();
                        if (/^#?[0-9a-f]{0,6}$/i.test(v)) {
                          applyTitleColor(v.startsWith("#") ? v : `#${v}`);
                        }
                      }}
                      placeholder="Auto (theme default)"
                      spellCheck={false}
                      className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-[11px] text-gray-200 outline-none focus:ring-1 focus:ring-blue-500 font-mono"
                    />
                    {titleColor && (
                      <button
                        type="button"
                        onClick={() => applyTitleColor("")}
                        className="text-[10px] text-gray-500 hover:text-gray-300 px-1.5 py-0.5 rounded hover:bg-[#2a3136] flex-shrink-0"
                      >
                        Auto
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="border-t border-[#2a3136] pt-3">
              <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
                <ImageIcon size={10} /> Banner
              </div>
              <div className="flex gap-2 mb-3">
                <button onClick={uploadCover}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 whitespace-nowrap">
                  <Upload size={12} /> Upload
                </button>
                <div className="flex-1 flex gap-2">
                  <input type="text" value={coverUrlDraft} onChange={(e) => setCoverUrlDraft(e.target.value)}
                    placeholder="or paste image URL…"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const val = coverUrlDraft.trim();
                        if (val) applyCover("image", val);
                      }
                    }}
                    className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-3 py-1.5 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500" />
                  <button onClick={() => { const val = coverUrlDraft.trim(); if (val) applyCover("image", val); }}
                    className="flex items-center gap-1 px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded whitespace-nowrap">
                    <LinkIcon size={12} /> Apply
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-5 gap-2 mb-3">
                {COVER_GRADIENTS.map((g) => (
                  <button key={g.id} onClick={() => applyCover("color", g.id)}
                    className={`aspect-[3/2] rounded cursor-pointer hover:ring-2 hover:ring-blue-500 transition-all ${
                      coverType === "color" && coverValue === g.id ? "ring-2 ring-blue-400" : ""
                    }`}
                    style={{ background: g.value }} title={g.label} />
                ))}
              </div>
              {hasCover && (
                <div className="space-y-3">
                  {coverType === "image" && (
                    <div className="space-y-3 pb-1">
                      <div className="text-[10px] uppercase tracking-wider text-gray-500">Image position</div>
                      <SliderRow label="Horizontal" value={coverPosX} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateCoverStyle({ posX: v })} />
                      <SliderRow label="Vertical" value={coverPosY} min={0} max={100} unit="%" defaultValue={50} onChange={(v) => updateCoverStyle({ posY: v })} />
                    </div>
                  )}
                  <div className="text-[10px] uppercase tracking-wider text-gray-500 pt-1">Style</div>
                  <SliderRow label="Opacity" value={coverOpacity} min={0} max={100} unit="%" defaultValue={100} onChange={(v) => updateCoverStyle({ opacity: v })} />
                  <SliderRow label="Blur" value={coverBlur} min={0} max={20} unit="px" defaultValue={0} onChange={(v) => updateCoverStyle({ blur: v })} />
                  <SliderRow label="Corner radius" value={coverRadius} min={0} max={60} unit="px" defaultValue={0} onChange={(v) => updateCoverStyle({ radius: v })} />
                  <SliderRow label="Edge feather" value={coverFeather} min={0} max={40} unit="%" defaultValue={0} onChange={(v) => updateCoverStyle({ feather: v })} />
<div>
  <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Feather where</div>
  <div className="grid grid-cols-5 gap-1 bg-[#0f1315] border border-[#30363d] rounded p-0.5">
    {([["all", "All"], ["sides", "Sides"], ["vertical", "Top+Bot"], ["top", "Top"], ["bottom", "Bottom"]] as const).map(([id, label]) => (
      <button
        key={id}
        type="button"
        onClick={() => updateCoverStyle({ featherMode: id })}
        className={`py-1 text-[11px] rounded transition-colors ${coverFeatherMode === id ? "bg-[#2a3136] text-gray-100" : "text-gray-400 hover:text-gray-200"}`}
      >
        {label}
      </button>
    ))}
  </div>
</div>
<div className="text-[10px] uppercase tracking-wider text-gray-500 pt-1">Size</div>
<SliderRow label="Banner height" value={coverHeight} min={80} max={600} unit="px" defaultValue={224} onChange={(v) => updateCoverStyle({ height: v })} />
<SliderRow label="Banner width" value={coverWidth} min={20} max={100} unit="%" defaultValue={100} onChange={(v) => updateCoverStyle({ width: v })} />
                </div>
              )}
            </div>

            <div className="border-t border-[#2a3136] pt-3">
              <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
                <Palette size={10} /> Overlay tint
              </div>
              <p className="text-[10px] text-gray-600 mb-3 leading-snug">
              A translucent color layered over the header — useful for tinting a photo
              or unifying a gradient with the rest of your notes.
              </p>
              <div className="flex items-center gap-2 mb-3">
              <label className="relative flex-shrink-0 w-8 h-8 rounded border border-[#30363d] overflow-hidden cursor-pointer hover:border-[#3a4147] transition-colors">
              <span className="absolute inset-0" style={{ backgroundColor: coverOverlayColor }} aria-hidden="true" />
              <input
              type="color"
              value={coverOverlayColor}
              onChange={(e) => updateCoverOverlay({ color: e.target.value })}
              className="absolute inset-0 opacity-0 cursor-pointer"
              />
              </label>
              <input
              type="text"
              value={coverOverlayColor}
              onChange={(e) => {
                const v = e.target.value.trim();
                if (/^#?[0-9a-f]{0,6}$/i.test(v)) {
                  updateCoverOverlay({ color: v.startsWith("#") ? v : `#${v}` });
                }
              }}
              spellCheck={false}
              className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-[11px] text-gray-200 outline-none focus:ring-1 focus:ring-blue-500 font-mono"
              />
              <span
              className="w-8 h-8 rounded border border-[#30363d] flex-shrink-0"
              style={{ backgroundColor: coverOverlayColor, opacity: coverOverlayOpacity / 100 }}
              title="Preview"
              />
              </div>
              <SliderRow
                label="Tint intensity" defaultValue={0}
                value={coverOverlayOpacity}
                min={0}
                max={100}
                unit="%"
                onChange={(v) => updateCoverOverlay({ opacity: v })}
              />
            </div>

            <div className="border-t border-[#2a3136] pt-3">
              <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-2 flex items-center gap-1.5">
                <ImageIcon size={10} /> In this note
              </div>
              {noteImagesLoading ? (
                <div className="text-[11px] text-gray-600 italic py-2">Loading…</div>
              ) : noteImages.length === 0 ? (
                <p className="text-[11px] text-gray-600 italic leading-snug">
                  No images in this note yet. Upload or paste an image into the note body and it will show up here.
                </p>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 max-h-80 overflow-y-auto pr-1">
                {noteImages.map((img) => {
                  const isActive = coverType === "image" && coverValue === img.abs;
                  return (
                    <button
                    key={img.abs}
                    type="button"
                    onClick={() => applyCover("image", coverValueToRelative(img.abs, noteDir))}
                    title={img.name}
                    className={`rounded-md overflow-hidden border bg-[#0f1315] cursor-pointer transition-all hover:border-[#3a4147] hover:ring-2 hover:ring-blue-500/60 ${
                      isActive ? "ring-2 ring-blue-400 border-blue-400" : "border-[#2a3136]"
                    }`}
                    >
                    <ThumbImg
                    src={convertFileSrc(img.abs)}
                    alt={img.name}
                    className="w-full h-auto block"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.opacity = "0.3";
                    }}
                    />
                    </button>
                  );
                })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AnchorPicker({ value, onChange }: { value: Anchor; onChange: (a: Anchor) => void }) {
  const opts: { id: Anchor; label: string; icon: any }[] = [
    { id: "above", label: "Above", icon: ArrowUp },
    { id: "in",    label: "In",    icon: Minus },
    { id: "below", label: "Below", icon: ArrowDown },
  ];
  return (
    <div className="flex gap-1 bg-[#0f1315] border border-[#30363d] rounded p-0.5">
      {opts.map((o) => {
        const Icon = o.icon;
        const active = value === o.id;
        return (
          <button key={o.id} onClick={() => onChange(o.id)}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1 text-xs rounded transition-colors ${
              active ? "bg-[#2a3136] text-gray-100" : "text-gray-400 hover:text-gray-200 hover:bg-[#1e2327]"
            }`}>
            <Icon size={11} />
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function SliderRow({ label, value, min, max, unit, defaultValue, onChange }: {
  label: string; value: number; min: number; max: number; unit: string;
  defaultValue?: number;
  onChange: (v: number) => void;
}) {
  return (
    <div
      onDoubleClick={(e) => { e.preventDefault(); if (defaultValue !== undefined) onChange(defaultValue); }}
    >
      <label
  className="flex justify-between text-[10px] uppercase tracking-wider text-gray-500 mb-1 cursor-pointer select-none"
  title={defaultValue !== undefined && value !== defaultValue ? `Double-click to reset to ${defaultValue}${unit}` : undefined}
>
        <span>{label}</span>
        <span className="text-gray-400 normal-case">{value}{unit}</span>
      </label>
      <input type="range" min={min} max={max} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-blue-500" />
    </div>
  );
}
