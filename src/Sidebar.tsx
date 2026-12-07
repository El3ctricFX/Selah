// src/Sidebar.tsx
import { useEffect, useRef, useState } from 'react';
import {
  readDir, mkdir, writeTextFile, readTextFile, exists, rename as fsRename,
} from '@tauri-apps/plugin-fs';
import { join } from '@tauri-apps/api/path';
import { createPortal } from 'react-dom';
import {
  ChevronRight, ChevronDown, Settings, Plus, Pencil, Smile, Trash2,
  CalendarDays, Image as ImageIcon, NotebookText, Check, FileText, FolderPlus, X,
  Tag, PanelLeftClose, Church, Sparkles, Folder, FolderOpen,
  Sliders, LogOut, Home, Calendar, GripVertical, LayoutGrid, Download, ExternalLink,
} from 'lucide-react';
import EmojiPicker, { Theme, EmojiStyle } from 'emoji-picker-react';
import { invoke } from '@tauri-apps/api/core';

import { useModal } from './Modal';
import { useNoteMode } from './useNoteMode';
import { moveToTrash } from './trash';
import { trashNoteWithAssets } from './deleteNote';
import { writeFileAtomic } from './safeWrite';
import CleanupPanel from './CleanupPanel';
import { useCleanupFeature } from './cleanupFeature';
import TagPickerModal from './TagPickerModal';
import { scanAllVaultTags, invalidateTagCache } from './TagEditor';
import {
  type FolderMetaMap,
  makeFolderKey,
  colorForFolder,
  FOLDER_COLORS,
  isRainbowColor,
  withMonthDefaults,
} from './folderMeta';
import { parseNoteFile, serializeNoteFile, type Frontmatter } from './noteFormat';
import { moveJournalNoteToDate, parseFlexibleDate } from './journalDateMove';
import DateTimePickerModal from "./DateTimePickerModal";
import { listEntries, createEntry, formatEntryDate, type EntryItem } from './entries';
import { usePlugins, pluginTypeFor } from './plugins';
import { getDefaultTemplateBody } from './templates';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { exportPack } from './notePorting';

export interface Category {
  id: string;
  name: string;
  icon: string;
  mode: 'journal' | 'notes' | 'gallery' | 'abba' | 'entries' | `plugin:${string}`;
  dirName: string;
  builtin?: boolean;
}

interface SidebarProps {
  vaultPath: string;
  activeCategoryId: string | null;
  activeView: any;
  onSelectCategory: (cat: Category) => void;
  onOpenJournalDay: (cat: Category, year: number, month: number, day: number) => void;
  onOpenJournalMonth: (cat: Category, year: number, month: number) => void;
  onOpenJournalToday: (cat: Category) => void;
  onOpenJournalTimeline: (cat: Category) => void;
  onOpenNote: (cat: Category, note: { path: string; name: string }) => void;
  onOpenGallery: (cat: Category) => void;
  onOpenAbba: (cat: Category) => void;
  onOpenEntries: (cat: Category) => void;
  onOpenNotes: (cat: Category) => void;
  onSwitchVault: () => void;
  onOpenSettings: () => void;
  onGoHome: () => void;
  onCollapse?: () => void;
}

function pad(n: number) { return n.toString().padStart(2, '0'); }

function formatDayName(year: number, month: number, day: number): string {
  const d = new Date(year, month - 1, day);
  const monthName = d.toLocaleString("en-US", { month: "long" });
  return `${monthName} ${day}, ${year}`;
}

const NEW_DAY_RE = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\.(selah|md)$/;
const OLD_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})\.(selah|md)$/;

function parseDayFile(name: string): { day: number } | null {
  const nm = name.match(NEW_DAY_RE);
  if (nm) return { day: Number(nm[2]) };
  const om = name.match(OLD_DAY_RE);
  if (om) return { day: Number(om[3]) };
  return null;
}

function splitFilename(name: string): { base: string; ext: string } {
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return { base: name, ext: '' };
  return { base: name.slice(0, idx), ext: name.slice(idx + 1) };
}

function parentDirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i === -1 ? p : p.substring(0, i);
}

// @ts-expect-error: unused helper kept for reference
function parseFlexibleDateInput(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  const today = new Date();
  const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  if (s === "today" || s === "now") return ymd(today);
  if (s === "yesterday") { const d = new Date(today); d.setDate(d.getDate() - 1); return ymd(d); }
  if (s === "tomorrow")  { const d = new Date(today); d.setDate(d.getDate() + 1); return ymd(d); }

  let m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
  if (m) {
    const y = +m[1], mo = +m[2], dd = +m[3];
    if (mo >= 1 && mo <= 12 && dd >= 1 && dd <= 31)
      return `${y}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  }
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    let y = +m[3]; if (y < 100) y += 2000;
    const mo = +m[1], dd = +m[2];
    if (mo >= 1 && mo <= 12 && dd >= 1 && dd <= 31)
      return `${y}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  }
  const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
  m = s.match(/^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?[,\s]+(\d{2,4})$/);
  if (m) {
    const idx = MONTHS.findIndex((x) => x.startsWith(m![1]));
    if (idx >= 0) {
      let y = +m[3]; if (y < 100) y += 2000;
      const dd = +m[2];
      if (dd >= 1 && dd <= 31)
        return `${y}-${String(idx + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    }
  }
  return null;
}

function notifyNoteDeleted(targetPath: string) {
  window.dispatchEvent(
    new CustomEvent('note-deleted', { detail: { path: targetPath } })
  );
}

async function readNoteMeta(path: string): Promise<{ icon: string; color: string; title: string }> {
  try {
    const raw = await readTextFile(path);
    const { frontmatter } = parseNoteFile(raw);
    return {
      icon: (frontmatter.icon as string) || '',
      color: (frontmatter.color as string) || '',
      title: (frontmatter.title as string) || '',
    };
  } catch {
    return { icon: '', color: '', title: '' };
  }
}

async function writeNoteMeta(path: string, patch: Partial<Frontmatter>): Promise<void> {
  let raw: string | null = null;
  try { raw = await readTextFile(path); } catch { raw = null; }
  if (raw === null) {
    await writeFileAtomic(path, serializeNoteFile(patch, ''));
    return;
  }
  const { frontmatter, body } = parseNoteFile(raw);
  const merged: Frontmatter = { ...frontmatter, ...patch };
  for (const k of Object.keys(merged)) {
    if (merged[k] === '' || merged[k] === undefined || merged[k] === null) {
      delete merged[k];
    }
  }
  await writeFileAtomic(path, serializeNoteFile(merged, body));
}

async function ensureFolder(path: string, label: string): Promise<boolean> {
  try {
    await mkdir(path, { recursive: true });
    const ok = await exists(path);
    if (!ok) { console.error(`[vault] mkdir returned but folder is missing: ${path}`); return false; }
    return true;
  } catch (e) {
    console.error(`[vault] mkdir failed for ${label} (${path}):`, e);
    return false;
  }
}

/** Positions a fixed menu at `y`, but flips it above the cursor if it would run off the bottom. */
function flipIntoView(el: HTMLElement | null, y: number) {
  if (!el) return;
  const h = el.offsetHeight;
  const vh = window.innerHeight;
  el.style.maxHeight = `${vh - 16}px`;
  el.style.overflowY = 'auto';
  if (y + h > vh - 8) el.style.top = `${Math.max(8, y - h)}px`;
  else el.style.top = `${y}px`;
}

async function collectSelah(dir: string, depth = 0): Promise<string[]> {
  if (depth > 8) return [];
  const out: string[] = [];
  let entries: any[] = [];
  try { entries = await readDir(dir); } catch { return out; }
  for (const e of entries) {
    if (!e.name || e.name.startsWith('.') || e.name === 'assets' || e.name === '_attachments') continue;
    const full = await join(dir, e.name);
    if (e.isDirectory) out.push(...(await collectSelah(full, depth + 1)));
    else if (e.name.endsWith('.selah')) out.push(full);
  }
  return out;
}

async function runExport(
  paths: string[],
  name: string,
  confirmAsync: (msg: string) => Promise<boolean>,
) {
  if (paths.length === 0) {
    await confirmAsync('There are no notes to export here.');
    return;
  }
  try {
    const safe = name.replace(/[\\/:*?"<>|]/g, '-').trim() || 'Selah-notes';
    const dest = await saveDialog({
      defaultPath: `${safe}.selahpack`,
      filters: [{ name: 'Selah note pack', extensions: ['selahpack'] }],
    });
    if (!dest) return;
    const r = await exportPack(paths, dest);
    await confirmAsync(
      `Exported ${r.notes} note${r.notes === 1 ? '' : 's'} with ${r.files} media file${r.files === 1 ? '' : 's'}.`
    );
  } catch (e: any) {
    console.error('[export] failed:', e);
    await confirmAsync(`Export failed: ${e?.message ?? String(e)}`);
  }
}

const SHOW_EXT_KEY = 'sidebar-show-extensions';

export default function Sidebar(props: SidebarProps) {
  const {
    vaultPath, activeCategoryId, activeView,
    onSelectCategory, onOpenJournalDay, onOpenJournalMonth, onOpenJournalToday, onOpenJournalTimeline,
    onOpenNote, onOpenGallery, onOpenAbba, onOpenNotes, onOpenEntries, onSwitchVault,
    onOpenSettings, onGoHome, onCollapse,
  } = props;

  const [categories, setCategories] = useState<Category[]>([]);
  const [metadata, setMetadata] = useState<any>({});
  const [folderMeta, setFolderMeta] = useState<FolderMetaMap>({});
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const cleanupOn = useCleanupFeature();
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [showExtensions, setShowExtensions] = useState<boolean>(() => {
    try { return localStorage.getItem(SHOW_EXT_KEY) === 'true'; } catch { return false; }
  });

  const [draggedCatId, setDraggedCatId] = useState<string | null>(null);
  const [dragOverCat, setDragOverCat] = useState<
    { id: string; position: 'before' | 'after' } | null
  >(null);
  const justDraggedRef = useRef(false);

  const reorderCategories = async (
    fromId: string,
    toId: string,
    before: boolean,
  ) => {
    if (fromId === toId) return;

    // Read fresh metadata so a concurrent change (rename, icon, etc.)
    // isn't clobbered by an out-of-date in-memory copy.
    let fresh: any = { ...metadata };
    try {
      const raw = await readTextFile(await join(vaultPath, '.vault_metadata.json'));
      fresh = JSON.parse(raw);
    } catch {
      // Reordering from stale in-memory metadata is safe because the guard
      // in safeWrite.ts will refuse any write that drops a category.
      console.warn('[vault] reorder used stale metadata; write will be guarded');
    }

    const catsArr: Category[] = Array.isArray(fresh.categories)
      ? fresh.categories
      : categories;
    const byId = new Map(catsArr.map((c) => [c.id, c] as const));

    // Build current order: honor categoryOrder, append any orphans.
    const baseOrder: string[] = Array.isArray(fresh.categoryOrder)
      ? [...fresh.categoryOrder]
      : catsArr.map((c) => c.id);
    for (const c of catsArr) {
      if (!baseOrder.includes(c.id)) baseOrder.push(c.id);
    }

    const filtered = baseOrder.filter((id) => id !== fromId && byId.has(id));
    const toIdx = filtered.indexOf(toId);
    if (toIdx === -1) return;

    const insertIdx = before ? toIdx : toIdx + 1;
    filtered.splice(insertIdx, 0, fromId);

    await saveMetadata({ ...fresh, categoryOrder: filtered });
    // `saveMetadata` fires `metadata-changed`, whose listener re-runs
    // `loadVault`, which rebuilds `categories` in the new order.
  };
  const { modal, promptAsync, confirmAsync } = useModal();
  const { mode } = useNoteMode();
  const isEdit = mode === "edit";
  const switcherRef = useRef<HTMLDivElement>(null);
  const plugins = usePlugins();
  const settingsMenuRef = useRef<HTMLDivElement>(null);

  const [categoryIconPicker, setCategoryIconPicker] = useState<{
    categoryId: string;
    categoryName: string;
    top: number;
    left: number;
  } | null>(null);
  const categoryIconPickerRef = useRef<HTMLDivElement>(null);

  // Settings writes the extensions preference to localStorage and fires
  // this event. We stay subscribed so the sidebar tree updates live
  // without needing a reload.
  useEffect(() => {
    const handler = () => {
      try {
        setShowExtensions(localStorage.getItem(SHOW_EXT_KEY) === 'true');
      } catch {}
    };
    window.addEventListener('sidebar-show-extensions-changed', handler);
    return () =>
      window.removeEventListener('sidebar-show-extensions-changed', handler);
  }, []);

  const activeCategory =
    categories.find((c) => c.id === activeCategoryId) || categories[0] || null;

  const categoryDir = async (cat: Category) =>
    cat.dirName ? await join(vaultPath, cat.dirName) : vaultPath;

  const saveMetadata = async (next: any) => {
    setMetadata(next);
    try {
      await writeFileAtomic(
        await join(vaultPath, '.vault_metadata.json'),
        JSON.stringify(next, null, 2)
      );
      window.dispatchEvent(new Event('metadata-changed'));
    } catch (e) { console.error('[vault] metadata write failed:', e); }
  };

  const saveFolderMeta = async (patch: Record<string, any>) => {
    const next: FolderMetaMap = { ...folderMeta, ...patch };
    for (const k of Object.keys(next)) {
      const v = next[k];
      if (!v.icon && !v.color) delete next[k];
    }
    setFolderMeta(next);
    const merged = { ...metadata, folderMeta: next };
    setMetadata(merged);
    try {
      await writeFileAtomic(
        await join(vaultPath, '.vault_metadata.json'),
        JSON.stringify(merged, null, 2)
      );
      window.dispatchEvent(new Event('metadata-changed'));
    } catch (e) { console.error('[vault] folderMeta write failed:', e); }
  };

  const loadVault = async () => {
    if (!vaultPath) return;

    let meta: any = {
      categories: [], categoryOrder: [], activeCategory: null, folderMeta: {},
    };
    let readFailed = false;
    try {
      const raw = await readTextFile(await join(vaultPath, '.vault_metadata.json'));
      meta = { ...meta, ...JSON.parse(raw) };
    } catch { readFailed = true; }

    if (readFailed) {
      try {
        if (await exists(await join(vaultPath, '.vault_metadata.json'))) {
          console.error('[vault] metadata exists but could not be read; not touching it');
          return;
        }
      } catch {}
    }

    if (!meta.categories?.length && Array.isArray(meta.sections) && meta.sections.length) {
      const migrated = meta.sections.map((s: any) => ({
        id: s.id, name: s.name, icon: s.icon,
        mode: s.type === 'journal' ? 'journal' : s.type === 'gallery' ? 'gallery' : 'notes',
        dirName: s.dirName, builtin: s.builtin,
      }));
      meta = {
        ...meta,
        categories: migrated,
        categoryOrder:
          Array.isArray(meta.sectionOrder) && meta.sectionOrder.length
            ? meta.sectionOrder
            : migrated.map((c: any) => c.id),
      };
      delete meta.sections;
      delete meta.sectionOrder;
      await saveMetadata(meta);
    }

    if (!meta.categories?.length) {
      const journal: Category = {
        id: 'journal', name: 'Daily Journal', icon: '📅',
        mode: 'journal', dirName: 'Daily Journal', builtin: true,
      };
      await ensureFolder(await join(vaultPath, journal.dirName), 'Daily Journal');
      meta = {
        ...meta,
        categories: [journal],
        categoryOrder: [journal.id],
        activeCategory: journal.id,
      };
      await saveMetadata(meta);
    } else {
      setMetadata(meta);
    }

    // Self-heal: promote the first journal to builtin if it isn't already.
    // Older or repaired metadata can end up with a journal whose `builtin`
    // flag was lost. Without this, the delete button reappears on the
    // Daily Journal and the user can accidentally remove it.
    if (Array.isArray(meta.categories)) {
      const firstJournal = meta.categories.find(
        (c: Category) => c.id === "journal" || c.dirName === "Daily Journal",
      );
      if (firstJournal && !firstJournal.builtin) {
        firstJournal.builtin = true;
        await saveMetadata(meta);
        return; // saveMetadata fires metadata-changed → loadVault reruns
      }
    }

    setFolderMeta(meta.folderMeta || {});

    const order = Array.isArray(meta.categoryOrder) ? meta.categoryOrder : [];
    const ordered: Category[] = order
      .map((id: string) => meta.categories.find((c: Category) => c.id === id))
      .filter(Boolean)
      .concat(meta.categories.filter((c: Category) => !order.includes(c.id)));

    setCategories(ordered);

    for (const c of ordered) {
      if (c.builtin || !c.dirName) continue;
      try {
        const folderPath = await join(vaultPath, c.dirName);
        if (!(await exists(folderPath))) {
          await ensureFolder(folderPath, `repair "${c.name}"`);
        }
      } catch {}
    }
  };

  useEffect(() => {
    loadVault();
    const onMeta = () => loadVault();
    window.addEventListener('metadata-changed', onMeta);
    return () => window.removeEventListener('metadata-changed', onMeta);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultPath]);

  useEffect(() => {
    if (!switcherOpen) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (switcherRef.current?.contains(t)) return;
      if (categoryIconPickerRef.current?.contains(t)) return;
      setSwitcherOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSwitcherOpen(false);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', onKey);
    };
  }, [switcherOpen]);

  useEffect(() => {
    if (!settingsMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (settingsMenuRef.current?.contains(e.target as Node)) return;
      setSettingsMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [settingsMenuOpen]);

  useEffect(() => {
    if (!categoryIconPicker) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (categoryIconPickerRef.current?.contains(t)) return;
      const el = t as Element;
      if (el.closest?.('[data-category-icon-btn]')) return;
      setCategoryIconPicker(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCategoryIconPicker(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [categoryIconPicker]);

  const sanitizeDirName = (name: string) => {
    let trimmed = name.trim().replace(/[\\/:*?"<>|]/g, '-').replace(/[\x00-\x1f]/g, '');
    if (trimmed.length > 100) trimmed = trimmed.slice(0, 100);
    trimmed = trimmed.replace(/[. ]+$/, '');
    if (!trimmed || trimmed === '.' || trimmed === '..') return 'Category';
    return trimmed;
  };

  const selectCategory = (cat: Category) => {
    if (cat.mode === 'gallery') { onOpenGallery(cat); return; }
    if (cat.mode === 'abba') { onOpenAbba(cat); return; }
    if (cat.mode === 'notes') { onOpenNotes(cat); return; }
    if (cat.mode === 'entries') { onOpenEntries(cat); return; }
    onSelectCategory(cat);
  };

  const createCategory = async (mode: Category['mode']) => {
    setSwitcherOpen(false);
    const label =
      mode === 'journal' ? 'journal' :
      mode === 'gallery' ? 'gallery' :
      mode === 'entries' ? 'entries' :
      mode === 'abba' ? 'Abba (faith)' :
      mode.startsWith('plugin:') ? (pluginTypeFor(mode)?.label || 'plugin') : 'notes';
    const rawName = await promptAsync(`Name your new ${label} category:`);
    if (!rawName) return;

    const dirName = sanitizeDirName(rawName);
    const id = `cat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const icon =
      mode === 'journal' ? '📅' :
      mode === 'gallery' ? '🎨' :
      mode === 'entries' ? '📔' :
      mode === 'abba' ? '🙏' :
      mode.startsWith('plugin:') ? (pluginTypeFor(mode)?.icon || '🧩') : '🗒️';
    const cat: Category = { id, name: rawName.trim() || dirName, icon, mode, dirName };

    const folderPath = await join(vaultPath, dirName);
    const created = await ensureFolder(folderPath, `category "${cat.name}"`);
    if (!created) {
      await confirmAsync(`Could not create folder:\n\n${folderPath}`);
      return;
    }

    if (mode === 'journal') {
      const now = new Date();
      const yearStr = String(now.getFullYear());
      const monthStr = String(now.getMonth() + 1).padStart(2, '0');
      await ensureFolder(await join(folderPath, yearStr), `year "${yearStr}"`);
      await ensureFolder(await join(folderPath, yearStr, monthStr), `month "${monthStr}"`);
    }

    let latest: any = { categories: [], categoryOrder: [], folderMeta: {}, activeCategory: null };
    let readOk = false;
    try {
      const raw = await readTextFile(await join(vaultPath, '.vault_metadata.json'));
      latest = { ...latest, ...JSON.parse(raw) };
      readOk = true;
    } catch {}

    if (!readOk) {
      try {
        if (await exists(await join(vaultPath, '.vault_metadata.json'))) {
          await confirmAsync("Could not read the vault metadata. Please close any other apps that may have it open and try again.");
          return;
        }
      } catch {}
    }

    const currentCategories: Category[] = Array.isArray(latest.categories) ? latest.categories : [];
    const currentOrder: string[] = Array.isArray(latest.categoryOrder) ? latest.categoryOrder : [];

    await saveMetadata({
      ...latest,
      categories: [...currentCategories, cat],
      categoryOrder: [...currentOrder, id],
    });
    await loadVault();
    selectCategory(cat);
  };

  const renameCategory = async (cat: Category) => {
    if (!isEdit) return;
    const newName = await promptAsync('Rename category:', cat.name);
    if (!newName) return;

    const newDirName = sanitizeDirName(newName);
    const oldDirName = cat.dirName;

    // Only stop if BOTH the display name and the physical folder name are already correct.
    if (newName === cat.name && newDirName === oldDirName) return;

    // Physically rename the folder on the hard drive first
    if (oldDirName && oldDirName !== newDirName) {
      const oldPath = await join(vaultPath, oldDirName);
      const newPath = await join(vaultPath, newDirName);
      try {
        if (await exists(oldPath)) {
          await fsRename(oldPath, newPath);
        }
      } catch (e) {
        console.error("[vault] Could not rename category folder:", e);
        await confirmAsync("Could not rename the folder on your hard drive. It may be open in another program.");
        return; // Stop if we can't rename the folder
      }
    }

    await saveMetadata({
      ...metadata,
      categories: metadata.categories.map((c: Category) =>
      c.id === cat.id ? { ...c, name: newName.trim(), dirName: newDirName } : c
      ),
    });

    // Force the active views and editors to update their paths
    window.dispatchEvent(new CustomEvent("folder-renamed", {
      detail: { oldDir: oldDirName, newDir: newDirName }
    }));

    await loadVault();
  };

  const changeCategoryIcon = (cat: Category, x: number, y: number) => {
    if (!isEdit) return;
    if (categoryIconPicker?.categoryId === cat.id) {
      setCategoryIconPicker(null);
      return;
    }
    const W = 340;
    const H = 460;
    const left = Math.min(x, window.innerWidth - W - 12);
    const top = Math.min(y, window.innerHeight - H - 12);
    setCategoryIconPicker({
      categoryId: cat.id,
      categoryName: cat.name,
      top: Math.max(12, top),
      left: Math.max(12, left),
    });
  };

  const applyCategoryIcon = async (emoji: string) => {
    if (!isEdit) return;
    if (!categoryIconPicker) return;
    const cat = categories.find((c) => c.id === categoryIconPicker.categoryId);
    if (!cat) {
      setCategoryIconPicker(null);
      return;
    }

    // Optimistic update — flips the switcher button icon, the dropdown
    // row, and any active-category display immediately. The async
    // metadata write below will then bring the on-disk state in line.
    setCategories((prev) =>
      prev.map((c) => (c.id === cat.id ? { ...c, icon: emoji } : c))
    );

    // Read the freshest metadata before writing so a concurrent change
    // (rename, reorder, builtin self-heal) isn't clobbered by our copy.
    let latest: any = { ...metadata };
    try {
      const raw = await readTextFile(await join(vaultPath, '.vault_metadata.json'));
      latest = { ...latest, ...JSON.parse(raw) };
    } catch {}

    const latestCats: Category[] = Array.isArray(latest.categories)
      ? latest.categories
      : categories;

    await saveMetadata({
      ...latest,
      categories: latestCats.map((c: Category) =>
        c.id === cat.id ? { ...c, icon: emoji } : c
      ),
    });
    await loadVault();
    if (emoji === '') setCategoryIconPicker(null);
  };

  // The Daily Journal is a first-class concept in Selah: it's the category
  // the app auto-creates on a fresh vault, and it's what Home / Journal
  // views key off of. It must never be deletable, regardless of what the
  // metadata file says about `builtin` or `id` — both have been observed
  // to be missing after a metadata wipe + repair cycle.
  const isProtectedCategory = (cat: Category): boolean =>
    cat.id === "journal" ||
    (cat.builtin === true && cat.dirName === "Daily Journal");

  const deleteCategory = async (cat: Category) => {
    if (!isEdit) return;
    if (isProtectedCategory(cat)) return;
    const isRoot = !cat.dirName;
    if (isRoot) {
      const ok = await confirmAsync(`Remove "${cat.name}" from the sidebar?`);
      if (!ok) return;
    } else {
      const ok = await confirmAsync(`Move the entire "${cat.name}" folder to the trash?`);
      if (!ok) return;
      try {
        const dir = await join(vaultPath, cat.dirName);
        if (await exists(dir)) {
          notifyNoteDeleted(dir);
          await moveToTrash(dir);
        }
      } catch (e) { console.error('[vault] could not trash category:', e); }
    }
    const cleanedFolderMeta: FolderMetaMap = {};
    for (const k of Object.keys(folderMeta)) {
      if (!k.startsWith(cat.id + '/')) cleanedFolderMeta[k] = folderMeta[k];
    }
    setFolderMeta(cleanedFolderMeta);
    // Intentional deletion — bypass the shrink guard.
    setMetadata({
      ...metadata,
      categories: metadata.categories.filter((c: Category) => c.id !== cat.id),
      categoryOrder: (metadata.categoryOrder || []).filter((id: string) => id !== cat.id),
      folderMeta: cleanedFolderMeta,
    });
    try {
      await writeFileAtomic(
        await join(vaultPath, '.vault_metadata.json'),
        JSON.stringify({
          ...metadata,
          categories: metadata.categories.filter((c: Category) => c.id !== cat.id),
          categoryOrder: (metadata.categoryOrder || []).filter((id: string) => id !== cat.id),
          folderMeta: cleanedFolderMeta,
        }, null, 2),
        { allowShrink: true }
      );
      window.dispatchEvent(new Event('metadata-changed'));
    } catch (e) { console.error('[vault] metadata write failed:', e); }
    await loadVault();
  };

  const vaultName = vaultPath.split(/[/\\]/).pop() || 'Vault';

  return (
    <div className="h-full flex flex-col bg-[#161a1d] text-gray-200 select-none">
      {modal}

      <CleanupPanel
        open={cleanupOpen && cleanupOn}
        onClose={() => setCleanupOpen(false)}
        vaultPath={vaultPath}
        categories={categories}
      />

      {categoryIconPicker && isEdit && createPortal(
        <div
          ref={categoryIconPickerRef}
          className="fixed z-[500] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden"
          style={{ top: categoryIconPicker.top, left: categoryIconPicker.left }}
        >
          <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136]">
            <span className="text-xs text-gray-400 truncate">
              Icon for <span className="text-gray-200">{categoryIconPicker.categoryName}</span>
            </span>
            <button
              onClick={() => setCategoryIconPicker(null)}
              className="text-gray-500 hover:text-gray-300 p-0.5"
              title="Close"
            >
              <X size={12} />
            </button>
          </div>
          <EmojiPicker
            theme={Theme.DARK}
            emojiStyle={EmojiStyle.NATIVE}
            onEmojiClick={(d) => applyCategoryIcon(d.emoji)}
            width={320}
            height={360}
            previewConfig={{ showPreview: false }}
          />
          <button
            onClick={() => applyCategoryIcon('')}
            className="w-full text-left text-xs text-gray-500 hover:text-red-400 hover:bg-[#2a3136] px-3 py-2 border-t border-[#2a3136]"
          >
            Remove icon
          </button>
        </div>,
        document.body
      )}

      <div className="flex-shrink-0 border-b border-[#2a3136]">
        <div className="px-3 pt-3 pb-2 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onSwitchVault}
            title={vaultPath}
            className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer text-left"
          >
            <img
              src="/logo.png"
              alt="Selah"
              className="w-6 h-6 flex-shrink-0 select-none"
              draggable={false}
            />
            <div className="font-semibold text-xs text-gray-400 uppercase tracking-wider truncate hover:text-gray-200">
              {vaultName}
            </div>
          </button>
          <div className="flex items-center space-x-0.5 flex-shrink-0">
            <button
              onClick={onGoHome}
              className="text-gray-500 hover:text-gray-200 p-1 rounded hover:bg-[#1e2327] transition-colors"
              title="Home"
            >
              <Home size={13} />
            </button>
            {cleanupOn && (
              <button
                onClick={() => setCleanupOpen(true)}
                className="text-gray-500 hover:text-blue-300 p-1 rounded hover:bg-[#1e2327] transition-colors"
                title="Vault cleanup: find notes with photo problems"
              >
                <Sparkles size={13} />
              </button>
            )}

            <div className="relative" ref={settingsMenuRef}>
              <button
                onClick={() => setSettingsMenuOpen((o) => !o)}
                className={`p-1 rounded hover:bg-[#1e2327] transition-colors ${
                  settingsMenuOpen ? 'text-gray-200' : 'text-gray-500 hover:text-gray-200'
                }`}
                title="Settings"
              >
                <Settings size={13} />
              </button>
              {settingsMenuOpen && (
                <div data-menu className="absolute right-0 top-full mt-1 z-40 bg-[var(--c-bg-panel,#1e2327)] bg-opacity-100 backdrop-blur-none border border-[var(--c-border,#2a3136)] rounded-md shadow-xl py-1 w-44">
                  <button
                    onClick={() => {
                      setSettingsMenuOpen(false);
                      onOpenSettings();
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center gap-2"
                  >
                    <Sliders size={13} /> <span>Settings</span>
                  </button>
                  <button
                  onClick={() => {
                    setSettingsMenuOpen(false);
                    invoke('open_new_window', { vault: vaultPath }).catch((e) =>
                    console.error('[vault] open_new_window failed:', e)
                    );
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center gap-2 border-t border-[#2a3136]"
                  >
                  <ExternalLink size={13} /> <span>New window</span>
                  </button>
                  <button
                    onClick={() => {
                      setSettingsMenuOpen(false);
                      onSwitchVault();
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center gap-2 border-t border-[#2a3136]"
                  >
                    <LogOut size={13} /> <span>Switch vault</span>
                  </button>
                </div>
              )}
            </div>
            {onCollapse && (
              <button
                onClick={onCollapse}
                className="text-gray-500 hover:text-gray-200 p-1 rounded hover:bg-[#1e2327]"
                title="Collapse sidebar (Ctrl+B)"
              >
                <PanelLeftClose size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="px-2 pb-2 relative" ref={switcherRef}>
          <button
            onClick={() => setSwitcherOpen((o) => !o)}
            className="w-full flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-[#1e2327] transition-colors"
          >
            <div className="flex items-center space-x-2 truncate">
              <span className="text-base flex-shrink-0">{activeCategory?.icon || '📄'}</span>
              <span className="text-sm font-medium truncate">{activeCategory?.name || 'No category'}</span>
            </div>
            <ChevronDown
              size={13}
              className={`text-gray-500 transition-transform ${switcherOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {switcherOpen && (
            <div data-menu className="absolute left-2 right-2 top-full mt-1 z-40 bg-[var(--c-bg-panel,#1e2327)] bg-opacity-100 backdrop-blur-none border border-[var(--c-border,#2a3136)] rounded-md shadow-xl py-1">
              {categories.map((c) => {
                const isDragging = draggedCatId === c.id;
                const dropPos = dragOverCat?.id === c.id ? dragOverCat.position : null;
                return (
                <div
                  key={c.id}
                  draggable={isEdit}
                  onDragStart={(e) => {
                    if (!isEdit) return;
                    justDraggedRef.current = true;
                    setDraggedCatId(c.id);
                    try {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', c.id);
                    } catch {}
                  }}
                  onDragEnd={() => {
                    setDraggedCatId(null);
                    setDragOverCat(null);
                    setTimeout(() => { justDraggedRef.current = false; }, 60);
                  }}
                  onDragOver={(e) => {
                    if (!draggedCatId || draggedCatId === c.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'move';
                    const rect = e.currentTarget.getBoundingClientRect();
                    const position: 'before' | 'after' =
                      e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                    if (
                      !dragOverCat ||
                      dragOverCat.id !== c.id ||
                      dragOverCat.position !== position
                    ) {
                      setDragOverCat({ id: c.id, position });
                    }
                  }}
                  onDragLeave={(e) => {
                    const related = e.relatedTarget as Node | null;
                    if (related && (e.currentTarget as Node).contains(related)) return;
                    if (dragOverCat?.id === c.id) setDragOverCat(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const fromId = draggedCatId || e.dataTransfer.getData('text/plain');
                    if (!fromId || fromId === c.id) {
                      setDragOverCat(null);
                      setDraggedCatId(null);
                      return;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    const before = e.clientY < rect.top + rect.height / 2;
                    void reorderCategories(fromId, c.id, before);
                    setDragOverCat(null);
                    setDraggedCatId(null);
                  }}
                  className={`group/cat relative flex items-center justify-between pl-1 pr-3 py-1.5 text-sm hover:bg-[#2a3136] ${
                    isDragging ? 'opacity-40' : ''
                  } ${c.id === activeCategory?.id ? 'text-gray-100' : 'text-gray-300'}`}
                >
                  {dropPos === 'before' && (
                    <div className="absolute left-0 right-0 top-0 h-0.5 bg-blue-400 pointer-events-none z-10" />
                  )}
                  {dropPos === 'after' && (
                    <div className="absolute left-0 right-0 bottom-0 h-0.5 bg-blue-400 pointer-events-none z-10" />
                  )}
                  {isEdit && (
                    <GripVertical
                      size={11}
                      className={`flex-shrink-0 mr-0.5 cursor-grab active:cursor-grabbing transition-opacity ${
                        isDragging ? 'opacity-0' : 'opacity-40 group-hover/cat:opacity-80'
                      }`}
                    />
                  )}
                  <button
                    onClick={() => {
                      if (justDraggedRef.current) return;
                      setSwitcherOpen(false);
                      selectCategory(c);
                    }}
                    className="flex items-center space-x-2 truncate flex-grow text-left min-w-0"
                  >
                    <span>{c.icon}</span>
                    <span className="truncate">{c.name}</span>
                    {c.id === activeCategory?.id && (
                      <Check size={12} className="text-blue-400 flex-shrink-0" />
                    )}
                  </button>
                  {isEdit && (
                  <div className="flex items-center space-x-0.5 opacity-0 group-hover/cat:opacity-100 transition-opacity">
                  <button
                  onClick={(e) => { e.stopPropagation(); renameCategory(c); }}
                  className="text-gray-500 hover:text-gray-200 p-1"
                  title="Rename"
                  >
                  <Pencil size={11} />
                  </button>
                  <button
                  data-category-icon-btn
                  onClick={(e) => {
                    e.stopPropagation();
                    changeCategoryIcon(c, e.clientX, e.clientY);
                  }}
                  className={`p-1 ${
                    categoryIconPicker?.categoryId === c.id
                    ? 'text-blue-400 hover:text-blue-300'
                    : 'text-gray-500 hover:text-gray-200'
                  }`}
                  title="Change icon"
                  >
                  <Smile size={11} />
                  </button>
                  {!isProtectedCategory(c) && (
                    <button
                    onClick={(e) => { e.stopPropagation(); deleteCategory(c); }}
                    className="text-gray-500 hover:text-red-400 p-1"
                    title="Delete"
                    >
                    <Trash2 size={11} />
                    </button>
                  )}
                  </div>
                  )}
                </div>
              );
              })}
              {isEdit && (
              <div className="border-t border-[#2a3136] mt-1 pt-1">
                <div className="px-3 py-1 text-[10px] text-gray-500 uppercase tracking-wider">New category</div>
                <button onClick={() => createCategory('journal')} className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left">
                  <CalendarDays size={13} /> <span>Journal</span>
                </button>
                <button onClick={() => createCategory('notes')} className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left">
                  <NotebookText size={13} /> <span>Notes</span>
                </button>
                <button onClick={() => createCategory('gallery')} className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left">
                  <ImageIcon size={13} /> <span>Gallery</span>
                </button>
                <button onClick={() => createCategory('entries')} className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left">
                  <FileText size={13} /> <span>Entries</span>
                </button>
                <button onClick={() => createCategory('abba')} className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left">
                  <Church size={13} /> <span>Abba (faith)</span>
                </button>
                {plugins.categoryTypes.map((t) => (
                  <button
                    key={t.mode}
                    onClick={() => createCategory(t.mode as Category['mode'])}
                    title={t.description}
                    className="w-full flex items-center space-x-2 px-3 py-1.5 text-sm text-gray-300 hover:bg-[#2a3136] text-left"
                  >
                    <span className="w-[13px] text-center text-xs leading-none">{t.icon || '🧩'}</span>
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex-grow overflow-y-auto min-h-0">
        {activeCategory?.mode === 'journal' && (
          <JournalTree
            key={activeCategory.id}
            category={activeCategory}
            categoryDir={categoryDir}
            activeView={activeView}
            folderMeta={folderMeta}
            saveFolderMeta={saveFolderMeta}
            showExtensions={showExtensions}
            onOpenDay={onOpenJournalDay}
            onOpenMonth={onOpenJournalMonth}
            onOpenToday={onOpenJournalToday}
            onOpenTimeline={onOpenJournalTimeline}
            onOpenNote={onOpenNote}
            confirmAsync={confirmAsync}
            promptAsync={promptAsync}
          />
        )}
        {(activeCategory?.mode === 'entries' || (activeCategory?.mode?.startsWith('plugin:') && pluginTypeFor(activeCategory.mode)?.layout === 'entries')) && (
          <EntriesTree
            key={activeCategory.id}
            category={activeCategory}
            categoryDir={categoryDir}
            vaultPath={vaultPath}
            activeView={activeView}
            onOpenNote={onOpenNote}
            onOpenEntries={onOpenEntries}
            confirmAsync={confirmAsync}
            promptAsync={promptAsync}
          />
        )}
        {(activeCategory?.mode === 'notes' || (activeCategory?.mode?.startsWith('plugin:') && (!pluginTypeFor(activeCategory.mode)?.layout || pluginTypeFor(activeCategory.mode)?.layout === 'default'))) && (
          <NotesTree
            key={activeCategory.id}
            category={activeCategory}
            categoryDir={categoryDir}
            vaultPath={vaultPath}
            activeView={activeView}
            folderMeta={folderMeta}
            saveFolderMeta={saveFolderMeta}
            showExtensions={showExtensions}
            onOpenNote={onOpenNote}
            onOpenNotes={onOpenNotes}
            confirmAsync={confirmAsync}
            promptAsync={promptAsync}
          />
        )}

        {/* --- CUSTOM PLUGIN SIDEBAR TARGET --- */}
        {activeCategory?.mode?.startsWith('plugin:') && (
          <div id="plugin-sidebar-target" className="h-full w-full" />
        )}
      </div>
    </div>
  );
}

// ── notes tree ───────────────────────────────────────────────────────────────

type NoteEntry = {
  fileName: string;
  path: string;
  title: string;
  icon: string;
  color: string;
};

type FolderContents = {
  folders: string[];
  notes: NoteEntry[];
};

type NotesCtx =
  | { kind: 'note'; note: NoteEntry; x: number; y: number }
  | { kind: 'folder'; folderPath: string; folderName: string; x: number; y: number }
  | { kind: 'background'; folderPath: string; x: number; y: number }
  | null;

type NotesIconPickerState =
  | {
      kind: 'folder';
      folderKey: string;
      label: string;
      top: number;
      left: number;
    }
  | {
      kind: 'note';
      notePath: string;
      label: string;
      top: number;
      left: number;
    }
  | null;

function sortNotes(notes: NoteEntry[]): NoteEntry[] {
  return [...notes].sort((a, b) => a.title.localeCompare(b.title));
}



function NotesTree({
  category,
  categoryDir,
  vaultPath,
  activeView,
  folderMeta,
  saveFolderMeta,
  showExtensions,
  onOpenNote,
  onOpenNotes,
  confirmAsync,
  promptAsync,
}: {
  category: Category;
  categoryDir: (cat: Category) => Promise<string>;
  vaultPath: string;
  activeView: any;
  folderMeta: FolderMetaMap;
  saveFolderMeta: (patch: Record<string, any>) => Promise<void>;
  showExtensions: boolean;
  onOpenNote: (cat: Category, note: { path: string; name: string }) => void;
  onOpenNotes: (cat: Category) => void;
  confirmAsync: (msg: string) => Promise<boolean>;
  promptAsync: (msg: string, defaultValue?: string) => Promise<string | null>;
}) {
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [root, setRoot] = useState<FolderContents | null>(null);
  const [children, setChildren] = useState<Record<string, FolderContents>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [ctx, setCtx] = useState<NotesCtx>(null);
  const [dragNote, setDragNote] = useState<NoteEntry | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const [iconPicker, setIconPicker] = useState<NotesIconPickerState>(null);
  const iconPickerRef = useRef<HTMLDivElement>(null);

  const [tagPickerNote, setTagPickerNote] = useState<{
    path: string;
    title: string;
    tags: string[];
  } | null>(null);
  const [vaultTags, setVaultTags] = useState<string[]>([]);



  const expandedRef = useRef<Record<string, boolean>>({});
  const rootPathRef = useRef<string | null>(null);
  useEffect(() => { rootPathRef.current = rootPath; }, [rootPath]);

  const justDroppedRef = useRef(false);

  useEffect(() => {
    if (!vaultPath) return;
    let cancelled = false;
    scanAllVaultTags(vaultPath).then((list) => {
      if (!cancelled) setVaultTags(list);
    });
    return () => { cancelled = true; };
  }, [vaultPath]);



  const folderKeyFor = (absPath: string): string => {
    const rp = rootPathRef.current;
    if (!rp) {
      const parts = absPath.replace(/\\/g, '/').split('/').filter(Boolean);
      return makeFolderKey(category.id, ...parts.slice(-2));
    }
    const norm = absPath.replace(/\\/g, '/');
    const rootNorm = rp.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!norm.startsWith(rootNorm)) return makeFolderKey(category.id, absPath);
    const rel = norm.slice(rootNorm.length).replace(/^\/+/, '');
    const parts = rel.split('/').filter(Boolean);
    return makeFolderKey(category.id, ...parts);
  };

  const loadFolder = async (absPath: string): Promise<FolderContents> => {
    const entries = await readDir(absPath);
    const folders: string[] = [];
    const notes: NoteEntry[] = [];
    for (const e of entries) {
      if (!e.name || e.name.startsWith('.') || e.name === 'assets' || e.name === '_attachments') continue;
      if (e.isDirectory) { folders.push(e.name); continue; }
      if (!e.name.endsWith('.selah')) continue;

      const full = await join(absPath, e.name);
      const meta = await readNoteMeta(full);
      const base = e.name.replace(/\.selah$/i, '');

      notes.push({
        fileName: e.name,
        path: full,
        title: meta.title || base,
        icon: meta.icon,
        color: meta.color,
      });
    }
    folders.sort((a, b) => a.localeCompare(b));
    notes.sort((a, b) => a.title.localeCompare(b.title));
    return { folders, notes };
  };

  const reload = async (extra: string[] = []) => {
    const dir = await categoryDir(category);
    await ensureFolder(dir, `notes "${category.name}"`);

    let rootContents: FolderContents;
    try { rootContents = await loadFolder(dir); }
    catch { rootContents = { folders: [], notes: [] }; }

    const toRefresh = new Set<string>();
    for (const k of Object.keys(expandedRef.current)) {
      if (expandedRef.current[k]) toRefresh.add(k);
    }
    for (const p of extra) toRefresh.add(p);

    const loaded: Record<string, FolderContents> = {};
    for (const k of toRefresh) {
      try { loaded[k] = await loadFolder(k); } catch {}
    }

    setRootPath(dir);
    setRoot(rootContents);
    setChildren((prev) => {
      const merged: Record<string, FolderContents> = {};
      for (const k of Object.keys(prev)) {
        if (expandedRef.current[k]) merged[k] = prev[k];
      }
      for (const k of Object.keys(loaded)) merged[k] = loaded[k];
      return merged;
    });
  };

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id]);

  useEffect(() => {
    const onFolderChanged = (e: Event) => {
      const p = (e as CustomEvent).detail?.path?.replace(/\\/g, '/');
      if (!p) return;
      if (category.dirName && !p.includes(category.dirName)) return;
      reload();
    };
    const onFileChanged = (e: Event) => {
      const p = (e as CustomEvent).detail?.path?.replace(/\\/g, '/');
      if (!p) return;
      if (category.dirName && !p.includes(category.dirName)) return;
      reload();
    };
    window.addEventListener('folder-changed', onFolderChanged);
    window.addEventListener('file-changed', onFileChanged);
    return () => {
      window.removeEventListener('folder-changed', onFolderChanged);
      window.removeEventListener('file-changed', onFileChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id, category.dirName]);

  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [ctx]);

  useEffect(() => {
    if (!iconPicker) return;
    const onDown = (e: MouseEvent) => {
      if (iconPickerRef.current?.contains(e.target as Node)) return;
      setIconPicker(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIconPicker(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [iconPicker]);

  const expandFolder = (absPath: string) => {
    if (expandedRef.current[absPath]) return;
    const updated = { ...expandedRef.current, [absPath]: true };
    expandedRef.current = updated;
    setExpanded(updated);
  };

  const toggleFolder = async (absPath: string) => {
    if (justDroppedRef.current) return;
    const isOpen = !!expandedRef.current[absPath];
    const next = !isOpen;
    const updated = { ...expandedRef.current, [absPath]: next };
    expandedRef.current = updated;
    setExpanded(updated);

    if (next && !children[absPath]) {
      try {
        const contents = await loadFolder(absPath);
        setChildren((p) => ({ ...p, [absPath]: contents }));
      } catch (e) { console.error('[notes-tree] load child failed:', e); }
    }
  };

  const createNote = async (folderPath: string) => {
    try {
      await ensureFolder(folderPath, 'notes folder');
      const existing = new Set<string>();
      if (folderPath === rootPathRef.current && root) {
        for (const n of root.notes) existing.add(n.fileName);
      } else if (children[folderPath]) {
        for (const n of children[folderPath].notes) existing.add(n.fileName);
      }
      let i = 1;
      let fileName = `Untitled-${i}.selah`;

      while (existing.has(fileName)) { i++; fileName = `Untitled-${i}.selah`; }

      const full = await join(folderPath, fileName);
      const now = new Date().toISOString();
      await writeTextFile(full, `---\ncreated: ${now}\nmodified: ${now}\n---\n\n${await getDefaultTemplateBody(folderPath)}`);
      if (folderPath !== rootPathRef.current) expandFolder(folderPath);
      await reload(folderPath !== rootPathRef.current ? [folderPath] : []);
      onOpenNote(category, { path: full, name: fileName });
    } catch (e) { console.error('[notes-tree] create failed:', e); }
  };

  const createFolder = async (parentPath: string) => {
    const raw = await promptAsync('New folder name:');
    if (!raw) return;
    const name = raw.trim().replace(/[\\/:*?"<>|]/g, '-');
    if (!name) return;
    try {
      const full = await join(parentPath, name);
      await ensureFolder(full, `folder "${name}"`);
      if (parentPath !== rootPathRef.current) expandFolder(parentPath);
      await reload(parentPath !== rootPathRef.current ? [parentPath] : []);
      window.dispatchEvent(
        new CustomEvent('folder-changed', { detail: { path: parentPath } })
      );
    } catch (e) { console.error('[notes-tree] create folder failed:', e); }
  };

  const renameFolder = async (folderPath: string, folderName: string) => {
    const raw = await promptAsync('Rename folder:', folderName);
    if (!raw || raw === folderName) return;
    const safe = raw.trim().replace(/[\\/:*?"<>|]/g, '-');
    if (!safe || safe === folderName) return;
    const parent = parentDirOf(folderPath);
    const dest = await join(parent, safe);
    try {
      await fsRename(folderPath, dest);
      const n = { ...expandedRef.current };
      delete n[folderPath];
      expandedRef.current = n;
      setExpanded(n);
      setChildren((p) => { const x = { ...p }; delete x[folderPath]; return x; });
      await reload(parent !== rootPathRef.current ? [parent] : []);
    } catch (e) { console.error('[notes-tree] rename folder failed:', e); }
  };

  const deleteFolder = async (folderPath: string, folderName: string) => {
    const ok = await confirmAsync(`Move the folder "${folderName}" and everything inside it to the trash?`);
    if (!ok) return;
    try {
      await moveToTrash(folderPath);
      window.dispatchEvent(new CustomEvent('file-changed', { detail: { path: folderPath } }));
      notifyNoteDeleted(folderPath);
      const n = { ...expandedRef.current };
      delete n[folderPath];
      expandedRef.current = n;
      setExpanded(n);
      setChildren((p) => { const x = { ...p }; delete x[folderPath]; return x; });
      const prefix = folderKeyFor(folderPath) + '/';
      const cleanedMeta: FolderMetaMap = {};
      for (const k of Object.keys(folderMeta)) {
        if (k !== folderKeyFor(folderPath) && !k.startsWith(prefix)) cleanedMeta[k] = folderMeta[k];
      }
      if (Object.keys(cleanedMeta).length !== Object.keys(folderMeta).length) {
        await saveFolderMeta(cleanedMeta as any);
      }
      const parent = parentDirOf(folderPath);
      await reload(parent !== rootPathRef.current ? [parent] : []);
    } catch (e) { console.error('[notes-tree] delete folder failed:', e); }
  };

  const deleteNote = async (note: NoteEntry) => {
    const ok = await confirmAsync(
      `Move "${note.title}" to the trash?\n\nIts photos, audio, and attachments will be deleted with it.`
    );
    if (!ok) return;
    try {
      const { noteTrashed } = await trashNoteWithAssets(note.path);
      if (!noteTrashed) {
        await confirmAsync('Could not delete the file. It might be locked by another app.');
        return;
      }
      // Tell all open views to refresh
      window.dispatchEvent(new CustomEvent('file-changed', { detail: { path: note.path } }));
      notifyNoteDeleted(note.path);
      await reload();
    } catch (e) { console.error('[notes-tree] delete failed:', e); }
  };

  const renameNote = async (note: NoteEntry) => {
    const next = await promptAsync('Rename note:', note.title);
    if (!next || next === note.title) return;
    try {
      const raw = await readTextFile(note.path);
      const { frontmatter, body } = parseNoteFile(raw);
      const fm = { ...frontmatter, title: next.trim(), modified: new Date().toISOString() };
      await writeFileAtomic(note.path, serializeNoteFile(fm, body));
      await reload();
      window.dispatchEvent(new CustomEvent('note-frontmatter-changed', { detail: { path: note.path } }));
    } catch (e) { console.error('[notes-tree] rename failed:', e); }
  };

  const openNoteTagPicker = async (note: NoteEntry) => {
    setCtx(null);
    let tags: string[] = [];
    try {
      const raw = await readTextFile(note.path);
      const { frontmatter } = parseNoteFile(raw);
      if (Array.isArray(frontmatter.tags)) {
        tags = (frontmatter.tags as any[]).filter(
          (t): t is string => typeof t === 'string' && t.length > 0
        );
      }
    } catch {}
    setTagPickerNote({ path: note.path, title: note.title, tags });
  };

  const commitNoteTags = async (next: string[]) => {
    if (!tagPickerNote) return;
    await writeNoteMeta(tagPickerNote.path, { tags: next as any });
    await reload();
    window.dispatchEvent(
      new CustomEvent('file-changed', { detail: { path: tagPickerNote.path } })
    );
    window.dispatchEvent(
      new CustomEvent('note-frontmatter-changed', { detail: { path: tagPickerNote.path } })
    );
    invalidateTagCache();
    if (vaultPath) {
      scanAllVaultTags(vaultPath, true).then(setVaultTags);
    }
  };

  const openFolderIconPicker = (
    folderPath: string,
    folderName: string,
    x: number,
    y: number
  ) => {
    const key = folderKeyFor(folderPath);
    const W = 340;
    const H = 460;
    const left = Math.min(x, window.innerWidth - W - 12);
    const top = Math.min(y, window.innerHeight - H - 12);
    setIconPicker({
      kind: 'folder',
      folderKey: key,
      label: folderName,
      top: Math.max(12, top),
      left: Math.max(12, left),
    });
    setCtx(null);
  };

  const openNoteIconPicker = (
    note: NoteEntry,
    x: number,
    y: number
  ) => {
    const W = 340;
    const H = 460;
    const left = Math.min(x, window.innerWidth - W - 12);
    const top = Math.min(y, window.innerHeight - H - 12);
    setIconPicker({
      kind: 'note',
      notePath: note.path,
      label: note.title,
      top: Math.max(12, top),
      left: Math.max(12, left),
    });
    setCtx(null);
  };

  const applyIcon = async (emoji: string) => {
    if (!iconPicker) return;
    if (iconPicker.kind === 'folder') {
      const prev = folderMeta[iconPicker.folderKey] || {};
      await saveFolderMeta({
        [iconPicker.folderKey]: { ...prev, icon: emoji },
      });
    } else {
      await writeNoteMeta(iconPicker.notePath, { icon: emoji });
      await reload();
      window.dispatchEvent(
        new CustomEvent('note-frontmatter-changed', { detail: { path: iconPicker.notePath } })
      );
    }
    if (emoji === '') setIconPicker(null);
  };

  const handleDrop = async (folderPath: string) => {
    justDroppedRef.current = true;
    setDropTarget(null);
    const dragged = dragNote;
    setDragNote(null);
    if (!dragged) {
      justDroppedRef.current = false;
      return;
    }

    const currentDir = parentDirOf(dragged.path);
    if (currentDir === folderPath) {
      justDroppedRef.current = false;
      return;
    }

    const dest = await join(folderPath, dragged.fileName);
    try {
      if (await exists(dest)) {
        const ok = await confirmAsync(`A note called "${dragged.fileName}" already exists there. Move the existing file to the trash and replace it?`);
        if (!ok) {
          justDroppedRef.current = false;
          return;
        }
        try { await moveToTrash(dest); } catch (e) {
          console.warn('[notes-tree] could not trash overwrite target:', e);
        }
      }
      await fsRename(dragged.path, dest);

      const updatedExpanded: Record<string, boolean> = { ...expandedRef.current };
      const foldersToLoad: string[] = [];
      if (folderPath !== rootPathRef.current) {
        updatedExpanded[folderPath] = true;
        foldersToLoad.push(folderPath);
        let p = parentDirOf(folderPath);
        while (p && p.length > (rootPathRef.current?.length ?? 0)) {
          if (p !== rootPathRef.current) {
            updatedExpanded[p] = true;
            foldersToLoad.push(p);
          }
          const nx = parentDirOf(p);
          if (nx === p) break;
          p = nx;
        }
      }
      expandedRef.current = updatedExpanded;
      setExpanded(updatedExpanded);

      const loadedMap: Record<string, FolderContents> = {};
      for (const p of foldersToLoad) {
        try { loadedMap[p] = await loadFolder(p); } catch {}
      }

      const destContents = loadedMap[folderPath] ?? { folders: [], notes: [] };
      const alreadyThere = destContents.notes.some((n) => n.fileName === dragged.fileName);
      const destNotes = alreadyThere
        ? destContents.notes
        : sortNotes([
            ...destContents.notes,
            {
              fileName: dragged.fileName,
              path: dest,
              title: dragged.title,
              icon: dragged.icon,
              color: dragged.color,
            },
          ]);
      loadedMap[folderPath] = { folders: destContents.folders, notes: destNotes };

      setChildren((prev) => {
        const next: Record<string, FolderContents> = { ...prev };
        for (const [k, v] of Object.entries(loadedMap)) {
          next[k] = v;
        }
        if (currentDir && next[currentDir]) {
          next[currentDir] = {
            folders: next[currentDir].folders,
            notes: next[currentDir].notes.filter((n) => n.fileName !== dragged.fileName),
          };
        }
        return next;
      });

      if (currentDir === rootPathRef.current) {
        setRoot((prev) =>
          prev
            ? { ...prev, notes: prev.notes.filter((n) => n.fileName !== dragged.fileName) }
            : prev
        );
      }

      const extras: string[] = [];
      if (folderPath !== rootPathRef.current) extras.push(folderPath);
      if (currentDir && currentDir !== rootPathRef.current) extras.push(currentDir);
      await reload(extras);

      setChildren((prev) => {
        const cached = prev[folderPath];
        if (!cached) return prev;
        if (cached.notes.some((n) => n.fileName === dragged.fileName)) return prev;
        return {
          ...prev,
          [folderPath]: {
            folders: cached.folders,
            notes: sortNotes([
              ...cached.notes,
              {
                fileName: dragged.fileName,
                path: dest,
                title: dragged.title,
                icon: dragged.icon,
                color: dragged.color,
              },
            ]),
          },
        };
      });

      window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: folderPath } }));
      window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: currentDir } }));
    } catch (e) {
      console.error('[notes-tree] move failed:', e);
    } finally {
      setTimeout(() => { justDroppedRef.current = false; }, 0);
    }
  };

  const isActive = (note: NoteEntry) => {
    if (activeView?.kind !== 'note') return false;
    const a = (activeView.path || '').replace(/\\/g, '/');
    const b = note.path.replace(/\\/g, '/');
    return a === b;
  };

  const renderNote = (note: NoteEntry, depth: number) => {
    const active = isActive(note);
    const { ext } = splitFilename(note.fileName);
    const colorText =
      note.color && note.color !== 'default'
        ? FOLDER_COLORS[note.color]?.text || ''
        : '';
    const rainbow = isRainbowColor(note.color);
    const isDragging = dragNote?.path === note.path;
    return (
      <div
        key={note.path}
        draggable
        onDragStart={(e) => {
          e.stopPropagation();
          setDragNote(note);
          try {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', note.fileName);
          } catch {}
        }}
        onDragEnd={() => { setDragNote(null); setDropTarget(null); }}
        onClick={() => onOpenNote(category, { path: note.path, name: note.fileName })}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setCtx({ kind: 'note', note, x: e.clientX, y: e.clientY });
        }}
        className={`py-1.5 pr-2 rounded cursor-grab active:cursor-grabbing text-sm flex items-center space-x-2 ${
          active ? 'bg-[#2a3136]' : 'hover:bg-[#1e2327]'
        } ${isDragging ? 'opacity-40' : ''}`}
        style={{
          color: rainbow
            ? undefined
            : active
              ? colorText || 'var(--c-text-strong)'
              : colorText || undefined,
          paddingLeft: `${8 + depth * 12 + 14}px`,
        }}
        title={note.fileName}
      >
        <span className="flex-shrink-0 text-sm leading-none">{note.icon || '📄'}</span>
        <span className={`truncate flex-1 ${rainbow ? 'folder-rainbow-text' : ''}`}>
          {note.title}
        </span>
        {showExtensions && ext && (
          <span className="flex-shrink-0 text-[9px] uppercase tracking-wider leading-none px-1 py-0.5 rounded border border-[#30363d] bg-[#1a1e21] text-gray-500">
            {ext}
          </span>
        )}
      </div>
    );
  };

  const renderFolder = (folderPath: string, folderName: string, depth: number) => {
    const isOpen = !!expanded[folderPath];
    const contents = children[folderPath];
    const isDrop = dropTarget === folderPath;
    const isDraggingAny = !!dragNote;
    const fKey = folderKeyFor(folderPath);
    const customIcon = folderMeta[fKey]?.icon;

    return (
      <div key={folderPath}>
        <div
          onClick={() => toggleFolder(folderPath)}
          onDragEnter={(e) => {
            if (!dragNote) return;
            e.preventDefault();
            e.stopPropagation();
            setDropTarget(folderPath);
          }}
          onDragOver={(e) => {
            if (!dragNote) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dropTarget !== folderPath) setDropTarget(folderPath);
          }}
          onDragLeave={(e) => {
            const related = e.relatedTarget as Node | null;
            if (related && (e.currentTarget as Node).contains(related)) return;
            if (dropTarget === folderPath) setDropTarget(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleDrop(folderPath);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setCtx({ kind: 'folder', folderPath, folderName, x: e.clientX, y: e.clientY });
          }}
          className={`py-1.5 pr-2 rounded cursor-pointer text-sm flex items-center space-x-1.5 transition-colors ${
            isDrop
              ? 'bg-blue-500/30 ring-2 ring-blue-400 shadow-[0_0_12px_rgba(96,165,250,0.5)]'
              : isDraggingAny
                ? 'ring-1 ring-blue-500/30 hover:bg-[#1e2327]'
                : 'hover:bg-[#1e2327]'
          }`}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
        >
          {isOpen
            ? <ChevronDown size={11} className="text-gray-500 flex-shrink-0" />
            : <ChevronRight size={11} className="text-gray-500 flex-shrink-0" />}
          {customIcon ? (
            <span className="flex-shrink-0 text-sm leading-none">{customIcon}</span>
          ) : isOpen
            ? <FolderOpen size={13} className={isDrop ? 'text-blue-300 flex-shrink-0' : 'text-amber-400 flex-shrink-0'} />
            : <Folder size={13} className={isDrop ? 'text-blue-300 flex-shrink-0' : 'text-amber-400/70 flex-shrink-0'} />}
          <span className={`truncate flex-1 ${isDrop ? 'text-blue-100 font-medium' : 'text-gray-200'}`}>
            {folderName}
          </span>
          {contents && !isDrop && (
            <span className="text-[10px] text-gray-600 flex-shrink-0">
              {contents.folders.length + contents.notes.length}
            </span>
          )}
          {isDrop && (
            <span className="text-[10px] text-blue-200 flex-shrink-0 font-medium">
              Drop here
            </span>
          )}
        </div>

        {isOpen && contents && (
          <div>
            {contents.folders.map((f) => {
              const childPath = `${folderPath}/${f}`.replace(/\/+/g, '/');
              return renderFolder(childPath, f, depth + 1);
            })}
            {contents.notes.map((n) => renderNote(n, depth + 1))}
            {contents.folders.length === 0 && contents.notes.length === 0 && (
              <div
                className="py-1 text-xs text-gray-600 italic"
                style={{ paddingLeft: `${8 + (depth + 1) * 12 + 14}px` }}
              >
                Empty folder
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="p-2 min-h-full"
      onContextMenu={(e) => {
        if (!rootPath) return;
        e.preventDefault();
        setCtx({ kind: 'background', folderPath: rootPath, x: e.clientX, y: e.clientY });
      }}
      onDragOver={(e) => {
        if (!dragNote || !rootPath) return;
        e.preventDefault();
        setDropTarget(rootPath);
      }}
      onDragLeave={(e) => {
        const related = e.relatedTarget as Node | null;
        if (related && (e.currentTarget as Node).contains(related)) return;
        if (dropTarget === rootPath) setDropTarget(null);
      }}
      onDrop={(e) => {
        if (!rootPath) return;
        e.preventDefault();
        handleDrop(rootPath);
      }}
    >
      {tagPickerNote && (
        <TagPickerModal
          noteTitle={tagPickerNote.title}
          initialTags={tagPickerNote.tags}
          allTags={vaultTags}
          onCommit={commitNoteTags}
          onClose={() => setTagPickerNote(null)}
        />
      )}

      {ctx && (
        <div
          data-menu className="fixed z-50 bg-[var(--c-bg-panel,#1e2327)] bg-opacity-100 backdrop-blur-none border border-[var(--c-border,#2a3136)] rounded shadow-xl py-1 w-60"
          ref={(el) => flipIntoView(el, ctx.y)} style={{ top: ctx.y, left: ctx.x }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctx.kind === 'background' && (
            <>
              <button
                onClick={() => { const p = ctx.folderPath; setCtx(null); createFolder(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
              >
                <FolderPlus size={13} /> <span>New folder</span>
              </button>
              <button
                onClick={() => { const p = ctx.folderPath; setCtx(null); createNote(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-t border-[#2a3136]"
              >
                <Plus size={13} /> <span>New note</span>
              </button>
            </>
          )}

          {ctx.kind === 'folder' && (
            <>
              <button
                onClick={() => { const p = ctx.folderPath; setCtx(null); createNote(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
              >
                <Plus size={13} /> <span>New note inside</span>
              </button>
              <button
                onClick={() => { const p = ctx.folderPath; setCtx(null); createFolder(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <FolderPlus size={13} /> <span>New folder</span>
              </button>
              <button
                onClick={() => {
                  const p = ctx.folderPath;
                  const n = ctx.folderName;
                  const x = ctx.x;
                  const y = ctx.y;
                  openFolderIconPicker(p, n, x, y);
                }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button
                onClick={() => { const p = ctx.folderPath; const n = ctx.folderName; setCtx(null); renameFolder(p, n); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
              >
                <Pencil size={13} /> <span>Rename folder</span>
              </button>
              <button
                onClick={async () => { const p = ctx.folderPath; const n = ctx.folderName; setCtx(null); await runExport(await collectSelah(p), n, confirmAsync); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
              >
                <Download size={13} /> <span>Export folder…</span>
              </button>
              <button
                onClick={() => { const p = ctx.folderPath; const n = ctx.folderName; setCtx(null); deleteFolder(p, n); }}
                className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2 border-t border-[#2a3136]"
              >
                <Trash2 size={13} /> <span>Move folder to trash</span>
              </button>
            </>
          )}

          {ctx.kind === 'note' && (
            <>
              <button
                onClick={() => { const n = ctx.note; setCtx(null); onOpenNote(category, { path: n.path, name: n.fileName }); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <FileText size={13} /> <span>Open</span>
              </button>
              <button onClick={() => { const n = ctx.note; setCtx(null); renameNote(n); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
                <Pencil size={13} /> <span>Rename</span>
              </button>
              <button
                onClick={() => {
                  const n = ctx.note;
                  const x = ctx.x;
                  const y = ctx.y;
                  openNoteIconPicker(n, x, y);
                }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
              >
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button onClick={() => { const n = ctx.note; void openNoteTagPicker(n); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Tag size={13} /> <span>Edit tags…</span>
              </button>
              <button
                onClick={() => { const p = parentDirOf(ctx.note.path); setCtx(null); createFolder(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <FolderPlus size={13} /> <span>New folder here</span>
              </button>
              <button
                onClick={() => { const p = parentDirOf(ctx.note.path); setCtx(null); createNote(p); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <Plus size={13} /> <span>New note here</span>
              </button>
              <button
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('export-note-request', { detail: { path: ctx.note.path } }));
                  setCtx(null);
                }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <FileText size={13} /> <span>Export note…</span>
              </button>
              <button onClick={async () => { const n = ctx.note; setCtx(null); await runExport([n.path], n.title, confirmAsync); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Download size={13} /> <span>Export note…</span>
              </button>
              <button onClick={() => { const n = ctx.note; setCtx(null); deleteNote(n); }} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
                <Trash2 size={13} /> <span>Move to trash</span>
              </button>
            </>
          )}
        </div>
      )}

      {iconPicker && createPortal(
        <div
          ref={iconPickerRef}
          className="fixed z-[100] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden"
          style={{ top: iconPicker.top, left: iconPicker.left }}
        >
          <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136]">
            <span className="text-xs text-gray-400 truncate">
              Icon for <span className="text-gray-200">{iconPicker.label}</span>
            </span>
            <button
              onClick={() => setIconPicker(null)}
              className="text-gray-500 hover:text-gray-300 p-0.5"
            >
              <X size={12} />
            </button>
          </div>
          <EmojiPicker
            theme={Theme.DARK}
            emojiStyle={EmojiStyle.NATIVE}
            onEmojiClick={(d) => applyIcon(d.emoji)}
            width={320}
            height={360}
            previewConfig={{ showPreview: false }}
          />
          <button
            onClick={() => applyIcon('')}
            className="w-full text-left text-xs text-gray-500 hover:text-red-400 hover:bg-[#2a3136] px-3 py-2 border-t border-[#2a3136]"
          >
            Remove icon
          </button>
        </div>,
        document.body
      )}

      <div className="flex items-center justify-between px-1 py-1 mb-1 gap-1">
        <button
          onClick={() => onOpenNotes(category)}
          className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs whitespace-nowrap transition-colors ${
            activeView?.kind === 'notes'
              ? 'bg-[#1e2327] text-gray-100'
              : 'text-gray-400 hover:text-gray-100 hover:bg-[#1e2327]'
          }`}
          title="All Notes overview"
        >
          <FileText size={12} />
          <span>All Notes</span>
        </button>
        <div className="flex items-center gap-0.5 flex-shrink-0">
          {rootPath && (
            <button
              onClick={() => createFolder(rootPath)}
              className="p-1.5 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors"
              title="New folder"
            >
              <FolderPlus size={14} />
            </button>
          )}
          {rootPath && (
            <button
              onClick={() => createNote(rootPath)}
              className="p-1.5 rounded text-gray-400 hover:text-gray-100 hover:bg-[#1e2327] transition-colors"
              title="New note"
            >
              <Plus size={14} />
            </button>
          )}
        </div>
      </div>

      {root === null && <div className="px-3 py-2 text-xs text-gray-600">Loading…</div>}

      {root && root.folders.length === 0 && root.notes.length === 0 && (
        <div className="px-3 py-6 text-center">
          <p className="text-xs text-gray-600 mb-3">No notes yet.</p>
          <div className="flex items-center justify-center gap-2">
            <button
              onClick={() => createFolder(rootPath!)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#1e2327] hover:bg-[#2a3136] border border-[#30363d] rounded text-gray-200 whitespace-nowrap"
            >
              <FolderPlus size={12} /> <span>Folder</span>
            </button>
            <button
              onClick={() => createNote(rootPath!)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded whitespace-nowrap"
            >
              <Plus size={12} /> <span>Note</span>
            </button>
          </div>
          <p className="text-[10px] text-gray-600 mt-3">
            Or right-click anywhere in this panel.
          </p>
        </div>
      )}

      {root && (root.folders.length > 0 || root.notes.length > 0) && (
        <>
          {root.folders.map((f) => {
            const childPath = `${rootPath}/${f}`.replace(/\/+/g, '/');
            return renderFolder(childPath, f, 0);
          })}
          {root.notes.map((n) => renderNote(n, 0))}
        </>
      )}
    </div>
  );
}

// ── journal tree ─────────────────────────────────────────────────────────────

type Day = { day: number; file: string; icon: string; color: string };

type Ctx =
  | { kind: 'day'; year: string; month: string; day: number; file: string; x: number; y: number }
  | { kind: 'month'; year: string; month: string; x: number; y: number }
  | { kind: 'year'; year: string; x: number; y: number }
  | { kind: 'yearNote'; year: string; x: number; y: number }
  | { kind: 'background'; x: number; y: number }
  | null;

type PickerState = {
  kind: 'icon' | 'color';
  folderKey?: string;
  notePath?: string;
  label: string;
  top: number;
  left: number;
} | null;

function JournalTree({
  category,
  categoryDir,
  activeView,
  folderMeta,
  saveFolderMeta,
  showExtensions,
  onOpenDay,
  onOpenMonth,
  onOpenToday,
  onOpenTimeline,
  onOpenNote,
  confirmAsync,
  promptAsync,
}: {
  category: Category;
  categoryDir: (cat: Category) => Promise<string>;
  activeView: any;
  folderMeta: FolderMetaMap;
  saveFolderMeta: (patch: Record<string, any>) => Promise<void>;
  showExtensions: boolean;
  onOpenDay: (cat: Category, year: number, month: number, day: number) => void;
  onOpenMonth: (cat: Category, year: number, month: number) => void;
  onOpenToday: (cat: Category) => void;
  onOpenTimeline: (cat: Category) => void;
  onOpenNote: (cat: Category, note: { path: string; name: string }) => void;
  confirmAsync: (msg: string) => Promise<boolean>;
  promptAsync: (msg: string, defaultValue?: string) => Promise<string | null>;
}) {
  const [years, setYears] = useState<string[] | null>(null);
  const [expandedYears, setExpandedYears] = useState<Record<string, boolean>>({});
  const [months, setMonths] = useState<Record<string, string[]>>({});
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [days, setDays] = useState<Record<string, Day[]>>({});
  const [yearNotes, setYearNotes] = useState<Record<string, { icon: string; color: string } | null>>({});
  const [monthNotes, setMonthNotes] = useState<Record<string, boolean>>({});
  const [ctx, setCtx] = useState<Ctx>(null);
  const [picker, setPicker] = useState<PickerState>(null);
  const [currentDate, setCurrentDate] = useState<{ year: number; month: number; day: number } | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);

  const expandedYearsRef = useRef(expandedYears);
  const expandedMonthsRef = useRef(expandedMonths);
  useEffect(() => { expandedYearsRef.current = expandedYears; }, [expandedYears]);
  useEffect(() => { expandedMonthsRef.current = expandedMonths; }, [expandedMonths]);

  useEffect(() => {
    if (!picker) return;
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current?.contains(e.target as Node)) return;
      setPicker(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPicker(null); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [picker]);

  const monthLabel = (m: string) =>
    new Date(2000, Number(m) - 1, 1).toLocaleString('default', { month: 'long' });

  const yearKey = (y: string) => makeFolderKey(category.id, y);
  const monthKey = (y: string, m: string) => makeFolderKey(category.id, y, m);

  const dayFilePath = async (year: string, month: string, file: string) => {
    const dir = await categoryDir(category);
    return join(dir, year, month, file);
  };

  const yearNotePath = async (year: string) => {
    const dir = await categoryDir(category);
    return join(dir, year, `_${year}-Year.selah`);
  };

  const readYears = async () => {
    const dir = await categoryDir(category);
    try {
      if (!(await exists(dir))) return [];
      const entries = await readDir(dir);
      const ys = entries.filter((e) => e.isDirectory && /^\d{4}$/.test(e.name)).map((e) => e.name).sort((a, b) => Number(b) - Number(a));
      const status: Record<string, { icon: string; color: string } | null> = {};
      for (const y of ys) {
        const candidates = [await join(dir, y, `_${y}-Year.selah`), await join(dir, y, `_${y}-Year.md`)];

        let found: string | null = null;
        for (const p of candidates) {
          try { if (await exists(p)) { found = p; break; } } catch {}
        }
        status[y] = found ? await readNoteMeta(found) : null;
      }
      setYearNotes(status);
      return ys;
    } catch { return []; }
  };

  const readMonths = async (year: string) => {
    const dir = await categoryDir(category);
    const fullPath = await join(dir, year);
    try {
      if (!(await exists(fullPath))) return [];
      const entries = await readDir(fullPath);
      return entries.filter((e) => e.isDirectory && /^\d{1,2}$/.test(e.name)).map((e) => e.name).sort((a, b) => Number(a) - Number(b));
    } catch { return []; }
  };

  const readDays = async (year: string, month: string): Promise<Day[]> => {
    const dir = await categoryDir(category);
    const fullPath = await join(dir, year, month);
    try {
      if (!(await exists(fullPath))) return [];
      const entries = await readDir(fullPath);
      const list: Day[] = [];
      for (const e of entries) {
        if (!e.name) continue;
        const parsed = parseDayFile(e.name);
        if (!parsed) continue;
        const meta = await readNoteMeta(await join(fullPath, e.name));
        list.push({ file: e.name, day: parsed.day, icon: meta.icon, color: meta.color });
      }
      list.sort((a, b) => a.day - b.day);
      return list;
    } catch { return []; }
  };

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const dir = await categoryDir(category);
        await ensureFolder(dir, `journal "${category.name}"`);
      } catch {}
      const ys = await readYears();
      if (!mounted) return;
      setYears(ys);

      const monthResults: Record<string, string[]> = {};
      for (const y of ys) {
        try {
          monthResults[y] = await readMonths(y);
        } catch {}
      }
      if (!mounted) return;
      if (Object.keys(monthResults).length > 0) {
        setMonths((prev) => ({ ...prev, ...monthResults }));
      }
    })();
    return () => { mounted = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id]);

  useEffect(() => {
    const onFolderChanged = async (e: Event) => {
      const detail = (e as CustomEvent).detail as { path?: string } | undefined;
      const changed = detail?.path;
      if (!changed) return;
      const catDir = await categoryDir(category);
      const normalizedChanged = changed.replace(/\\/g, '/');
      const normalizedCatDir = catDir.replace(/\\/g, '/').replace(/\/+$/, '');

      if (
        normalizedChanged !== normalizedCatDir &&
        !normalizedChanged.startsWith(normalizedCatDir + '/')
      ) {
        return;
      }

      const rel =
        normalizedChanged === normalizedCatDir
          ? ''
          : normalizedChanged.slice(normalizedCatDir.length + 1);
      const parts = rel.split('/').filter(Boolean);

      // Always refresh the years list so newly imported years appear immediately
      const freshYears = await readYears();
      setYears(freshYears);

      if (parts.length === 0) {
        const monthResults: Record<string, string[]> = {};
        for (const y of freshYears) monthResults[y] = await readMonths(y);
        setMonths((p) => ({ ...p, ...monthResults }));
        return;
      }

      const year = parts[0];

      const ms = await readMonths(year);
      setMonths((p) => ({ ...p, [year]: ms }));

      let yNote: { icon: string; color: string } | null = null;
      for (const p of [
        await join(catDir, year, `_${year}-Year.selah`),
        await join(catDir, year, `_${year}-Year.md`),
      ]) {
        try {
          if (await exists(p)) {
            yNote = await readNoteMeta(p);
            break;
          }
        } catch {}
      }
      setYearNotes((p) => ({ ...p, [year]: yNote }));

      if (parts.length >= 2) {
        const month = parts[1];
        const key = `${year}/${month}`;
        const ds = await readDays(year, month);
        setDays((p) => ({ ...p, [key]: ds }));

        const mnPath = await join(catDir, year, month, `_${year}-${month}-Month.selah`);
        const hasMonthNote = await exists(mnPath);
        setMonthNotes((p) => ({ ...p, [key]: hasMonthNote }));
      }
    };

    const onFileChanged = async (e: Event) => {
      const p = (e as CustomEvent).detail?.path?.replace(/\\/g, '/');
      if (!p) return;
      const catDir = await categoryDir(category);
      const normalizedCatDir = catDir.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!p.startsWith(normalizedCatDir + '/')) return;

      const rel = p.slice(normalizedCatDir.length + 1);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length < 2) return;

      const year = parts[0];
      const month = parts[1];

      if (parts.length === 2 && /^_.+-Year\.(selah|md)$/.test(parts[1])) {
        const meta = await readNoteMeta(p);
        setYearNotes((prev) => ({ ...prev, [year]: meta }));
        return;
      }

      if (parts.length === 3 && /^_.+-Month\.(selah|md)$/.test(parts[2])) {
        const key = `${year}/${month}`;
        const mnPath = await join(catDir, year, month, `_${year}-${month}-Month.selah`);
        const hasMonthNote = await exists(mnPath);
        setMonthNotes((prev) => ({ ...prev, [key]: hasMonthNote }));
        return;
      }

      const key = `${year}/${month}`;
      const ds = await readDays(year, month);
      setDays((prev) => ({ ...prev, [key]: ds }));
    };

    window.addEventListener('folder-changed', onFolderChanged);
    window.addEventListener('file-changed', onFileChanged);
    return () => {
      window.removeEventListener('folder-changed', onFolderChanged);
      window.removeEventListener('file-changed', onFileChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail) return;
      const dirName = category.dirName;
      if (dirName && detail.dir && !String(detail.dir).endsWith(dirName)) return;
      setCurrentDate(
        detail.mode === "month" || detail.mode === "year"
          ? { year: detail.year, month: detail.month, day: 0 }
          : { year: detail.year, month: detail.month, day: detail.day }
      );
      const yearStr = String(detail.year);
      const monthStr = pad(detail.month);
      // Removed auto-expansion so the tree stays closed by default
      (async () => {
        const ms = await readMonths(yearStr);
        setMonths((p) => ({ ...p, [yearStr]: ms }));
        const dir = await categoryDir(category);
        const mn: Record<string, boolean> = {};
        for (const m of ms) {
          mn[`${yearStr}/${m}`] = await exists(await join(dir, yearStr, m, `_${yearStr}-${m}-Month.selah`));
        }
        setMonthNotes((p) => ({ ...p, ...mn }));
        const ds = await readDays(yearStr, monthStr);
        setDays((p) => ({ ...p, [`${yearStr}/${monthStr}`]: ds }));
      })();
    };
    window.addEventListener('journal-date-changed', handler);
    return () => window.removeEventListener('journal-date-changed', handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id, category.dirName]);

  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [ctx]);

  const toggleYear = async (year: string) => {
    if (expandedYears[year]) {
      setExpandedYears((p) => ({ ...p, [year]: false }));
      return;
    }
    setExpandedYears((p) => ({ ...p, [year]: true }));
    const ms = await readMonths(year);
    setMonths((p) => ({ ...p, [year]: ms }));

    const dir = await categoryDir(category);
    const mn: Record<string, boolean> = {};
    for (const m of ms) {
      mn[`${year}/${m}`] = await exists(await join(dir, year, m, `_${year}-${m}-Month.selah`));
    }
    setMonthNotes((p) => ({ ...p, ...mn }));
  };

  const toggleMonth = async (year: string, month: string) => {
    const key = `${year}/${month}`;
    if (expandedMonths[key]) {
      setExpandedMonths((p) => ({ ...p, [key]: false }));
      return;
    }
    setExpandedMonths((p) => ({ ...p, [key]: true }));
    const ds = await readDays(year, month);
    setDays((p) => ({ ...p, [key]: ds }));
  };

  const openPicker = (kind: 'icon' | 'color', target: { folderKey?: string; notePath?: string; label: string }, x: number, y: number) => {
    const W = kind === 'icon' ? 340 : 240;
    const H = kind === 'icon' ? 460 : 220;
    const left = Math.min(x, window.innerWidth - W - 12);
    const top = Math.min(y, window.innerHeight - H - 12);
    setPicker({ kind, ...target, top: Math.max(12, top), left: Math.max(12, left) });
    setCtx(null);
  };

  const currentPickerValue = (): string => {
    if (!picker) return '';
    if (picker.folderKey) {
      if (picker.kind === 'icon') return folderMeta[picker.folderKey]?.icon || '';
      return folderMeta[picker.folderKey]?.color || 'default';
    }
    if (picker.notePath) {
      for (const k of Object.keys(days)) {
        const match = days[k].find((x) => picker.notePath!.endsWith(x.file));
        if (match) return picker.kind === 'icon' ? match.icon : match.color || 'default';
      }
      for (const y of Object.keys(yearNotes)) {
        const yn = yearNotes[y];
        if (yn && picker.notePath.endsWith(`_${y}-Year.selah`)) {
          return picker.kind === 'icon' ? yn.icon : yn.color || 'default';
        }
      }
    }
    return picker.kind === 'icon' ? '' : 'default';
  };

  const applyPickerValue = async (value: string) => {
    if (!picker) return;
    // "Reset to default" in the color picker means "no color — follow the
    // theme". Storing the literal string "default" makes the note read
    // FOLDER_COLORS.default.text (#9ca3af) on the way back, so it turns
    // gray instead of inheriting the theme's text color. Normalize it to
    // an empty string; writeNoteMeta already strips empty values.
    const cleanValue =
      picker.kind === 'color' && value === 'default' ? '' : value;
    if (picker.folderKey) {
      await saveFolderMeta({
        [picker.folderKey]: { ...(folderMeta[picker.folderKey] || {}), [picker.kind]: cleanValue },
      });
    } else if (picker.notePath) {
      await writeNoteMeta(picker.notePath, { [picker.kind]: cleanValue });
      window.dispatchEvent(new CustomEvent('file-changed', { detail: { path: picker.notePath } }));
      window.dispatchEvent(new CustomEvent('note-frontmatter-changed', { detail: { path: picker.notePath } }));
    }
    if (picker.kind === 'icon') setPicker(null);
  };

  const clearFolderMeta = async (key: string) => { await saveFolderMeta({ [key]: {} }); };

  const createFolder = async () => {
    const input = await promptAsync('Name this folder (e.g. 2024):');
    if (!input) return;
    const safe = input.trim().replace(/[\\/:*?"<>|]/g, '-');
    if (!safe) return;
    const dir = await categoryDir(category);
    const target = await join(dir, safe);
    await ensureFolder(target, `year folder "${safe}"`);
    const ys = await readYears();
    setYears(ys);
    if (/^\d{4}$/.test(safe)) {
      setExpandedYears((p) => ({ ...p, [safe]: true }));
      setMonths((p) => ({ ...p, [safe]: [] }));
    }
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: dir } }));
  };

  const createMonth = async (year: string) => {
    const input = await promptAsync(`Month for ${year} (1-12 or name):`);
    if (!input) return;
    const trimmed = input.trim();
    const names = ['january','february','march','april','may','june','july','august','september','october','november','december'];
    let num: number | null = null;
    if (/^\d{1,2}$/.test(trimmed)) { const n = Number(trimmed); if (n >= 1 && n <= 12) num = n; }
    if (num === null) {
      const lower = trimmed.toLowerCase();
      const idx = names.findIndex((n) => n === lower || n.startsWith(lower));
      if (idx !== -1 && lower.length >= 3) num = idx + 1;
    }
    if (num === null) { await confirmAsync('Could not parse that month.'); return; }
    const mm = pad(num);
    const dir = await categoryDir(category);
    const target = await join(dir, year, mm);
    await ensureFolder(target, `month folder "${mm}"`);
    const ms = await readMonths(year);
    setMonths((p) => ({ ...p, [year]: ms }));
    setExpandedYears((p) => ({ ...p, [year]: true }));
    setExpandedMonths((p) => ({ ...p, [`${year}/${mm}`]: true }));
    setDays((p) => ({ ...p, [`${year}/${mm}`]: [] }));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: await join(dir, year) } }));
  };

  const createDayEntry = async (year: string, month: string) => {
    const y = Number(year);
    const m = Number(month);
    const input = await promptAsync(`Day number in ${monthLabel(month)} ${year}:`);
    if (!input) return;
    const dayNum = Number(input.trim());
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) { await confirmAsync('Invalid day.'); return; }
    const maxDay = new Date(y, m, 0).getDate();
    if (dayNum > maxDay) { await confirmAsync(`Max is ${maxDay}.`); return; }
    const fileName = `${formatDayName(y, m, dayNum)}.selah`;
    const dir = await categoryDir(category);
    const monthPath = await join(dir, year, month);
    await ensureFolder(monthPath, 'month');
    const filePath = await join(monthPath, fileName);
    try {
      if (await exists(filePath)) {
        const ok = await confirmAsync(`Entry already exists. Open it?`);
        if (ok) onOpenDay(category, y, m, dayNum);
        return;
      }
    } catch {}
    try {
      await writeTextFile(filePath, `---\ncreated: ${new Date().toISOString()}\n---\n\n${await getDefaultTemplateBody(monthPath, { date: new Date(y, m - 1, dayNum, 12) })}`);
    } catch (e) { await confirmAsync(`Write failed: ${String(e)}`); return; }
    const ds = await readDays(year, month);
    setDays((p) => ({ ...p, [`${year}/${month}`]: ds }));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: monthPath } }));
    onOpenDay(category, y, m, dayNum);
  };

  const openYearNote = async (year: string) => {
    const path = await yearNotePath(year);
    onOpenNote(category, { path, name: `_${year}-Year.selah` });
  };

  const addYearNote = async (year: string) => {
    const path = await yearNotePath(year);
    try { await readTextFile(path); } catch {
      await writeTextFile(path, `---\ncreated: ${new Date().toISOString()}\n---\n\n`);
    }
    setYearNotes((p) => ({ ...p, [year]: { icon: '', color: '' } }));
    const dir = await categoryDir(category);
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: await join(dir, year) } }));
    onOpenNote(category, { path, name: `_${year}-Year.selah` });
  };

  const deleteYearNote = async (year: string) => {
    const ok = await confirmAsync(
      `Move the ${year} year note to the trash?\n\nIts photos, audio, and attachments will be deleted with it.`
    );
    if (!ok) return;
    const dir = await categoryDir(category);
    for (const p of [await join(dir, year, `_${year}-Year.selah`), await join(dir, year, `_${year}-Year.md`)]) {
      try {
        if (await exists(p)) {
          await trashNoteWithAssets(p);
          notifyNoteDeleted(p);
          break;
        }
      } catch {}
    }
    setYearNotes((p) => ({ ...p, [year]: null }));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: await join(dir, year) } }));
  };

  const deleteYear = async () => {
    if (!ctx || ctx.kind !== 'year') return;
    const { year } = ctx;
    setCtx(null);
    const ok = await confirmAsync(`Move the entire ${year} folder to the trash?`);
    if (!ok) return;
    const dir = await categoryDir(category);
    const yearPath = await join(dir, year);
    await moveToTrash(yearPath);
    notifyNoteDeleted(yearPath);
    setYears((p) => (p || []).filter((y) => y !== year));
    setMonths((p) => { const n = { ...p }; delete n[year]; return n; });
    setYearNotes((p) => { const n = { ...p }; delete n[year]; return n; });
    setDays((p) => { const next: typeof p = {}; for (const k of Object.keys(p)) if (!k.startsWith(`${year}/`)) next[k] = p[k]; return next; });
    setExpandedYears((p) => { const n = { ...p }; delete n[year]; return n; });
    await clearFolderMeta(yearKey(year));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: dir } }));
  };

  const deleteDay = async () => {
    if (!ctx || ctx.kind !== 'day') return;
    const { year, month, file } = ctx;
    setCtx(null);
    const ok = await confirmAsync(
      `Move ${file} to the trash?\n\nIts photos, audio, and attachments will be deleted with it.`
    );
    if (!ok) return;
    const dir = await categoryDir(category);
    const monthPath = await join(dir, year, month);
    const fullPath = await join(monthPath, file);
    const { noteTrashed } = await trashNoteWithAssets(fullPath);
    if (!noteTrashed) {
      await confirmAsync('Could not delete the file. It might be locked by another app.');
      return;
    }
    notifyNoteDeleted(fullPath);
    setDays((p) => ({
      ...p,
      [`${year}/${month}`]: (p[`${year}/${month}`] || []).filter((d) => d.file !== file),
    }));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: monthPath } }));
  };

  const changeDayDate = async () => {
    if (!ctx || ctx.kind !== 'day') return;
    const { year, month, day, file } = ctx;
    setCtx(null);

    const dir = await categoryDir(category);
    const currentPath = await dayFilePath(year, month, file);
    const currentY = Number(year);
    const currentM = Number(month);
    const currentD = day;
    const currentLabel = `${monthLabel(month)} ${currentD}, ${year}`;
    const defaultVal = `${year}-${pad(currentM)}-${pad(currentD)}`;

    const input = await promptAsync(
      `Change "${currentLabel}" to a new date.\n\nFormats: 2026-10-09 · 10/09/2026 · October 9, 2026 · yesterday`,
      defaultVal
    );
    if (!input) return;

    const parsed = parseFlexibleDate(input);
    if (!parsed) {
      await confirmAsync(
        `Could not understand "${input.trim()}".\n\nTry YYYY-MM-DD, like 2026-10-09.`
      );
      return;
    }

    if (
      parsed.year === currentY &&
      parsed.month === currentM &&
      parsed.day === currentD
    ) {
      return;
    }

    const newLabel = `${monthLabel(String(parsed.month))} ${parsed.day}, ${parsed.year}`;
    const destName = `${newLabel}.selah`;
    const destPath = await join(
      dir,
      String(parsed.year),
      pad(parsed.month),
      destName
    );

    if (await exists(destPath)) {
      const ok = await confirmAsync(
        `A note already exists for "${newLabel}". It will be moved to the trash and replaced.\n\nContinue?`
      );
      if (!ok) return;
    }

    notifyNoteDeleted(currentPath);

    try {
      await moveJournalNoteToDate(
        dir,
        currentPath,
        parsed.year,
        parsed.month,
        parsed.day
      );

      window.dispatchEvent(
        new CustomEvent('folder-changed', {
          detail: { path: await join(dir, year, month) },
        })
      );
      window.dispatchEvent(
        new CustomEvent('folder-changed', {
          detail: { path: await join(dir, String(parsed.year), pad(parsed.month)) },
        })
      );

      onOpenDay(category, parsed.year, parsed.month, parsed.day);
    } catch (e: any) {
      console.error('[journal] change date failed:', e);
      await confirmAsync(`Could not change date: ${e?.message ?? String(e)}`);
    }
  };

  const deleteMonthNote = async () => {
    if (!ctx || ctx.kind !== 'month') return;
    const { year, month } = ctx;
    setCtx(null);
    const dir = await categoryDir(category);
    const monthPath = await join(dir, year, month);
    for (const p of [await join(monthPath, `_${year}-${month}-Month.selah`), await join(monthPath, `_${year}-${month}-Month.md`)]) {
      try {
        if (await exists(p)) {
          notifyNoteDeleted(p);
          await trashNoteWithAssets(p);
          break;
        }
      } catch {}
    }
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: monthPath } }));
  };

  const deleteEntireMonth = async () => {
    if (!ctx || ctx.kind !== 'month') return;
    const { year, month } = ctx;
    setCtx(null);
    const ok = await confirmAsync(`Move the entire ${monthLabel(month)} ${year} folder to the trash?`);
    if (!ok) return;
    const dir = await categoryDir(category);
    const monthPath = await join(dir, year, month);
    await moveToTrash(monthPath);
    notifyNoteDeleted(monthPath);
    setMonths((p) => ({ ...p, [year]: (p[year] || []).filter((m) => m !== month) }));
    setDays((p) => { const n = { ...p }; delete n[`${year}/${month}`]; return n; });
    setExpandedMonths((p) => { const n = { ...p }; delete n[`${year}/${month}`]; return n; });
    await clearFolderMeta(monthKey(year, month));
    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: await join(dir, year) } }));
  };

  const isActiveDay = (y: string, m: string, d: number) => {
    if (currentDate) return currentDate.year === Number(y) && currentDate.month === Number(m) && currentDate.day === d;
    return activeView?.kind === 'journal' && activeView.focus?.year === Number(y) && activeView.focus?.month === Number(m) && activeView.focus?.day === d && activeView.focusMode === 'day';
  };

  const pickerCurrent = currentPickerValue();

  return (
    <div
      className="p-2 min-h-full"
      onContextMenu={(e) => { e.preventDefault(); setCtx({ kind: 'background', x: e.clientX, y: e.clientY }); }}
    >
      {ctx && (
        <div
          data-menu className="fixed z-50 bg-[var(--c-bg-panel,#1e2327)] bg-opacity-100 backdrop-blur-none border border-[var(--c-border,#2a3136)] rounded shadow-xl py-1 w-60"
          ref={(el) => flipIntoView(el, ctx.y)} style={{ top: ctx.y, left: ctx.x }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctx.kind === 'background' && (
            <button onClick={() => { setCtx(null); createFolder(); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
              <FolderPlus size={13} /> <span>Add folder</span>
            </button>
          )}

          {ctx.kind === 'year' && (
            <>
              {yearNotes[ctx.year] ? (
                <button onClick={() => { const y = ctx.year; setCtx(null); openYearNote(y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <FileText size={13} /> <span>Open year note</span>
                </button>
              ) : (
                <button onClick={() => { const y = ctx.year; setCtx(null); addYearNote(y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <FileText size={13} /> <span>Add year note</span>
                </button>
              )}
              {yearNotes[ctx.year] && (
                <button onClick={() => { const y = ctx.year; setCtx(null); deleteYearNote(y); }} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <Trash2 size={13} /> <span>Delete year note</span>
                </button>
              )}
              <button onClick={() => { const y = ctx.year; setCtx(null); createMonth(y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Plus size={13} /> <span>Add month</span>
              </button>
              <button
                onClick={async () => { const y = ctx.year; setCtx(null); const d = await join(await categoryDir(category), y); await runExport(await collectSelah(d), y, confirmAsync); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <Download size={13} /> <span>Export year…</span>
              </button>
              <button onClick={() => { const y = ctx.year; openPicker('icon', { folderKey: yearKey(y), label: y }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button onClick={() => { const y = ctx.year; openPicker('color', { folderKey: yearKey(y), label: y }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Pencil size={13} /> <span>Change color</span>
              </button>
              <button onClick={deleteYear} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
                <Trash2 size={13} /> <span>Move year to trash</span>
              </button>
            </>
          )}

          {ctx.kind === 'month' && (
            <>
              {monthNotes[`${ctx.year}/${ctx.month}`] ? (
                <button onClick={() => { const { year, month } = ctx; setCtx(null); onOpenMonth(category, Number(year), Number(month)); }} className="w-full text-left px-4 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <FileText size={13} /> <span>Open month note</span>
                </button>
              ) : (
                <button onClick={() => {
                  const { year, month } = ctx;
                  setCtx(null);
                  void (async () => {
                    const dir = await categoryDir(category);
                    const monthPath = await join(dir, year, month);
                    await ensureFolder(monthPath, 'month');
                    const notePath = await join(monthPath, `_${year}-${month}-Month.selah`);
                    try { await readTextFile(notePath); } catch {
                      await writeTextFile(notePath, `---\ncreated: ${new Date().toISOString()}\n---\n\n`);
                    }
                    setMonthNotes((p) => ({ ...p, [`${year}/${month}`]: true }));
                    window.dispatchEvent(new CustomEvent('folder-changed', { detail: { path: monthPath } }));
                    onOpenMonth(category, Number(year), Number(month));
                  })();
                }} className="w-full text-left px-4 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <FileText size={13} /> <span>Add month note</span>
                </button>
              )}

              {monthNotes[`${ctx.year}/${ctx.month}`] && (
                <button onClick={deleteMonthNote} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                  <Trash2 size={13} /> <span>Delete month note</span>
                </button>
              )}

              <button onClick={() => { const { year, month } = ctx; setCtx(null); createDayEntry(year, month); }} className="w-full text-left px-4 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Plus size={13} /> <span>Add entry</span>
              </button>
              <button
                onClick={async () => { const { year, month } = ctx; setCtx(null); const d = await join(await categoryDir(category), year, month); await runExport(await collectSelah(d), `${monthLabel(month)} ${year}`, confirmAsync); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <Download size={13} /> <span>Export month…</span>
              </button>
              <button onClick={() => { const { year, month } = ctx; openPicker('icon', { folderKey: monthKey(year, month), label: `${monthLabel(month)} ${year}` }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button onClick={() => { const { year, month } = ctx; openPicker('color', { folderKey: monthKey(year, month), label: `${monthLabel(month)} ${year}` }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Pencil size={13} /> <span>Change color</span>
              </button>
              <button onClick={deleteEntireMonth} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
                <Trash2 size={13} /> <span>Move month to trash</span>
              </button>
            </>
          )}

          {ctx.kind === 'day' && (
            <>
              <button onClick={async () => { const { year, month, file } = ctx; const path = await dayFilePath(year, month, file); openPicker('icon', { notePath: path, label: file.replace(/\.(selah|md)$/, '') }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button onClick={async () => { const { year, month, file } = ctx; const path = await dayFilePath(year, month, file); openPicker('color', { notePath: path, label: file.replace(/\.(selah|md)$/, '') }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Pencil size={13} /> <span>Change color</span>
              </button>
              <button
                onClick={changeDayDate}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <CalendarDays size={13} /> <span>Change date…</span>
              </button>
              <button
                onClick={async () => { const { year, month, file } = ctx; setCtx(null); const p = await dayFilePath(year, month, file); await runExport([p], file.replace(/\.(selah|md)$/, ''), confirmAsync); }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <Download size={13} /> <span>Export entry…</span>
              </button>
              <button
                onClick={async () => {
                  const { year, month, file } = ctx;
                  const p = await dayFilePath(year, month, file);
                  setCtx(null);
                  window.dispatchEvent(new CustomEvent('export-note-request', { detail: { path: p } }));
                }}
                className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
              >
                <FileText size={13} /> <span>Export note…</span>
              </button>
              <button onClick={deleteDay} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
                <Trash2 size={13} /> <span>Move entry to trash</span>
              </button>
            </>
          )}

          {ctx.kind === 'yearNote' && (
            <>
              <button onClick={async () => { const y = ctx.year; const path = await yearNotePath(y); openPicker('icon', { notePath: path, label: `${y} year note` }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2">
                <Smile size={13} /> <span>Change icon</span>
              </button>
              <button onClick={async () => { const y = ctx.year; const path = await yearNotePath(y); openPicker('color', { notePath: path, label: `${y} year note` }, ctx.x, ctx.y); }} className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]">
                <Pencil size={13} /> <span>Change color</span>
              </button>
              <button onClick={() => { const y = ctx.year; setCtx(null); deleteYearNote(y); }} className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2">
                <Trash2 size={13} /> <span>Move year note to trash</span>
              </button>
            </>
          )}
        </div>
      )}

      {picker && picker.kind === 'icon' && createPortal(
        <div ref={pickerRef} className="fixed z-[100] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden" style={{ top: picker.top, left: picker.left }}>
          <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136]">
            <span className="text-xs text-gray-400 truncate">Icon for <span className="text-gray-200">{picker.label}</span></span>
            <button onClick={() => setPicker(null)} className="text-gray-500 hover:text-gray-300 p-0.5"><X size={12} /></button>
          </div>
          <EmojiPicker theme={Theme.DARK} emojiStyle={EmojiStyle.NATIVE} onEmojiClick={(d) => applyPickerValue(d.emoji)} width={320} height={360} previewConfig={{ showPreview: false }} />
          <button onClick={() => applyPickerValue('')} className="w-full text-left text-xs text-gray-500 hover:text-red-400 hover:bg-[#2a3136] px-3 py-2 border-t border-[#2a3136]">Remove icon</button>
        </div>,
        document.body
      )}

      {picker && picker.kind === 'color' && createPortal(
        <div ref={pickerRef} className="fixed z-[100] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl p-3 w-56" style={{ top: picker.top, left: picker.left }}>
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] uppercase tracking-wider text-gray-500">Color for <span className="text-gray-300 normal-case">{picker.label}</span></span>
            <button onClick={() => setPicker(null)} className="text-gray-500 hover:text-gray-300 p-0.5"><X size={12} /></button>
          </div>
          <div className="grid grid-cols-5 gap-2 mb-3">
            {Object.entries(FOLDER_COLORS).filter(([k]) => k !== 'default').map(([k, v]) => {
              const active = pickerCurrent === k;
              const swatchStyle =
                k === 'rainbow'
                  ? {
                      backgroundImage:
                        'linear-gradient(90deg, #ff5e57, #ff9f40, #ffd93d, #5ece63, #46a0ff, #b16cff)',
                    }
                  : { backgroundColor: v.text };
              return (
                <button key={k} title={v.label} onClick={() => applyPickerValue(k)}
                  className={`w-7 h-7 rounded-full transition-transform hover:scale-110 ${active ? 'ring-2 ring-white ring-offset-1 ring-offset-[#1e2327]' : ''}`}
                  style={swatchStyle} />
              );
            })}
          </div>
          <button onClick={() => applyPickerValue('default')} className="w-full text-left text-xs text-gray-500 hover:text-gray-300 hover:bg-[#2a3136] px-2 py-1.5 rounded">Reset to default</button>
        </div>,
        document.body
      )}

      <div className="flex items-center gap-1.5 mb-2 px-1">
        <button onClick={() => onOpenToday(category)} className="flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded text-xs bg-[#1e2327] hover:bg-[#2a3136] text-gray-300 transition-colors">
          <CalendarDays size={12} className="text-gray-500" />
          <span>Today</span>
        </button>
        <button onClick={() => onOpenTimeline(category)} className="flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded text-xs bg-[#1e2327] hover:bg-[#2a3136] text-gray-300 transition-colors">
          <LayoutGrid size={12} className="text-gray-500" />
          <span>Timeline</span>
        </button>
      </div>

      {years === null && <div className="px-3 py-2 text-xs text-gray-600">Loading…</div>}
      {years?.length === 0 && <div className="px-3 py-2 text-xs text-gray-600">Right-click here to add a folder.</div>}

      {(years || []).map((year) => {
        const yMeta = folderMeta[yearKey(year)];
        const yColor = colorForFolder(yMeta);
        const yRainbow = isRainbowColor(yMeta?.color);
        return (
          <div key={year}>
            <div
              onClick={() => toggleYear(year)}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setCtx({ kind: 'year', year, x: e.clientX, y: e.clientY }); }}
              className="group flex items-center space-x-2 py-1.5 px-2 rounded cursor-pointer hover:bg-[#1e2327] text-xs uppercase tracking-wider"
              style={yRainbow ? undefined : { color: yColor }}
            >
              {expandedYears[year] ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              {yMeta?.icon && <span className="text-sm">{yMeta.icon}</span>}
              <span className={yRainbow ? 'folder-rainbow-text' : ''}>{year}</span>
              {yearNotes[year] && (
                <button
                  onClick={(e) => { e.stopPropagation(); openYearNote(year); }}
                  className="ml-auto shrink-0 opacity-0 group-hover:opacity-100 transition-all duration-200 text-[10px] uppercase tracking-wide text-gray-400 hover:text-cyan-200 hover:bg-cyan-500/20 hover:shadow-[0_0_12px_rgba(6,182,212,0.4)] border border-transparent hover:border-cyan-400/30 px-2 py-0.5 rounded"
                  title="Open year note"
                >
                  Year
                </button>
              )}
            </div>

            {expandedYears[year] && (
              <>


                {months[year] === undefined && <div className="pl-6 pr-2 py-1 text-xs text-gray-600 italic">Loading…</div>}
                {months[year] !== undefined && months[year].length === 0 && <div className="pl-6 pr-2 py-1 text-xs text-gray-600 italic">No months yet</div>}

                {(months[year] || []).map((month) => {
                  const key = `${year}/${month}`;
                  const mKey = monthKey(year, month);
                  const mMeta = withMonthDefaults(folderMeta[mKey], month);
                  const mColor = colorForFolder(mMeta);
                  const mRainbow = isRainbowColor(mMeta?.color);
                  return (
                    <div key={key}>
                      <div
                        className="group flex items-center justify-between py-1 pl-6 pr-2 rounded hover:bg-[#1e2327] text-sm"
                        style={mRainbow ? undefined : { color: mColor }}
                        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setCtx({ kind: 'month', year, month, x: e.clientX, y: e.clientY }); }}
                      >
                        <div className="flex items-center space-x-2 cursor-pointer flex-grow" onClick={() => toggleMonth(year, month)}>
                          {expandedMonths[key] ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                          {mMeta?.icon && <span className="text-sm">{mMeta.icon}</span>}
                          <span className={mRainbow ? 'folder-rainbow-text' : ''}>{monthLabel(month)}</span>
                        </div>
                        {monthNotes[key] && (
                          <button onClick={() => onOpenMonth(category, Number(year), Number(month))} className="shrink-0 opacity-0 group-hover:opacity-100 transition-all duration-200 text-[10px] uppercase tracking-wide text-gray-400 hover:text-fuchsia-200 hover:bg-fuchsia-500/20 hover:shadow-[0_0_12px_rgba(217,70,239,0.4)] border border-transparent hover:border-fuchsia-400/30 px-2 py-0.5 rounded" title="Open month note">Month</button>
                        )}
                      </div>

                      {expandedMonths[key] && days[key] === undefined && <div className="pl-12 pr-2 py-1 text-xs text-gray-600 italic">Loading…</div>}
                      {expandedMonths[key] && days[key] !== undefined && days[key].length === 0 && <div className="pl-12 pr-2 py-1 text-xs text-gray-600 italic">No entries</div>}

                      {expandedMonths[key] && (days[key] || []).map(({ day, file, icon, color }) => {
                        const active = isActiveDay(year, month, day);
                        const dayColor = color && color !== 'default' ? FOLDER_COLORS[color]?.text || '' : '';
                        const dayRainbow = isRainbowColor(color);
                        const { base, ext } = splitFilename(file);
                        return (
                          <div
                            key={file}
                            onClick={() => onOpenDay(category, Number(year), Number(month), day)}
                            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setCtx({ kind: 'day', year, month, day, file, x: e.clientX, y: e.clientY }); }}
                            className={`py-1 pl-12 pr-2 rounded cursor-pointer text-sm flex items-center space-x-1.5 ${active ? 'bg-[#2a3136]' : 'hover:bg-[#1e2327]'}`}
                            style={dayRainbow ? undefined : { color: active ? dayColor || 'var(--c-text-strong)' : dayColor || undefined }}
                          >
                            {icon && <span className="flex-shrink-0">{icon}</span>}
                            <span className={`truncate ${dayRainbow ? 'folder-rainbow-text' : ''}`}>{base}</span>
                            {showExtensions && ext && <span className="flex-shrink-0 text-[9px] uppercase tracking-wider leading-none px-1 py-0.5 rounded border border-[#30363d] bg-[#1a1e21] text-gray-500">{ext}</span>}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EntriesTree({
  category, categoryDir, activeView, onOpenNote, onOpenEntries, confirmAsync, promptAsync,
}: {
  category: Category;
  categoryDir: (cat: Category) => Promise<string>;
  vaultPath: string;
  activeView: any;
  onOpenNote: (cat: Category, note: { path: string; name: string }) => void;
  onOpenEntries: (cat: Category) => void;
  confirmAsync: (msg: string) => Promise<boolean>;
  promptAsync: (msg: string, defaultValue?: string) => Promise<string | null>;
}) {
  const [items, setItems] = useState<EntryItem[] | null>(null);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const tagMenuRef = useRef<HTMLDivElement>(null);

  const [ctx, setCtx] = useState<{ item: EntryItem; x: number; y: number } | null>(null);
  const [tagPickerItem, setTagPickerItem] = useState<EntryItem | null>(null);
  const [iconPicker, setIconPicker] = useState<{ item: EntryItem; top: number; left: number } | null>(null);
  const [dateTimePickerItem, setDateTimePickerItem] = useState<EntryItem | null>(null);
  const iconPickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!tagMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (tagMenuRef.current?.contains(e.target as Node)) return;
      setTagMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTagMenuOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [tagMenuOpen]);

  // Listen for tag clicks from the main Entries view or from a note's TagEditor
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.tag && (!detail.categoryId || detail.categoryId === category.id)) {
        setTagFilter(detail.tag);
        setTagMenuOpen(false);
      }
    };
    window.addEventListener("entry-tag-clicked", handler);
    return () => window.removeEventListener("entry-tag-clicked", handler);
  }, [category.id]);

  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtx(null); };
    document.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [ctx]);

  useEffect(() => {
    if (!iconPicker) return;
    const onDown = (e: MouseEvent) => {
      if (iconPickerRef.current?.contains(e.target as Node)) return;
      setIconPicker(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIconPicker(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [iconPicker]);

  const load = async () => {
    const dir = await categoryDir(category);
    await ensureFolder(dir, `entries "${category.name}"`);
    const loaded = await listEntries(dir);
    setItems(loaded);
    const t = new Set<string>();
    loaded.forEach(it => (it.tags || []).forEach(tag => t.add(tag)));
    setAllTags(Array.from(t).sort());
  };

  useEffect(() => {
    load();
    const fn = () => load();
    const events = ['file-changed', 'folder-changed', 'note-frontmatter-changed'];
    events.forEach((e) => window.addEventListener(e, fn));
    return () => events.forEach((e) => window.removeEventListener(e, fn));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category.id]);

  const newEntry = async () => {
    const dir = await categoryDir(category);
    const { path, fileName } = await createEntry(dir);
    await load();
    onOpenNote(category, { path, name: fileName });
  };

  const remove = async (it: EntryItem) => {
    const ok = await confirmAsync(
      `Move "${it.title || 'this entry'}" to the trash?\n\nIts photos, audio, and attachments will be deleted with it.`
    );
    if (!ok) return;

    let noteTrashed = false;
    try {
      const result = await trashNoteWithAssets(it.path);
      noteTrashed = result.noteTrashed;
    } catch (e: any) {
      console.error("[entries-tree] delete failed:", e);
      await confirmAsync(`Could not delete the file.\n\nError: ${e?.message ?? String(e)}`);
      return;
    }
    if (!noteTrashed) {
      await confirmAsync('Could not delete the file. It might be locked by another app.');
      return;
    }

    // Notify the app
    notifyNoteDeleted(it.path);

    // Force sidebar refresh
    const folder = it.path.substring(0, Math.max(it.path.lastIndexOf("/"), it.path.lastIndexOf("\\")));
    window.dispatchEvent(new CustomEvent("folder-changed", { detail: { path: folder } }));

    // Reload
    await load();
  };

  const renameEntry = async (it: EntryItem) => {
    setCtx(null);
    const next = await promptAsync("Rename entry:", it.title || "Untitled entry");
    if (!next || next === it.title) return;
    await writeNoteMeta(it.path, { title: next.trim() });
    await load();
    window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: it.path } }));
    window.dispatchEvent(new CustomEvent("note-frontmatter-changed", { detail: { path: it.path } }));
  };

  const changeDate = (it: EntryItem) => {
    setCtx(null);
    setDateTimePickerItem(it);
  };



  const applyIcon = async (emoji: string) => {
    if (!iconPicker) return;
    await writeNoteMeta(iconPicker.item.path, { icon: emoji });
    await load();
    window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: iconPicker.item.path } }));
    window.dispatchEvent(new CustomEvent("note-frontmatter-changed", { detail: { path: iconPicker.item.path } }));
    if (emoji === '') setIconPicker(null);
  };

  const handleContextMenu = (e: React.MouseEvent, it: EntryItem) => {
    e.preventDefault();
    e.stopPropagation();
    const W = 240;
    const H = 160;
    setCtx({
      item: it,
      x: Math.min(e.clientX, window.innerWidth - W - 8),
      y: Math.min(e.clientY, window.innerHeight - H - 8),
    });
  };

  const commitTags = async (next: string[]) => {
    if (!tagPickerItem) return;
    await writeNoteMeta(tagPickerItem.path, { tags: next as any });
    await load();
    window.dispatchEvent(new CustomEvent('file-changed', { detail: { path: tagPickerItem.path } }));
    window.dispatchEvent(new CustomEvent('note-frontmatter-changed', { detail: { path: tagPickerItem.path } }));
    invalidateTagCache();
  };

  const isActive = (it: EntryItem) =>
  activeView?.kind === 'note' &&
  (activeView.path || '').replace(/\\/g, '/') === it.path.replace(/\\/g, '/');

  return (
    <div
      className="p-2 min-h-full"
      onContextMenu={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
    {tagPickerItem && (
      <TagPickerModal
        noteTitle={tagPickerItem.title || 'this entry'}
        initialTags={tagPickerItem.tags || []}
        allTags={allTags}
        onCommit={commitTags}
        onClose={() => setTagPickerItem(null)}
      />
    )}

    {dateTimePickerItem && (
      <DateTimePickerModal
        initialIso={dateTimePickerItem.created ? new Date(dateTimePickerItem.created).toISOString() : new Date().toISOString()}
        title={dateTimePickerItem.title || "this entry"}
        onClose={() => setDateTimePickerItem(null)}
        onSave={async (iso) => {
          try {
            const raw = await readTextFile(dateTimePickerItem.path);
            const { frontmatter, body } = parseNoteFile(raw);
            const d = new Date(iso);
            const localYmd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            const fm: any = {
              ...frontmatter,
              date: localYmd,
              created: iso,
            };
            if (frontmatter.freezeModified !== true) {
              fm.modified = new Date().toISOString();
            }
            await writeTextFile(dateTimePickerItem.path, serializeNoteFile(fm, body));
            window.dispatchEvent(new CustomEvent("file-changed", { detail: { path: dateTimePickerItem.path } }));
            window.dispatchEvent(new CustomEvent("note-frontmatter-changed", { detail: { path: dateTimePickerItem.path } }));
            await load();
          } catch (e) { console.error("[entries-tree] change date failed:", e); }
        }}
      />
    )}

    {ctx && (
      <div
        data-menu
        className="fixed z-50 bg-[var(--c-bg-panel,#1e2327)] bg-opacity-100 backdrop-blur-none border border-[var(--c-border,#2a3136)] rounded shadow-xl py-1 w-60"
        ref={(el) => flipIntoView(el, ctx.y)} style={{ top: ctx.y, left: ctx.x }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          type="button"
          onClick={() => { const n = ctx.item; setCtx(null); onOpenNote(category, { path: n.path, name: n.fileName }); }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
        >
          <FileText size={13} /> <span>Open</span>
        </button>
        <button
          type="button"
          onClick={() => { void renameEntry(ctx.item); }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <Pencil size={13} /> <span>Rename</span>
        </button>
        <button
          type="button"
          onClick={() => {
            const W = 340;
            const H = 460;
            setIconPicker({
              item: ctx.item,
              top: Math.max(12, Math.min(ctx.y, window.innerHeight - H - 12)),
              left: Math.max(12, Math.min(ctx.x, window.innerWidth - W - 12)),
            });
            setCtx(null);
          }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <Smile size={13} /> <span>Change icon</span>
        </button>
        <button
          type="button"
          onClick={() => { setTagPickerItem(ctx.item); setCtx(null); }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2 border-b border-[#2a3136]"
        >
          <Tag size={13} /> <span>Edit tags…</span>
        </button>
        <button
          type="button"
          onClick={() => { void changeDate(ctx.item); }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <Calendar size={13} /> <span>Change date…</span>
        </button>
        <button
          type="button"
          onClick={async () => { const it = ctx.item; setCtx(null); await runExport([it.path], it.title || 'Entry', confirmAsync); }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <Download size={13} /> <span>Export entry…</span>
        </button>
        <button
          type="button"
          onClick={() => {
            window.dispatchEvent(new CustomEvent('export-note-request', { detail: { path: ctx.item.path } }));
            setCtx(null);
          }}
          className="w-full text-left px-4 py-2 text-sm text-gray-300 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <FileText size={13} /> <span>Export note…</span>
        </button>

        <button
          type="button"
          onClick={() => { const it = ctx.item; setCtx(null); void remove(it); }}
          className="w-full text-left px-4 py-2 text-sm text-red-400 hover:bg-[#2a3136] flex items-center space-x-2"
        >
          <Trash2 size={13} /> <span>Move to trash</span>
        </button>
      </div>
    )}

    <div className="flex items-center justify-between px-1 py-1 mb-1 gap-1">
    <button
    onClick={() => onOpenEntries(category)}
    className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs whitespace-nowrap transition-colors ${
      activeView?.kind === 'entries'
      ? 'bg-[#1e2327] text-gray-100'
      : 'text-gray-400 hover:text-gray-100 hover:bg-[#1e2327]'
    }`}
    >
    <FileText size={12} /> <span>All Entries</span>
    </button>
    <button
    onClick={newEntry}
    className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-blue-600 hover:bg-blue-500 text-white"
    >
    <Plus size={12} /> <span>New Entry</span>
    </button>
    </div>

    {items && items.length > 0 && allTags.length > 0 && (
      <div className="flex items-center gap-1 px-1 py-1 mb-1">
        <div className="relative flex-1" ref={tagMenuRef}>
          <button
            type="button"
            onClick={() => setTagMenuOpen((o) => !o)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap transition-colors ${
              tagFilter
                ? 'bg-blue-600 text-white'
                : 'text-gray-400 hover:text-gray-100 hover:bg-[#1e2327]'
            }`}
            title="Filter by tag"
          >
            <Tag size={12} />
            <span className="truncate">{tagFilter ? `#${tagFilter}` : 'Filter by tag'}</span>
            {tagFilter && (
              <X
                size={10}
                className="ml-1 cursor-pointer hover:text-red-300"
                onClick={(e) => { e.stopPropagation(); setTagFilter(null); }}
              />
            )}
          </button>
          {tagMenuOpen && (
            <div data-menu className="absolute left-0 top-full mt-1 z-40 bg-[#1e2327] border border-[#2a3136] rounded-md shadow-xl py-1 w-56 max-h-72 overflow-y-auto">
              {allTags.length === 0 ? (
                <div className="px-3 py-2 text-[11px] text-gray-600 italic">No tags in these entries yet.</div>
              ) : (
                allTags.map((t) => (
                  <button
                    key={t}
                    onClick={() => { setTagFilter(t); setTagMenuOpen(false); }}
                    className={`w-full text-left px-3 py-1.5 text-sm hover:bg-[#2a3136] flex items-center gap-2 ${
                      t === tagFilter ? 'text-blue-400' : 'text-gray-300'
                    }`}
                  >
                    <Tag size={11} /> <span className="truncate">{t}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    )}

    {items === null && <div className="px-3 py-2 text-xs text-gray-600">Loading…</div>}
    {items?.length === 0 && <div className="px-3 py-4 text-xs text-gray-600 text-center">No entries yet.</div>}
    {tagFilter && items && items.length > 0 && items.filter(it => it.tags?.includes(tagFilter)).length === 0 && (
      <div className="px-3 py-6 text-center">
        <p className="text-xs text-gray-600 mb-2">No entries tagged <span className="text-gray-300">#{tagFilter}</span>.</p>
        <button onClick={() => setTagFilter(null)} className="text-xs text-blue-400 hover:text-blue-300">Clear filter</button>
      </div>
    )}

    {(items || []).filter(it => !tagFilter || it.tags?.includes(tagFilter)).map((it) => (
      <div
      key={it.path}
      onClick={() => onOpenNote(category, { path: it.path, name: it.fileName })}
      onContextMenu={(e) => handleContextMenu(e, it)}
      className={`py-1.5 px-2 rounded cursor-pointer flex items-center gap-2 ${
        isActive(it) ? 'bg-[#2a3136]' : 'hover:bg-[#1e2327]'
      }`}
      >
      <span className="flex-shrink-0 text-sm leading-none">{it.icon || '📝'}</span>
      <div className="flex-1 min-w-0">
      <div className="text-sm truncate text-gray-200">{it.title || 'Untitled entry'}</div>
      {it.date && (
        <div className="text-[10px] text-gray-500 truncate">
          {formatEntryDate(it.date)}
        </div>
      )}
      </div>

      </div>
    ))}

    {iconPicker && createPortal(
      <div
        ref={iconPickerRef}
        className="fixed z-[500] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl overflow-hidden"
        style={{ top: iconPicker.top, left: iconPicker.left }}
      >
        <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a3136]">
          <span className="text-xs text-gray-400 truncate">
            Icon for <span className="text-gray-200">{iconPicker.item.title || "this entry"}</span>
          </span>
          <button
            onClick={() => setIconPicker(null)}
            className="text-gray-500 hover:text-gray-300 p-0.5"
          >
            <X size={12} />
          </button>
        </div>
        <EmojiPicker
          theme={Theme.DARK}
          emojiStyle={EmojiStyle.NATIVE}
          onEmojiClick={(d) => applyIcon(d.emoji)}
          width={320}
          height={360}
          previewConfig={{ showPreview: false }}
        />
        <button
          onClick={() => applyIcon('')}
          className="w-full text-left text-xs text-gray-500 hover:text-red-400 hover:bg-[#2a3136] px-3 py-2 border-t border-[#2a3136]"
        >
          Remove icon
        </button>
      </div>,
      document.body
    )}
    </div>
  );
}
