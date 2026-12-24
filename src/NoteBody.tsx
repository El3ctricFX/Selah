// // src/NoteBody.tsx
import { BlockNoteSchema, combineByGroup, filterSuggestionItems } from "@blocknote/core";
import {
  createImageGallery,
  GALLERY_MOVE_EVENT,
  GALLERY_EDGE_DROP_EVENT,
  GALLERY_EDGE_HOVER_EVENT,
} from "./ImageGallery";
import { insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import {
  useCreateBlockNote,
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
  FormattingToolbar,
  FormattingToolbarController,
  BlockTypeSelect,
  BasicTextStyleButton,
  ColorStyleButton,
  CreateLinkButton,
  NestBlockButton,
  UnnestBlockButton,
  TextAlignButton,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import * as locales from "@blocknote/core/locales";
import {
  withMultiColumn,
  multiColumnDropCursor,
  locales as multiColumnLocales,
  getMultiColumnSlashMenuItems,
} from "@blocknote/xl-multi-column";
import {
  forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from "react";

import {
  readTextFile,
  readDir,
  writeFile,
  copyFile,
  rename as fsRename,
  exists as fsExists,
  mkdir,
} from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl, openPath } from "@tauri-apps/plugin-opener";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Trash2,
  AlertTriangle,
  X,
  Link as LinkIcon,
  Type as TypeIcon,
  Play as PlayIcon,
  Copy,
  ExternalLink,
  Square,
  RectangleHorizontal,
  RectangleVertical,
  RotateCcw,
  Download,
  Replace,
  Pencil,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Eye,
  EyeOff,
  FileText,
  ChevronUp,
  ChevronDown,
  Maximize2,
  Music,
} from "lucide-react";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { createCallout } from "./Callout";
import { Lock } from "lucide-react";
import {
  isEncryptedFm, getSessionKey, setSessionKey,
  deriveKey, encryptText, decryptText,
} from "./noteCrypto";
import { createBookmark } from "./Bookmark";
import { createVideo } from "./VideoBlock";
import { createAudio } from "./AudioBlock";
import { createScripture } from "./ScriptureBlock";
import { createAttachment } from "./FileBlock";
import { createDmArchive } from "./DmArchive";
import { isReliablyEmbeddable } from "./embeds";
import {
  spellPlugin,
  computeSpellDecorations,
  applySpellDecorations,
  clearSpellDecorations,
} from "./spellcheck/spellPlugin";
import { isSpellcheckEnabled } from "./spellcheck/spellcheck";
import SpellSuggestions, {
  type SpellSuggestionsState,
} from "./spellcheck/SpellSuggestions";
import { getPluginSlashItems, getPluginBlockSpecs } from "./plugins";
import { useNoteMode } from "./useNoteMode";
import { usePaneActive, ForceReadContext } from "./paneContext";
import { useTheme } from "./theme";
import { NoteContext } from "./NoteContext";
import ImageEditorModal from "./ImageEditorModal";

import {
  noteBodyToBlocks,
  blocksToNoteBody,
  parseNoteFile,
  serializeNoteFile,
} from "./noteFormat";
import type { Frontmatter } from "./noteFormat";
import {
  saveImageToNoteAssets,
  saveFileToNoteAssets,
  writeImageBytesToNoteAssets,
  markdownImagesToAssetUrls,
  markdownImagesToRelativePaths,
  videoSrcsToAssetUrls,
  videoSrcsToRelativePaths,
  audioSrcsToAssetUrls,
  audioSrcsToRelativePaths,
  dmarchiveSrcsToAssetUrls,
  dmarchiveSrcsToRelativePaths,
  assetUrlToAbsolutePath,
  isInsideNoteAssets,
  deleteImageFromNoteAssets,
  imageGalleryToAssetUrls,
  imageGalleryToRelativePaths,
  htmlImagesToRelativePaths,
  htmlImagesToAssetUrls,
  healAssetUrls,
} from "./imageAssets";
import {
  canonicalizeUrl,
  detectPlatform,
  fetchEnrichedMetadata,
  humanizeUrlTitle,
  normalizeUrlInput,
} from "./linkMeta";
import { writeFileAtomic } from "./safeWrite";
import { registerFlusher } from "./flushRegistry";
import {
  loadTemplateData,
  expandTemplate,
  getDefaultTemplateBody,
  journalDayFromPath,
  type NoteTemplate,
} from "./templates";

import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";

interface NoteBodyProps {
  path: string;
  vaultPath?: string;
  onLoaded?: () => void;
  onSaved?: () => void;
  onWordCountChange?: (count: number) => void;
  onFrontmatterLoaded?: (fm: Frontmatter) => void;
  onOpenNoteByPath?: (path: string) => void;
  onImageClick?: (srcs: string[], index: number) => void;
}

export interface NoteBodyHandle {
  updateFrontmatter: (patch: Partial<Frontmatter>) => Promise<void>;
  flush: () => Promise<void>;
  dispose: () => void;
  rearm: () => void;
  addTopic: (title: string) => string;
  renameTopic: (id: string, title: string) => void;
  removeTopic: (id: string, withNotes: boolean) => void;
}

type NoteEntry = {
  path: string;
  /** File basename without extension — the target of `[[wiki links]]`. */
  name: string;
  /** Display title (frontmatter.title || name). */
  title: string;
  icon: string;
  tags: string[];
  /** Folder path relative to the category root (e.g. "2024/09", "sermons"). */
  folderLabel: string;
  /** The category directory name (first path segment from the vault root). */
  categoryName: string;
  /** Formatted date string (e.g. "Oct 20, 2026") if available. */
  date?: string;
};

function noteDirOf(notePath: string): string {
  const lastSlash = Math.max(notePath.lastIndexOf("/"), notePath.lastIndexOf("\\"));
  return notePath.substring(0, lastSlash);
}

async function ensureParentDir(p: string): Promise<void> {
  try { await mkdir(noteDirOf(p), { recursive: true }); } catch {}
}

/** Path of a saved file relative to the note's folder (portable). */
function attachmentRel(dest: string, notePath: string): string {
  const d = dest.replace(/\\/g, "/");
  const n = noteDirOf(notePath).replace(/\\/g, "/").replace(/\/+$/, "");
  return d.startsWith(n + "/") ? d.slice(n.length + 1) : dest;
}

/**
 * Resolve any pending-delete URL (image/audio `asset://` URL, or an
 * attachment's relative `src`) to an absolute filesystem path.
 * Returns null if it can't be resolved.
 */
function resolvePendingAssetUrl(url: string, notePath: string): string | null {
  if (!url) return null;
  const fromAsset = assetUrlToAbsolutePath(url);
  if (fromAsset) return fromAsset;
  if (/^([a-zA-Z]:[\\/]|\/)/.test(url)) return url;
  const noteDir = noteDirOf(notePath);
  if (!noteDir) return null;
  const sep = noteDir.includes("\\") ? "\\" : "/";
  return noteDir.replace(/[\\/]+$/, "") + sep + url.replace(/^[\\/]+/, "");
}

function mimeToExt(mime: string): string {
  if (!mime.startsWith("image/")) return "png";
  const sub = mime.slice(6).toLowerCase();
  if (sub === "jpeg") return "jpg";
  if (sub === "svg+xml") return "svg";
  return sub;
}

function collectImageUrls(blocks: any[]): string[] {
  const out: string[] = [];
  const walk = (bs: any[]) => {
    for (const b of bs) {
      if (b?.type === "image" && b.props?.url) {
        out.push(b.props.url as string);
      }
      // Audio files live in the same per-note assets folder as images,
      // so they need to be tracked here too — otherwise deleting an
      // audio block leaves its file orphaned on disk with nothing to
      // prompt the user about.
      if (b?.type === "audio" && b.props?.src) {
        out.push(b.props.src as string);
      }
      // Archived file attachments (zip, html, pdf…). Their `src` is a
      // relative path (not an asset:// URL), but the diffing only cares
      // that the string is unique and stable — which it is.
      if (b?.type === "attachment" && b.props?.src) {
        out.push(b.props.src as string);
      }
      if (Array.isArray(b?.children)) walk(b.children);
    }
  };
  walk(blocks);
  return out;
}

async function collectNoteFiles(
  dir: string,
  out: NoteEntry[],
  rootDir: string,
  depth = 0,
): Promise<void> {
  if (depth > 8) return;
  try {
    const entries = await readDir(dir);
    for (const e of entries) {
      if (!e.name) continue;
      if (e.name.startsWith(".") || e.name === "assets" || e.name === "_attachments") continue;
      const full = await join(dir, e.name);
      if (e.isDirectory) {
        await collectNoteFiles(full, out, rootDir, depth + 1);
      } else if (e.name.endsWith(".selah")) {
        let icon = "";
        let title = e.name.replace(/\.selah$/, "");
        let tags: string[] = [];
        let dateLabel = "";
        try {
          const raw = await readTextFile(full);
          const { frontmatter } = parseNoteFile(raw);
          icon = (frontmatter.icon as string) || "";
          const fmTitle = (frontmatter.title as string) || "";
          if (fmTitle) title = fmTitle;
          if (Array.isArray(frontmatter.tags)) {
            tags = (frontmatter.tags as any[]).filter(
              (t): t is string => typeof t === "string" && t.length > 0
            );
          }

          let rawDate = typeof frontmatter.date === "string" ? frontmatter.date : "";
          if (!rawDate && /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(e.name.replace(/\.selah$/i, ""))) {
            rawDate = e.name.replace(/\.selah$/i, "");
          }
          if (!rawDate && typeof frontmatter.created === "string") {
            rawDate = frontmatter.created;
          }
          if (rawDate) {
            const d = new Date(rawDate);
            if (!isNaN(d.getTime())) {
              dateLabel = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
            } else {
              dateLabel = rawDate.slice(0, 10);
            }
          }
        } catch {}

        // Derive category + folder from the path relative to the vault root.
        const normFull = full.replace(/\\/g, "/");
        const normRoot = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
        let categoryName = "";
        let folderLabel = "";
        if (normFull.startsWith(normRoot + "/")) {
          const rel = normFull.slice(normRoot.length + 1);
          const parts = rel.split("/");
          if (parts.length >= 2) {
            categoryName = parts[0];
            folderLabel = parts.slice(1, -1).join("/");
          }
        }

        out.push({
          path: full,
          name: e.name.replace(/\.selah$/, ""),
                 title,
                 icon,
                 tags,
                 folderLabel,
                 categoryName,
                 date: dateLabel,
        });
      }
    }
  } catch {}
}

function countWords(markdown: string): number {
  const plain = markdown
  .replace(/```[\s\S]*?```/g, " ")
  .replace(/`[^`]*`/g, " ")
  .replace(/!\[.*?\]\(.*?\)/g, " ")
  .replace(/\[([^\]]*)\]\(.*?\)/g, "$1")
  .replace(/[#*_>`~\-|]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();
  if (!plain) return 0;
  return plain.split(" ").filter(Boolean).length;
}

function isEmptyParagraph(block: any): boolean {
  if (!block || block.type !== "paragraph") return false;
  const content = block.content;
  if (!Array.isArray(content)) return true;
  if (content.length === 0) return true;
  return content.every(
    (c: any) =>
    !c || (c.type === "text" && !String(c.text ?? "").trim())
  );
}

function guessImageFileName(url: string): string {
  try {
    const cleaned = url.split("?")[0].split("#")[0];
    const parts = cleaned.split(/[/\\]/);
    const last = parts[parts.length - 1] || "";
    let decoded = last;
    try { decoded = decodeURIComponent(last); } catch {}
    if (!decoded) return "image.png";
    if (!/\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i.test(decoded)) {
      return `${decoded}.png`;
    }
    return decoded;
  } catch {
    return "image.png";
  }
}

/**
 * Parse a `text/uri-list` payload (what Linux file managers put on the
 * clipboard when you copy a file) into a list of absolute filesystem paths.
 *
 * Format is one URI per line, CRLF-separated, with `#` for comments.
 * We handle both file:///home/user/x.png and file:///C:/Users/x.png.
 */
function parseUriList(text: string): string[] {
  if (!text) return [];
  const paths: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    if (/^file:\/\//i.test(line)) {
      try {
        const url = new URL(line);
        let p = decodeURIComponent(url.pathname);
        // Windows: /C:/Users/... → C:/Users/...
        if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
        paths.push(p);
      } catch {
        let p = line.slice(7);
        try { p = decodeURIComponent(p); } catch {}
        paths.push(p);
      }
      continue;
    }

    // Some file managers (notably Nemo on this system) put a plain
    // absolute path on the clipboard instead of a file:// URI. Accept
    // both Unix (/home/…) and Windows (C:\… or C:/…) shapes.
    if (/^\//.test(line) || /^[a-zA-Z]:[\\/]/.test(line)) {
      let p = line;
      try { p = decodeURIComponent(line); } catch {}
      paths.push(p);
    }
  }
  return paths;
}

type DropTarget =
| {
  kind: "insert";
  refId: string;
  placement: "before" | "after" | "nested";
}
| { kind: "gallery"; blockId: string; row: number; col: number }
| { kind: "dmarchive"; blockId: string }
| null;

/**
 * Turn a viewport coordinate into a description of where a dropped file
 * should land:
 *
 *   - Over a gallery cell → target that cell (one image per cell).
 *   - Over an empty column → nest inside that column.
 *   - Over any other block → insert before/after it based on which half
 *     of the block the cursor is in.
 *
 * Returns null if nothing sensible is under the cursor — the caller then
 * falls back to the default (insert after the cursor / at end of doc).
 */
function resolveDropTarget(
  clientX: number,
  clientY: number,
  editorRoot: HTMLElement
): DropTarget {
  const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  if (!el) return null;
  if (!editorRoot.contains(el)) return null;

  // ── Gallery cell ───────────────────────────────────────────────
  const cellEl = el.closest("[data-gallery-block-id]") as HTMLElement | null;
  if (cellEl) {
    const blockId = cellEl.getAttribute("data-gallery-block-id");
    const row = Number(cellEl.getAttribute("data-gallery-row"));
    const col = Number(cellEl.getAttribute("data-gallery-col"));
    if (blockId && Number.isFinite(row) && Number.isFinite(col)) {
      return { kind: "gallery", blockId, row, col };
    }
  }

  // ── DM Archive block ───────────────────────────────────────────
  const dmArchiveEl = el.closest('[data-content-type="dmarchive"]') as HTMLElement | null;
  if (dmArchiveEl) {
    const blockEl = dmArchiveEl.closest("[data-id]");
    if (blockEl && editorRoot.contains(blockEl)) {
      const blockId = blockEl.getAttribute("data-id");
      if (blockId) return { kind: "dmarchive", blockId };
    }
  }

  // ── Nearest [data-id] block ancestor ───────────────────────────
  const blockEl = el.closest("[data-id]") as HTMLElement | null;
  if (!blockEl || !editorRoot.contains(blockEl)) return null;
  const refId = blockEl.getAttribute("data-id");
  if (!refId) return null;

  // Empty column: nest inside rather than dropping at root level.
  if (blockEl.matches(".bn-block-column, [data-node-type='column']")) {
    return { kind: "insert", refId, placement: "nested" };
  }

  const rect = blockEl.getBoundingClientRect();
  const placement: "before" | "after" =
  clientY < rect.top + rect.height / 2 ? "before" : "after";
  return { kind: "insert", refId, placement };
}


const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|m4v|avi|ogv)$/i;

const URL_RE = /^https?:\/\/\S+$/i;
const DEBOUNCE_MS = 150;
const MAX_DEBOUNCE_MS = 2000;
// Module-level lookup of note basename → icon emoji. Populated by the
// active NoteBody instance whenever `allNotes` refreshes. There's only
// one editor visible at a time, so a shared map is safe and avoids
// threading state through the plugin's props.
const noteIconMap: Map<string, string> = new Map();
const NOTE_LINK_KEY = new PluginKey("note-links");

function buildNoteLinkDecorations(doc: any): DecorationSet {
  try {
    return buildNoteLinkDecorationsUnsafe(doc);
  } catch (e) {
    console.error("[note-links] decoration build failed:", e);
    return DecorationSet.empty;
  }
}

function buildNoteLinkDecorationsUnsafe(doc: any): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node: any, nodePos: number) => {
    if (!node.isTextblock || node.type.spec.code) return;
    // Scan the whole paragraph, not one text node, so a link split by a
    // formatting boundary still matches. Inside a textblock, string index
    // equals position offset, so pos + m.index below stays correct.
    const pos = nodePos + 1;
    const text: string = node.textBetween(0, node.content.size, "\n", "\uFFFC");
    const re = /\[\[([^\]\n\uFFFC]+)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const inner = m[1];
      const pipeIdx = inner.indexOf("|");
      const target = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
      const display = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : inner;

      const openFrom = pos + m.index;
      const openTo = openFrom + 2;
      const targetFrom = openTo;
      const targetTo = targetFrom + target.length;
      const displayFrom = pipeIdx >= 0 ? targetTo + 1 : targetFrom;
      const pipeTo = displayFrom;
      const displayTo = displayFrom + display.length;
      const closeFrom = displayTo;
      const closeTo = closeFrom + 2;

      decos.push(
        Decoration.inline(openFrom, openTo, { class: "note-link-bracket" } as any)
      );

      if (pipeIdx >= 0) {
        decos.push(
          Decoration.inline(targetFrom, pipeTo, { class: "note-link-bracket" } as any)
        );
      }

      // Icon widget — placed just before the display text, after the
      // hidden `target|` prefix. Only emitted when the target note has
      // an icon set.
      const icon = noteIconMap.get(target);
      if (icon) {
        decos.push(
          Decoration.widget(
            displayFrom,
            () => {
              const span = document.createElement("span");
              span.className = "note-link-icon";
              span.textContent = icon;
              span.setAttribute("data-note-link-icon", "1");
              span.setAttribute("data-note-name", target);
              span.title = target;
              return span;
            },
            { side: -1 }
          )
        );
      }

      decos.push(
        Decoration.inline(displayFrom, displayTo, {
          class: "note-link",
          "data-note-name": target,
        } as any)
      );

      decos.push(
        Decoration.inline(closeFrom, closeTo, { class: "note-link-bracket" } as any)
      );
    }
  });
  return DecorationSet.create(doc, decos);
}

const calloutInputRuleBlocker = new Plugin({
  props: {
    handleKeyDown(view, event) {
      const { from, empty } = view.state.selection;
      if (!empty || from === 0) return false;

      const $from = view.state.doc.resolve(from);
      let inCallout = false;
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === "callout") {
          inCallout = true;
          break;
        }
      }
      if (!inCallout) return false;

      // Handle Tab / Shift+Tab for indentation
      if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          const textBefore = view.state.doc.textBetween($from.start(), from, "\n", "\n");
          if (textBefore.endsWith("  ")) {
            view.dispatch(view.state.tr.delete(from - 2, from));
          } else if (textBefore.endsWith(" ")) {
            view.dispatch(view.state.tr.delete(from - 1, from));
          }
        } else {
          view.dispatch(view.state.tr.insertText("  ", from, from));
        }
        return true;
      }

      // Handle spacebar for bullets and quotes
      if (event.key === " " || event.code === "Space") {
        const start = $from.start();
        const textBefore = view.state.doc.textBetween(start, from, "\n", "\n");
        const currentLine = textBefore.split("\n").pop() || "";

        const bulletMatch = currentLine.match(/^(\s*)([-*])$/);
        const quoteMatch = currentLine.match(/^(\s*)>$/);

        // ONLY intercept if we actually typed a bullet or quote
        if (bulletMatch || quoteMatch) {
          event.preventDefault();
          event.stopPropagation();

          if (quoteMatch) {
            // Use ▎ (Left Half Block) for a thick, visible border instead of a slash
            const replacement = `${quoteMatch[1]}▎\u00A0`;
            const tr = view.state.tr.insertText(replacement, from - 1, from);
            const italicMark = view.state.schema.marks.italic;
            const colorMark = view.state.schema.marks.textColor;

            if (italicMark) {
              tr.addMark(from - 1, from + 1, italicMark.create());
              tr.setStoredMarks([italicMark.create()]);
            }
            if (colorMark) {
              // Color it gray so it looks like a real blockquote border
              tr.addMark(from - 1, from + 1, colorMark.create({ color: "gray" }));
            }
            view.dispatch(tr);
          } else {
            const replacement = `${bulletMatch![1]}•\u00A0`;
            const tr = view.state.tr.insertText(replacement, from - 1, from);
            view.dispatch(tr);
          }
          return true;
        }
      }
      return false;
    }
  }
});

const noteLinkPlugin = new Plugin({
  key: NOTE_LINK_KEY,
  // Rebuild decorations fresh from whichever state is being rendered.
  // Storing them in plugin state is what caused the
  // "Position 35 outside of fragment" crash: after a rapid run of
  // transactions (undo spam, column resize, etc.) the stale set from a
  // longer document could still be attached to a shorter one, and
  // ProseMirror threw when it tried to paint an inline decoration past
  // the end of the doc. Rebuilding on every render makes that impossible
  // — the positions always match the doc being rendered.
  props: {
    decorations(state: any) {
      return buildNoteLinkDecorations(state.doc);
    },
  },
});

// --- Search & Replace Plugin ---
const SearchPluginKey = new PluginKey("search-replace");

function getSearchDecorations(doc: any, matches: { from: number; to: number }[], currentIndex: number) {
  const decos: Decoration[] = [];
  matches.forEach((match, idx) => {
    const isCurrent = idx === currentIndex;
    decos.push(
      Decoration.inline(match.from, match.to, {
        class: isCurrent ? "search-match-current" : "search-match",
      })
    );
  });
  return DecorationSet.create(doc, decos);
}

const searchPlugin = new Plugin({
  key: SearchPluginKey,
  state: {
    init: () => DecorationSet.empty,
                                apply: (tr, oldState, _oldEditorState, newState) => {
                                  const meta = tr.getMeta(SearchPluginKey);
                                  if (meta) {
                                    return getSearchDecorations(newState.doc, meta.matches, meta.currentIndex);
                                  }
                                  return oldState.map(tr.mapping, tr.doc);
                                },
  },
  props: {
    decorations(state) {
      return this.getState(state);
    },
  },
});

const insertCallout = (editor: any) => ({
  title: "Callout",
  subtext: "Callout for emphasizing text",
  onItemClick: () => {
    insertOrUpdateBlockForSlashMenu(editor, {
      type: "callout",
      props: { icon: "💡", color: "gray" },
    } as any);
  },
  aliases: ["callout", "alert", "notification", "info", "warning", "tip", "note"],
  group: "Basic blocks",
  icon: <span className="text-base">💡</span>,
});

const IMAGE_WIDTH_PRESETS: { label: string; px: number | null; icon: any }[] = [
  { label: "Small (240px)",      px: 240,  icon: Square },
  { label: "Medium (400px)",     px: 400,  icon: RectangleHorizontal },
  { label: "Large (600px)",      px: 600,  icon: RectangleVertical },
  { label: "Full width (default)", px: null, icon: RotateCcw },
];

const PREVIEW_WIDTH_PX = 512;

type ImageMenuMode = "main" | "caption" | "rename";

interface ImageMenuState {
  x: number;
  y: number;
  blockId: string;
  url: string;
  originalUrl: string;
  lastCrop?: any;
  lastRotation?: number;
  caption: string;
  textAlignment: string;
  previewWidth: number | undefined;
  mode: ImageMenuMode;
}

const NoteBody = forwardRef<NoteBodyHandle, NoteBodyProps>(
  (
    {
      path,
      vaultPath,
      onLoaded,
      onSaved,
      onWordCountChange,
      onFrontmatterLoaded,
      onOpenNoteByPath,
      onImageClick,
    },
   ref
  ) => {
    const [isLoading, setIsLoading] = useState(true);
    const [locked, setLocked] = useState<{ salt: string } | null>(null);
    const lockedRef = useRef(false);
    const [unlockNonce, setUnlockNonce] = useState(0);
    const [unlockPw, setUnlockPw] = useState("");
    const [unlockErr, setUnlockErr] = useState<string | null>(null);
    const [unlockBusy, setUnlockBusy] = useState(false);

    const tryUnlock = async () => {
      if (!locked || !unlockPw || unlockBusy) return;
      setUnlockBusy(true);
      setUnlockErr(null);
      try {
        const k = await deriveKey(unlockPw, locked.salt);
        const { frontmatter } = parseNoteFile(await readTextFile(path));
        await decryptText(k, frontmatter.encIv as string, frontmatter.cipher as string);
        setSessionKey(locked.salt, k);
        setUnlockPw("");
        setUnlockNonce((n) => n + 1); // re-runs the load effect, which now decrypts
      } catch {
        setUnlockErr("Wrong password.");
      } finally {
        setUnlockBusy(false);
      }
    };
    const [findOpen, setFindOpen] = useState(false);
    const [findText, setFindText] = useState("");
    const [replaceText, setReplaceText] = useState("");
    const [matches, setMatches] = useState<{ from: number; to: number }[]>([]);
    const [currentIndex, setCurrentIndex] = useState(0);
    const [linkPickerOpen, setLinkPickerOpen] = useState(false);
    const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
    const [templateList, setTemplateList] = useState<NoteTemplate[]>([]);
    const [templateQuery, setTemplateQuery] = useState("");
    const [templateIdx, setTemplateIdx] = useState(0);
    const templateRefIdRef = useRef<string | null>(null);
    const [linkQuery, setLinkQuery] = useState("");
    const [linkIdx, setLinkIdx] = useState(0);
    useEffect(() => { setLinkIdx(0); }, [linkQuery, linkPickerOpen]);
    const [resolveLink, setResolveLink] = useState<{
      targetName: string;
      displayText: string;
    } | null>(null);
    const [allNotes, setAllNotes] = useState<NoteEntry[]>([]);
    const [loadingNotes, setLoadingNotes] = useState(false);
    const [pendingImageDelete, setPendingImageDelete] = useState<string[]>([]);
    const [pasteMenu, setPasteMenu] = useState<{
      url: string;
      x: number;
      y: number;
    } | null>(null);
    const pasteMenuRef = useRef<HTMLDivElement>(null);

    const [spellSuggestions, setSpellSuggestions] =
    useState<SpellSuggestionsState | null>(null);
    const spellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const spellRunRef = useRef(0);

    const [imageMenu, setImageMenu] = useState<ImageMenuState | null>(null);
    const [editingImage, setEditingImage] = useState<{
      blockId: string;
      url: string;
      originalUrl: string;
      lastCrop?: any;
      lastRotation?: number;
    } | null>(null);
    const [selectionMenu, setSelectionMenu] = useState<{ x: number; y: number } | null>(null);

    // ── Notion-style block multi-select (marquee) ──────────────────────
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const selectedRef = useRef<string[]>([]);
    const applySelection = useCallback((ids: string[]) => {
      selectedRef.current = ids;
      setSelectedIds(ids);
    }, []);
    const imageMenuRef = useRef<HTMLDivElement>(null);
    const captionInputRef = useRef<HTMLInputElement>(null);
    const renameInputRef = useRef<HTMLInputElement>(null);

    const [captionDraft, setCaptionDraft] = useState("");
    const [dragOverlay, setDragOverlay] = useState<{
      x: number;
      y: number;
      target: DropTarget;
      indicator?: { left: number; top: number; width: number; height?: number };
    } | null>(null);
    const [renameDraft, setRenameDraft] = useState("");
    const [renameError, setRenameError] = useState<string | null>(null);

    const frontmatterRef = useRef<Frontmatter>({});
    const isNewFileRef = useRef(false);
    const dirtyRef = useRef(false);
    const bracketTriggerRef = useRef(false);
    const disposedRef = useRef(false);

    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
    const saveBodyRef = useRef<() => Promise<void>>(async () => {});
    const lastSaveAtRef = useRef<number>(Date.now());

    const prevImageUrlsRef = useRef<Set<string>>(new Set());
    const handlingDeleteRef = useRef(false);

    // Set to true for a short window when the user presses Ctrl+Z /
    // Ctrl+Shift+Z / Ctrl+Y. BlockNote's `onChange` fires after the undo
    // transaction lands, so without this flag we'd compare the pre-undo
    // image set against the post-undo image set and wrongly conclude the
    // user deleted a photo. Undo is not a deletion.
    // The JSON fingerprint of the document as it looked right after the
    // initial load finished. BlockNote's `replaceBlocks` on load
    // pushes an "[empty] → [content]" entry onto the undo stack, so
    // pressing Ctrl+Z at the loaded state would empty the editor.
    // We detect that exact situation in the keydown handler below and
    // stop the keystroke before ProseMirror sees it. Any edit the user
    // makes changes the fingerprint, so undo works normally after that.
    const undoRedoRef = useRef(false);
    const undoRedoClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const loadedDocFingerprintRef = useRef<string | null>(null);

    const { mode: rawMode } = useNoteMode();
    const [noteLocked, setNoteLocked] = useState(false);
    const mode = noteLocked ? ("read" as const) : rawMode;
    const { theme } = useTheme();
    const bnTheme: "light" | "dark" = theme.mode === "light" ? "light" : "dark";



    const editor = useCreateBlockNote({
      schema: withMultiColumn(
        BlockNoteSchema.create().extend({
          blockSpecs: {
            callout: createCallout(),
                                        bookmark: createBookmark(),
                                        video: createVideo(),
                                        audio: createAudio(),
                                        scripture: createScripture(),
                                        attachment: createAttachment(),
                                        dmarchive: createDmArchive(),
                                        imagegallery: createImageGallery(),
                                        ...getPluginBlockSpecs(), // <--- Loads custom blocks from plugins!
          },
        })
      ),
      dropCursor: multiColumnDropCursor,
      dictionary: { ...locales.en, multi_column: multiColumnLocales.en },
      pasteHandler: ({ event, editor: ed, defaultPasteHandler }) => {
        const clipboardText = event.clipboardData?.getData("text/plain")?.trim();
        if (!clipboardText) return defaultPasteHandler();
        if (!URL_RE.test(clipboardText)) return defaultPasteHandler();
        const selected = ed.getSelectedText();
        if (!selected || selected.length === 0) return defaultPasteHandler();
        ed.createLink(clipboardText);
        ed.addStyles({ textColor: "blue", underline: true });
        return true;
      },
    });

    // Watch for undo/redo keypresses at the document level, in the
    // capture phase so we see them before ProseMirror's own keymap runs.
    // The flag stays true long enough for any debounced onChange to fire
    // and be processed; if the user keeps spamming Ctrl+Z, the timer is
    // refreshed on each press.
    useEffect(() => {
      // Find the nearest scrollable ancestor of the editor DOM and
      // pin its scrollTop to where it is right now. ProseMirror's undo
      // command ends with `scrollIntoView()`, which yanks the viewport
      // to wherever the restored cursor sits — annoying when you're
      // spamming Ctrl+Z to walk back through a dozen edits. We capture
      // the position before the undo runs and restore it two animation
      // frames later, after ProseMirror's scroll and any layout
      // corrections have landed.
      // Pin every scrollable ancestor of the editor for two frames so
      // ProseMirror's `scrollRectIntoView` (which writes scrollTop
      // directly on each scrolling ancestor during an undo) cannot
      // move the viewport. We override the instance-level scrollTop
      // accessor with a getter that returns the current value and a
      // setter that swallows writes. Two rAFs later we delete the
      // overrides, restoring the native accessor.
      const preserveScroll = () => {
        const tiptap: any = (editor as any)?._tiptapEditor;
        const dom: HTMLElement | null = tiptap?.view?.dom ?? null;
        if (!dom) return;

        // Collect every scrollable ancestor (usually just one).
        const targets: { el: HTMLElement; saved: number }[] = [];
        let node: HTMLElement | null = dom.parentElement;
        while (node) {
          const style = window.getComputedStyle(node);
          const scrollable =
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight;
          if (scrollable) {
            targets.push({ el: node, saved: node.scrollTop });
          }
          node = node.parentElement;
        }

        const winX = window.scrollX;
        const winY = window.scrollY;

        if (targets.length === 0 && winX === 0 && winY === 0) return;

        // Enforcement loop.
        //
        // Patching `el.scrollTop` only blocks direct `scrollTop = …`
        // writes. It does not block `scrollTo()`, `scrollBy()`,
        // `scrollIntoView()`, or the browser's native reflow scroll
        // adjustments — so those kept moving the viewport after we'd
        // "protected" it, producing the one-frame up-and-back.
        //
        // Reading back the *actual* scroll position on every rAF and
        // rewriting it when it drifts is the only technique that
        // catches every mover uniformly. rAF callbacks run before the
        // paint phase, so a correction applied in the same frame is
        // never visible to the user.
        const deadline = performance.now() + 220;

        const enforce = () => {
          for (const { el, saved } of targets) {
            if (el.scrollTop !== saved) {
              el.scrollTop = saved;
            }
          }
          if (window.scrollX !== winX || window.scrollY !== winY) {
            window.scrollTo(winX, winY);
          }
          if (performance.now() < deadline) {
            requestAnimationFrame(enforce);
          }
        };

        requestAnimationFrame(enforce);

        // Failsafe for backgrounded tabs where rAF may be throttled.
        setTimeout(() => {
          for (const { el, saved } of targets) {
            try {
              if (el.scrollTop !== saved) el.scrollTop = saved;
            } catch {}
          }
          try {
            if (window.scrollX !== winX || window.scrollY !== winY) {
              window.scrollTo(winX, winY);
            }
          } catch {}
        }, 240);
      };

      const onKeyDown = (e: KeyboardEvent) => {
        const ctrl = e.ctrlKey || e.metaKey;

        if (!wrapperRef.current?.contains(e.target as Node)) return;

        // Markdown input-rule scroll guard.
        //
        // Typing `---`, `*** `, or `___ ` turns the paragraph into a
        // horizontal rule. BlockNote/TipTap's rule is:
        //     /^(?:---|—-|___\s|\*\*\*\s)$/
        // Notice `---` has NO trailing `\s` — it fires the instant you
        // type the third hyphen, not on a following space. `***` and
        // `___` do require the trailing space.
        //
        // Either way a taller paragraph is swapped for a shorter HR and
        // ProseMirror's `scrollIntoView` yanks the viewport. Pin the
        // scroll *before* ProseMirror's input-rule handler sees this
        // keystroke so the override is in place when the transaction
        // dispatches.
        if (!ctrl) {
          try {
            const tiptap: any = (editor as any)._tiptapEditor;
            const state = tiptap?.state;
            const sel = state?.selection;
            const from = sel?.empty ? sel.from : -1;

            if (from >= 0) {
              if (e.key === "-" || e.key === "*" || e.key === "_") {
                // Third repetition: typing `-` after `--`, etc.
                const two = state.doc.textBetween(
                  Math.max(0, from - 2),
                                                  from,
                                                  "",
                                                  ""
                );
                if (two === e.key + e.key) preserveScroll();
              } else if (e.key === " " || e.key === "Enter") {
                // Trailing-space variant: `*** ` / `___ ` (and `--- `
                // defensively, in case BlockNote ever changes the rule
                // to require a space).
                const three = state.doc.textBetween(
                  Math.max(0, from - 3),
                                                    from,
                                                    "",
                                                    ""
                );
                if (
                  three === "---" ||
                  three === "***" ||
                  three === "___"
                ) {
                  preserveScroll();
                }
              }
            }
          } catch {}
          return;
        }

        const k = e.key.toLowerCase();
        if (k !== "z" && k !== "y") return;

        // Redo and Ctrl+Y always pass through — they can't empty the doc.
        const isRedo = e.shiftKey || k === "y";
        if (isRedo) {
          preserveScroll();
          undoRedoRef.current = true;
          if (undoRedoClearRef.current) clearTimeout(undoRedoClearRef.current);
          undoRedoClearRef.current = setTimeout(() => {
            undoRedoRef.current = false;
            undoRedoClearRef.current = null;
          }, 400);
          return;
        }

        // Plain Ctrl+Z. If the document currently matches the loaded
        // fingerprint, the next undo would unwind the initial load
        // transaction and leave an empty editor. Swallow the keystroke.
        if (loadedDocFingerprintRef.current !== null) {
          try {
            const current = JSON.stringify(
              editor.document.map((b: any) => ({
                type: b.type,
                props: b.props || {},
                content: b.content || [],
                children: b.children || [],
              }))
            );
            if (current === loadedDocFingerprintRef.current) {
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();
              return;
            }
          } catch {
            /* fingerprint failed — let the undo through */
          }
        }

        // Normal undo — keep the viewport pinned, then mark the flag
        // so the image-delete detector doesn't misread the resulting
        // change as a user deletion.
        preserveScroll();
        undoRedoRef.current = true;
        if (undoRedoClearRef.current) clearTimeout(undoRedoClearRef.current);
        undoRedoClearRef.current = setTimeout(() => {
          undoRedoRef.current = false;
          undoRedoClearRef.current = null;
        }, 400);
      };
      document.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("keydown", onKeyDown, true);
        if (undoRedoClearRef.current) {
          clearTimeout(undoRedoClearRef.current);
          undoRedoClearRef.current = null;
        }
      };
    }, [editor]);

    // Hide BlockNote's floating toolbar while a file block (image/video/...) is
    // selected. We toggle a body class and let CSS do the hiding, because the
    // toolbar is portaled and can't be reliably suppressed from the component.
    useEffect(() => {
      if (!editor) return;
      const FILE_TYPES = ["image", "video", "audio", "file"];
      const update = () => {
        let hide = false;
        try {
          const sel: any = (editor as any)._tiptapEditor?.state?.selection;
          if (sel?.node) hide = true;
          else hide = FILE_TYPES.includes(editor.getTextCursorPosition().block.type);
        } catch {
          /* ignore */
        }
        document.body.classList.toggle("bn-hide-file-toolbar", hide);
      };
      update();
      const unsub = editor.onSelectionChange(update);
      return () => {
        document.body.classList.remove("bn-hide-file-toolbar");
        if (typeof unsub === "function") unsub();
      };
    }, [editor]);

    const insertBlocksSmart = useCallback(
      (
        blocksToInsert: any[],
        explicitRefId?: string | null,
        explicitPlacement?: "before" | "after" | "nested"
      ): any[] => {
        if (!editor || blocksToInsert.length === 0) return [];
        try {
          // Prefer the caller-supplied reference block. It's captured
          // synchronously before any `await` (file pickers, etc.), so it
          // can't go stale the way `getTextCursorPosition()` can.
          let refBlock: any = null;
          if (explicitRefId) {
            try { refBlock = editor.getBlock(explicitRefId); } catch {}
          }
          if (!refBlock) {
            try {
              const cursor = editor.getTextCursorPosition?.();
              refBlock =
              cursor?.block || editor.document[editor.document.length - 1];
            } catch {
              refBlock = editor.document[editor.document.length - 1];
            }
          }
          if (!refBlock) return [];

          // Caller supplied an explicit placement — honor it verbatim. This
          // is what drag-and-drop uses to land the file exactly where the
          // cursor was released, whether that's at root level or inside a
          // column.
          if (explicitRefId && explicitPlacement) {
            try {
              const inserted = editor.insertBlocks(
                blocksToInsert,
                refBlock.id,
                explicitPlacement as any
              );
              return inserted || [];
            } catch (e) {
              console.warn(
                "[insert] explicit placement failed, falling back:",
                e
              );
            }
          }

          // ── Detect the enclosing column ──────────────────────────────
          // BlockNote doesn't expose parent pointers, so we look up the
          // block's DOM node and walk up to find the nearest column
          // ancestor. This is what lets us nest into the column the user
          // is actually looking at, even when a sibling column is empty.
          let enclosingColumnId: string | null = null;
          if (refBlock.type !== "column" && refBlock.type !== "columnList") {
            try {
              const blockEl = document.querySelector(
                `[data-id="${refBlock.id}"]`
              ) as HTMLElement | null;
              const colEl = blockEl?.closest(
                ".bn-block-column, [data-node-type='column']"
              ) as HTMLElement | null;
              if (colEl) {
                const cid = colEl.getAttribute("data-id");
                if (cid && cid !== refBlock.id) enclosingColumnId = cid;
              }
            } catch {}
          }

          // ── Inside a column ──────────────────────────────────────────
          // Do NOT use replaceBlocks on a block inside a column. Even a
          // successful replace makes BlockNote's multi-column extension
          // re-evaluate the whole column list; any sibling column whose
          // only content is an empty paragraph gets stripped, the now
          // single-column list is un-wrapped, and the image ends up at
          // the root — which is what the user saw as "the columns
          // disappeared and it became one big photo".
          //
          // Inserting the new blocks *alongside* the reference block
          // leaves every existing column (and its placeholder paragraph)
          // completely untouched, so the collapse pass never runs.
          if (enclosingColumnId) {
            const inserted = editor.insertBlocks(
              blocksToInsert,
              refBlock.id,
              "before"
            );
            return inserted || [];
          }

          // ── Structural refs (columnList / column as the cursor) ──────
          // Same reasoning as above: never replace a column or a
          // columnList. Nest into a column instead.
          if (refBlock.type === "columnList") {
            const firstColumn = refBlock.children?.[0];
            if (firstColumn) {
              const inserted = editor.insertBlocks(
                blocksToInsert,
                firstColumn.id,
                "nested" as any
              );
              return inserted || [];
            }
          }
          if (refBlock.type === "column") {
            const inserted = editor.insertBlocks(
              blocksToInsert,
              refBlock.id,
              "nested" as any
            );
            return inserted || [];
          }

          // ── Non-structural refs: existing behavior ───────────────────
          if (isEmptyParagraph(refBlock)) {
            try {
              const replaced = editor.replaceBlocks(
                [refBlock.id],
                blocksToInsert
              );
              return replaced?.insertedBlocks || [];
            } catch (e) {
              console.warn("[insert] replaceBlocks failed, falling back:", e);
            }
          }
          const inserted = editor.insertBlocks(
            blocksToInsert,
            refBlock,
            "after"
          );
          return inserted || [];
        } catch (e) {
          console.error("[insert] failed:", e);
          return [];
        }
      },
      [editor]
    );

    useEffect(() => {
      if (!editor) return;
      editor.isEditable = mode === "edit";
    }, [mode, editor]);

    useEffect(() => {
      if (!editor) return;
      const tiptap: any = (editor as any)._tiptapEditor;
      if (!tiptap) return;
      try {
        tiptap.registerPlugin(calloutInputRuleBlocker);
        tiptap.registerPlugin(noteLinkPlugin);
        tiptap.registerPlugin(searchPlugin);
        tiptap.registerPlugin(spellPlugin);
      } catch (e) {
        console.warn("[note-links] registerPlugin failed:", e);
      }
      // Deliberately no unregister on cleanup. Tiptap's unregister /
      // re-register cycle rebuilds the whole EditorState, which
      // re-initializes the undo history with whatever doc happens to be
      // current at that moment — that's what let Ctrl+Z walk past the
      // initial load and unload the note. The editor instance is thrown
      // away when this component unmounts anyway, so there's nothing to
      // clean up.
    }, [editor]);

    // Broken-link click detector.
    //
    // When the user clicks a [[wiki link]] whose target note doesn't
    // exist in the vault, open the Photos & files panel so the Link
    // errors bar is visible and they can Replace / Remove / Ignore it
    // there. Runs in the capture phase so it fires before whatever
    // handles the click today — if the target *does* exist, we simply
    // do nothing and let normal navigation happen.
    useEffect(() => {
      if (!editor) return;
      const el = wrapperRef.current;
      if (!el) return;

      const onClick = (e: MouseEvent) => {
        const t = e.target as HTMLElement | null;
        if (!t) return;
        const linkEl = t.closest(".note-link[data-note-name]") as HTMLElement | null;
        if (!linkEl) return;

        const targetName = linkEl.getAttribute("data-note-name");
        if (!targetName) return;

        // If the note list hasn't loaded yet, don't intercept — we can't
        // tell whether the target exists, and letting the default
        // navigation run is safer than opening the media panel for a
        // link that actually works.
        if (allNotes.length === 0) return;

        // Handle both bare "Note Name" and disambiguated "Category/Note Name"
        // links, matching the resolution the normal click handler uses.
        const slashIdx = targetName.indexOf("/");
        const catPart = slashIdx > 0 ? targetName.slice(0, slashIdx) : null;
        const basePart = slashIdx > 0 ? targetName.slice(slashIdx + 1) : targetName;

        let matches = catPart
          ? allNotes.filter((n) => n.categoryName === catPart && n.name === basePart)
          : allNotes.filter((n) => n.name === basePart);

        if (matches.length === 0) {
          matches = catPart
            ? allNotes.filter((n) => n.categoryName === catPart && n.title === basePart)
            : allNotes.filter((n) => n.title === basePart);
        }

        if (matches.length >= 1) return; // good link — leave it alone

        // Broken: swallow the click so nothing tries to open a missing
        // file, then open the media panel on this note.
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        window.dispatchEvent(
          new CustomEvent("open-note-media", { detail: { path } })
        );
      };

      el.addEventListener("click", onClick, true);
      return () => el.removeEventListener("click", onClick, true);
    }, [editor, allNotes, path]);

    // ── Right-click menu helpers ────────────────────────────────────────
    const closeImageMenu = () => setImageMenu(null);

    const backToMainMenu = () => {
      setImageMenu((prev) => (prev ? { ...prev, mode: "main" } : prev));
      setRenameError(null);
    };

    const applyImageWidth = (blockId: string, px: number | null) => {
      closeImageMenu();
      try {
        editor.updateBlock(blockId, {
          props: { previewWidth: px === null ? undefined : px } as any,
        });
      } catch (e) {
        console.error("[image-menu] updateBlock failed:", e);
      }
    };

    const applyImageAlignment = (
      blockId: string,
      alignment: "left" | "center" | "right"
    ) => {
      closeImageMenu();
      try {
        editor.updateBlock(blockId, {
          props: { textAlignment: alignment } as any,
        });
      } catch (e) {
        console.error("[image-menu] alignment failed:", e);
      }
    };

    const togglePreview = () => {
      if (!imageMenu) return;
      const has =
      typeof imageMenu.previewWidth === "number" &&
      imageMenu.previewWidth > 0;
      const next = has ? undefined : PREVIEW_WIDTH_PX;
      try {
        editor.updateBlock(imageMenu.blockId, {
          props: { previewWidth: next } as any,
        });
      } catch (e) {
        console.error("[image-menu] toggle preview failed:", e);
      }
      setImageMenu({ ...imageMenu, previewWidth: next, mode: "main" });
    };

    const enterCaptionMode = () => {
      if (!imageMenu) return;
      setCaptionDraft(imageMenu.caption);
      setImageMenu({ ...imageMenu, mode: "caption" });
    };

    const saveCaptionInline = () => {
      if (!imageMenu) return;
      try {
        editor.updateBlock(imageMenu.blockId, {
          props: { caption: captionDraft },
        });
      } catch (e) {
        console.error("[image-menu] caption save failed:", e);
      }
      setImageMenu({
        ...imageMenu,
        caption: captionDraft,
        mode: "main",
      });
    };

    const enterRenameMode = () => {
      if (!imageMenu) return;
      const abs = assetUrlToAbsolutePath(imageMenu.url);
      if (!abs) {
        return;
      }
      const fileName = abs.split(/[/\\]/).pop() || "";
      const base = fileName.replace(/\.[^.]+$/, "");
      setRenameDraft(base);
      setRenameError(null);
      setImageMenu({ ...imageMenu, mode: "rename" });
    };

    const saveRename = async () => {
      if (!imageMenu) return;
      const abs = assetUrlToAbsolutePath(imageMenu.url);
      if (!abs) {
        backToMainMenu();
        return;
      }

      const oldName = abs.split(/[/\\]/).pop() || "";
      const ext = oldName.match(/\.[^.]+$/)?.[0] || "";
      const dir = abs.substring(0, abs.length - oldName.length);

      const cleanBase = renameDraft
      .trim()
      .replace(/[\\/:*?"<>|]/g, "-")
      .replace(/\.[^.]+$/, "");
      if (!cleanBase) {
        setRenameError("Name can't be empty.");
        return;
      }

      const newName = `${cleanBase}${ext}`;
      if (newName === oldName) {
        backToMainMenu();
        return;
      }

      const sep = abs.includes("\\") ? "\\" : "/";
      const newAbs = `${dir}${sep}${newName}`;

      try {
        if (await fsExists(newAbs)) {
          setRenameError("A file with that name already exists.");
          return;
        }
        await fsRename(abs, newAbs);
      } catch (e: any) {
        console.error("[image-menu] rename failed:", e);
        setRenameError(e?.message ?? String(e));
        return;
      }

      const newUrl = convertFileSrc(newAbs);
      try {
        editor.updateBlock(imageMenu.blockId, {
          props: { url: newUrl } as any,
        });
      } catch (e) {
        console.error("[image-menu] url update failed:", e);
      }
      setImageMenu({ ...imageMenu, url: newUrl, mode: "main" });
      setRenameError(null);
    };

    const openImageExternal = (url: string) => {
      closeImageMenu();
      const abs = assetUrlToAbsolutePath(url);
      if (abs) {
        openPath(abs).catch((e) =>
        console.error("[image-menu] openPath failed:", e)
        );
        return;
      }
      if (/^https?:/i.test(url)) {
        openUrl(url).catch((e) =>
        console.error("[image-menu] openUrl failed:", e)
        );
      }
    };

    const copyImageUrl = async (url: string) => {
      closeImageMenu();
      try {
        await navigator.clipboard.writeText(url);
      } catch (e) {
        console.error("[image-menu] copy failed:", e);
      }
    };

    const downloadImage = async (url: string) => {
      closeImageMenu();
      try {
        const defaultName = guessImageFileName(url);
        const dest = await save({
          defaultPath: defaultName,
            filters: [
              {
                name: "Image",
                extensions: [
                  "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg",
                ],
              },
            ],
        });
        if (!dest) return;

        const abs = assetUrlToAbsolutePath(url);
        if (abs) {
          await copyFile(abs, dest);
          return;
        }

        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = new Uint8Array(await resp.arrayBuffer());
        await writeFile(dest, buf);
      } catch (e) {
        console.error("[image-menu] download failed:", e);
      }
    };

    const replaceImage = async (blockId: string) => {
      closeImageMenu();
      try {
        const picked = await open({
          multiple: false,
          filters: [
            {
              name: "Image",
              extensions: [
                "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg",
              ],
            },
          ],
        });
        if (!picked || typeof picked !== "string") return;
        const dest = await saveImageToNoteAssets(path, picked);
        const url = convertFileSrc(dest);
        editor.updateBlock(blockId, {
          props: { url } as any,
        });
      } catch (e) {
        console.error("[image-menu] replace failed:", e);
      }
    };

    const removeImageBlock = (blockId: string) => {
      closeImageMenu();
      try {
        editor.removeBlocks([blockId]);
      } catch (e) {
        console.error("[image-menu] removeBlocks failed:", e);
      }
    };

    // Close the image menu on outside click.
    useEffect(() => {
      if (!imageMenu) return;
      const onDown = (e: MouseEvent) => {
        if (imageMenuRef.current?.contains(e.target as Node)) return;
        setImageMenu(null);
      };
      document.addEventListener("mousedown", onDown);
      return () => document.removeEventListener("mousedown", onDown);
    }, [imageMenu]);

    useEffect(() => {
      if (!imageMenu) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        if (imageMenu.mode !== "main") return;
        setImageMenu(null);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    }, [imageMenu]);

    useEffect(() => {
      if (!imageMenu) return;
      if (imageMenu.mode === "caption") {
        const t = setTimeout(() => {
          captionInputRef.current?.focus();
          captionInputRef.current?.select();
        }, 0);
        return () => clearTimeout(t);
      }
      if (imageMenu.mode === "rename") {
        const t = setTimeout(() => {
          renameInputRef.current?.focus();
          renameInputRef.current?.select();
        }, 0);
        return () => clearTimeout(t);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [imageMenu?.mode, imageMenu?.blockId]);

    // ── Image right-click + left-drag handling ──────────────────────────
    const wrapperRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
      const el = wrapperRef.current;
      if (!el) return;
      if (mode !== "edit") return;

      let pending: {
        blockId: string;
        startX: number;
        startY: number;
        imgEl: HTMLImageElement;
      } | null = null;
      let ghostEl: HTMLDivElement | null = null;
      let indicatorEl: HTMLDivElement | null = null;
      let customDragActive = false;
      let hoveredEdge: { blockId: string; side: string } | null = null;

      const clearHighlights = () => {
        document
        .querySelectorAll<HTMLElement>("[data-drop-highlight]")
        .forEach((n) => {
          n.removeAttribute("data-drop-highlight");
          n.style.outline = "";
          n.style.outlineOffset = "";
        });
      };

      const hideIndicator = () => {
        if (indicatorEl) {
          indicatorEl.remove();
          indicatorEl = null;
        }
      };

      const showIndicator = (rect: DOMRect, side: "before" | "after") => {
        if (!indicatorEl) {
          indicatorEl = document.createElement("div");
          indicatorEl.style.position = "fixed";
          indicatorEl.style.height = "2px";
          indicatorEl.style.background = "#3b82f6";
          indicatorEl.style.zIndex = "9998";
          indicatorEl.style.pointerEvents = "none";
          indicatorEl.style.borderRadius = "1px";
          indicatorEl.style.boxShadow = "0 0 6px rgba(59,130,246,0.8)";
          document.body.appendChild(indicatorEl);
        }
        indicatorEl.style.left = `${rect.left}px`;
        indicatorEl.style.width = `${rect.width}px`;
        indicatorEl.style.top =
        side === "before" ? `${rect.top - 1}px` : `${rect.bottom - 1}px`;
      };

      const cleanup = () => {
        if (ghostEl) {
          ghostEl.remove();
          ghostEl = null;
        }
        hideIndicator();
        document.body.style.cursor = "";
        clearHighlights();
        customDragActive = false;
        if (hoveredEdge) {
          window.dispatchEvent(
            new CustomEvent(GALLERY_EDGE_HOVER_EVENT, {
              detail: { active: false },
            })
          );
          hoveredEdge = null;
        }
      };

      const blockIdFromImg = (img: HTMLImageElement): string | null => {
        const blockEl = img.closest("[data-id]") as HTMLElement | null;
        return blockEl?.getAttribute("data-id") || null;
      };

      const editorRootOf = (): HTMLElement | null =>
      (el.querySelector(".bn-editor") as HTMLElement | null) ||
      (el.querySelector(".ProseMirror") as HTMLElement | null);

      // Walk up from `start` looking for the nearest [data-id] block-outer,
      // skipping our own block and the column's own block-outer.
      //
      // When `boundary` is set (we're inside a column), the walk stops as
      // soon as it reaches that element — so a stray hover over the
      // column's padding can't accidentally resolve to the column-list
      // wrapper above it.
      const findBlockEl = (
        start: HTMLElement | null,
        editorRoot: HTMLElement,
        skipId: string,
        boundary: HTMLElement | null,
        excludeId: string | null
      ): HTMLElement | null => {
        let probe: HTMLElement | null = start;
        while (probe && editorRoot.contains(probe)) {
          if (boundary && probe === boundary) return null;
          const pid =
          probe.getAttribute && probe.getAttribute("data-id");
          if (pid && pid !== skipId && pid !== excludeId) return probe;
          probe = probe.parentElement;
        }
        return null;
      };

      const readColumnId = (col: HTMLElement): string | null =>
      col.getAttribute("data-id") ||
      (
        col.querySelector(":scope > [data-id]") as HTMLElement | null
      )?.getAttribute("data-id") ||
      (
        col.querySelector(
          '[data-node-type="blockOuter"][data-id]'
        ) as HTMLElement | null
      )?.getAttribute("data-id") ||
      null;

      const onContextMenu = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.tagName !== "IMG") return;
        const img = target as HTMLImageElement;
        if (!el.contains(img)) return;
        if (!img.closest('[data-content-type="image"]')) return;

        const blockId = blockIdFromImg(img);
        if (!blockId) return;

        e.preventDefault();
        e.stopPropagation();

        let caption = "";
        let textAlignment = "left";
        let previewWidth: number | undefined;
        let originalUrl = img.src;
        let lastCrop = undefined;
        let lastRotation = 0;
        try {
          const block = editor.getBlock(blockId);
          if (block) {
            const bp = block.props as Record<string, unknown>;
            caption = (bp?.caption as string) || "";
            textAlignment = (bp?.textAlignment as string) || "left";
            const pw = bp?.previewWidth as number | undefined;
            if (typeof pw === "number" && pw > 0) previewWidth = pw;

            if (typeof bp?.name === "string") {
              if (bp.name.startsWith("b64:")) {
                try {
                  const parsed = JSON.parse(atob(bp.name.slice(4)));
                  if (parsed.originalUrl) originalUrl = parsed.originalUrl;
                  if (parsed.lastCrop) lastCrop = parsed.lastCrop;
                  if (parsed.lastRotation) lastRotation = parsed.lastRotation;
                } catch (e) {}
              } else {
                try {
                  const parsed = JSON.parse(bp.name);
                  if (parsed.originalUrl) originalUrl = parsed.originalUrl;
                  if (parsed.lastCrop) lastCrop = parsed.lastCrop;
                  if (parsed.lastRotation) lastRotation = parsed.lastRotation;
                } catch (e) {
                  // Legacy fallback for old images
                  if (bp.name.startsWith("asset://") || bp.name.startsWith("http")) {
                    originalUrl = bp.name;
                  }
                }
              }
            }
          }
        } catch {}

        const W = 232;
        setImageMenu({
          x: Math.min(e.clientX, window.innerWidth - W - 8),
                     y: e.clientY,
                     blockId,
                     url: img.src,
                     originalUrl,
                     lastCrop,
                     lastRotation,
                     caption,
                     textAlignment,
                     previewWidth,
                     mode: "main",
        });
      };

      const onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement;
        if (target.tagName !== "IMG") return;
        const img = target as HTMLImageElement;
        if (!el.contains(img)) return;
        if (!img.closest('[data-content-type="image"]')) return;

        const blockId = blockIdFromImg(img);
        if (!blockId) return;

        pending = {
          blockId,
          startX: e.clientX,
          startY: e.clientY,
          imgEl: img,
        };
      };

      const onMouseMove = (e: MouseEvent) => {
        if (!pending) return;

        if (!ghostEl) {
          const dx = e.clientX - pending.startX;
          const dy = e.clientY - pending.startY;
          if (Math.abs(dx) + Math.abs(dy) < 8) return;

          customDragActive = true;

          ghostEl = document.createElement("div");
          ghostEl.style.position = "fixed";
          ghostEl.style.width = "96px";
          ghostEl.style.height = "72px";
          ghostEl.style.backgroundImage = `url("${pending.imgEl.src}")`;
          ghostEl.style.backgroundSize = "cover";
          ghostEl.style.backgroundPosition = "center";
          ghostEl.style.borderRadius = "6px";
          ghostEl.style.pointerEvents = "none";
          ghostEl.style.zIndex = "9999";
          ghostEl.style.opacity = "0.85";
          ghostEl.style.boxShadow = "0 8px 24px rgba(0,0,0,0.6)";
          ghostEl.style.border = "2px solid #3b82f6";
          document.body.appendChild(ghostEl);
          document.body.style.cursor = "grabbing";
        }

        ghostEl.style.left = `${e.clientX + 14}px`;
        ghostEl.style.top = `${e.clientY + 14}px`;

        const under = document.elementFromPoint(
          e.clientX,
          e.clientY
        ) as HTMLElement | null;
        clearHighlights();
        hideIndicator();

        const editorRoot = editorRootOf();
        if (!editorRoot || !under || !editorRoot.contains(under)) return;

        // Edge-zone detection: if the cursor is over a gallery edge "+"
        // strip, tell that gallery to highlight it and skip the usual
        // before/after insertion indicator — the drop will grow the grid.
        const edgeEl = under.closest(
          "[data-gallery-edge-side]"
        ) as HTMLElement | null;
        if (edgeEl) {
          const edgeBlockId = edgeEl.getAttribute("data-gallery-block-id");
          const edgeSide = edgeEl.getAttribute("data-gallery-edge-side");
          if (edgeBlockId && edgeSide) {
            if (
              !hoveredEdge ||
              hoveredEdge.blockId !== edgeBlockId ||
              hoveredEdge.side !== edgeSide
            ) {
              if (hoveredEdge) {
                window.dispatchEvent(
                  new CustomEvent(GALLERY_EDGE_HOVER_EVENT, {
                    detail: { active: false },
                  })
                );
              }
              window.dispatchEvent(
                new CustomEvent(GALLERY_EDGE_HOVER_EVENT, {
                  detail: {
                    active: true,
                    blockId: edgeBlockId,
                    side: edgeSide,
                  },
                })
              );
              hoveredEdge = { blockId: edgeBlockId, side: edgeSide };
            }
            edgeEl.setAttribute("data-drop-highlight", "1");
            edgeEl.style.outline = "2px solid #3b82f6";
            edgeEl.style.outlineOffset = "-2px";
            return;
          }
        } else if (hoveredEdge) {
          window.dispatchEvent(
            new CustomEvent(GALLERY_EDGE_HOVER_EVENT, {
              detail: { active: false },
            })
          );
          hoveredEdge = null;
        }

        const colEl = under.closest(
          ".bn-block-column, [data-node-type='column']"
        ) as HTMLElement | null;
        if (colEl) {
          colEl.setAttribute("data-drop-highlight", "1");
          colEl.style.outline = "2px solid #3b82f6";
          colEl.style.outlineOffset = "-2px";
        }

        const colId = colEl ? readColumnId(colEl) : null;
        const targetBlockEl = findBlockEl(
          under,
          editorRoot,
          pending.blockId,
          colEl,
          colId
        );

        if (targetBlockEl) {
          const rect = targetBlockEl.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          showIndicator(rect, e.clientY < midY ? "before" : "after");
        } else if (colEl) {
          // Empty area inside a column — hint that the image will land
          // at the end of that column's content.
          showIndicator(colEl.getBoundingClientRect(), "after");
        } else {
          // Empty area below the last top-level block.
          const last = editor.document[editor.document.length - 1];
          if (last && last.id !== pending.blockId) {
            const lastEl = document.querySelector(
              `[data-id="${last.id}"]`
            ) as HTMLElement | null;
            if (lastEl) showIndicator(lastEl.getBoundingClientRect(), "after");
          }
        }
      };

      const onMouseUp = (e: MouseEvent) => {
        if (!pending) return;
        const wasDragging = !!ghostEl;
        const blockId = pending.blockId;
        pending = null;
        cleanup();

        if (!wasDragging) return;

        // Resolve what we're over and grab the editor root FIRST — every
        // case below needs both of these.
        const under = document.elementFromPoint(
          e.clientX,
          e.clientY
        ) as HTMLElement | null;
        const editorRoot = editorRootOf();

        const clearSelection = () => {
          try {
            const tiptap: any = (editor as any)._tiptapEditor;
            if (!tiptap) return;
            const sel = tiptap.state.selection;
            if (sel?.node) {
              let moved = false;
              const $pos = tiptap.state.doc.resolve(sel.from);
              for (let d = $pos.depth; d > 0; d--) {
                if ($pos.node(d).isTextblock) {
                  tiptap.commands.setTextSelection($pos.before(d) + 1);
                  moved = true;
                  break;
                }
              }
              if (!moved) tiptap.commands.setTextSelection(1);
            }
          } catch (err) {
            try { (editor as any)._tiptapEditor?.commands?.setTextSelection(1); } catch {}
          }
        };

        if (!editorRoot || !under || !editorRoot.contains(under)) {
          clearSelection();
          return;
        }

        // ── Case 0a: dropped onto a gallery edge "+" zone ──────────
        // The note-body drag is a synthetic mouse drag, so it can't be
        // received as a real `drop` on the zone. Instead we detect the
        // edge zone under the cursor, hand the src off via a custom
        // event, and let the gallery grow the grid to receive it.
        const galleryEdgeEl = under.closest(
          "[data-gallery-edge-side]"
        ) as HTMLElement | null;
        if (galleryEdgeEl) {
          const edgeBlockId = galleryEdgeEl.getAttribute(
            "data-gallery-block-id"
          );
          const edgeSide = galleryEdgeEl.getAttribute(
            "data-gallery-edge-side"
          ) as "top" | "bottom" | "left" | "right" | null;
          const srcBlock = editor.getBlock(blockId);
          const imgSrc = ((srcBlock?.props as any)?.url as string) || "";
          if (edgeBlockId && edgeSide && imgSrc) {
            // Suppress the delete-prompt BEFORE the removal fires.
            // Otherwise handleContentChange runs while the flag is false
            // and treats the vanishing image block as a real deletion.
            handlingDeleteRef.current = true;

            window.dispatchEvent(
              new CustomEvent(GALLERY_EDGE_DROP_EVENT, {
                detail: {
                  blockId: edgeBlockId,
                  side: edgeSide,
                  src: imgSrc,
                  fromBlockId: "",
                  fromRow: -1,
                  fromCol: -1,
                },
              })
            );

            try {
              editor.removeBlocks([blockId]);
            } catch (err) {
              console.error(
                "[drag] removeBlocks after edge-fill failed:",
                err
              );
            }

            requestAnimationFrame(() => {
              try {
                prevImageUrlsRef.current = new Set(
                  collectImageUrls(editor.document)
                );
              } catch {}
              handlingDeleteRef.current = false;
            });
            clearSelection();
            return;
          }
        }


        // ── Case 0b: dropped onto a DM Archive block ────────────────
        const dmArchiveEl = under.closest('[data-content-type="dmarchive"]') as HTMLElement | null;
        if (dmArchiveEl) {
          const dmBlockEl = dmArchiveEl.closest("[data-id]");
          const dmBlockId = dmBlockEl?.getAttribute("data-id");
          const srcBlock = editor.getBlock(blockId);
          const imgSrc = ((srcBlock?.props as any)?.url as string) || "";
          if (dmBlockId && imgSrc) {
            window.dispatchEvent(
              new CustomEvent(`dmarchive-drop-${dmBlockId}`, {
                detail: { blockId: dmBlockId, paths: [imgSrc] },
              })
            );
            handlingDeleteRef.current = true;
            try {
              editor.removeBlocks([blockId]);
            } catch (err) {
              console.error("[drag] removeBlocks after dmarchive-fill failed:", err);
            }
            requestAnimationFrame(() => {
              try {
                prevImageUrlsRef.current = new Set(collectImageUrls(editor.document));
              } catch {}
              handlingDeleteRef.current = false;
            });
            clearSelection();
            return;
          }
        }

        // ── Case 0: dropped onto a gallery cell ─────────────────────
        // Hand the image over to the gallery via the shared move event,
        // then delete the original block. The gallery block listens for
        // this event and fills the target cell.
        const galleryCellEl = under.closest(
          "[data-gallery-block-id]"
        ) as HTMLElement | null;
        if (galleryCellEl) {
          const galleryBlockId = galleryCellEl.getAttribute(
            "data-gallery-block-id"
          );
          const gRow = Number(galleryCellEl.getAttribute("data-gallery-row"));
          const gCol = Number(galleryCellEl.getAttribute("data-gallery-col"));
          const srcBlock = editor.getBlock(blockId);
          const imgSrc = ((srcBlock?.props as any)?.url as string) || "";
          if (
            galleryBlockId &&
            Number.isFinite(gRow) &&
            Number.isFinite(gCol) &&
            imgSrc
          ) {
            window.dispatchEvent(
              new CustomEvent(GALLERY_MOVE_EVENT, {
                detail: {
                  fromBlockId: "",
                  fromRow: -1,
                  fromCol: -1,
                  toBlockId: galleryBlockId,
                  toRow: gRow,
                  toCol: gCol,
                  src: imgSrc,
                },
              })
            );
            // Suppress the "delete this photo?" prompt during the handoff.
            // The image block is about to vanish, but the URL now lives
            // inside the gallery's grid — so we shouldn't treat the
            // removal as a deletion. Re-snapshot prevImageUrls on the
            // next frame, after BlockNote has committed the gallery
            // update, then re-enable detection.
            handlingDeleteRef.current = true;
            try {
              editor.removeBlocks([blockId]);
            } catch (err) {
              console.error(
                "[drag] removeBlocks after gallery-fill failed:",
                err
              );
            }
            requestAnimationFrame(() => {
              try {
                prevImageUrlsRef.current = new Set(
                  collectImageUrls(editor.document)
                );
              } catch {}
              handlingDeleteRef.current = false;
            });
            clearSelection();
            return;
          }
        }

        const block = editor.getBlock(blockId);
        if (!block) return;

        const snapshot = {
          type: block.type,
          props: { ...(block.props as any) },
        };

        // Single helper for every placement. Insert first; only touch
        // the original if the insert succeeded; roll the insert back if
        // the removal fails so we never leave a duplicate behind.
        const moveTo = (
          refBlockOrId: any,
          placement: "before" | "after" | "nested"
        ): boolean => {
          let inserted: any[] | null = null;
          try {
            inserted = editor.insertBlocks(
              [snapshot as any],
              refBlockOrId,
              placement as any
            );
          } catch (err) {
            console.error("[drag] insertBlocks failed:", err);
            return false;
          }
          if (!inserted || inserted.length === 0) return false;
          try {
            editor.removeBlocks([blockId]);
          } catch (err) {
            console.error("[drag] removeBlocks failed, undoing insert:", err);
            try {
              editor.removeBlocks(inserted.map((b: any) => b.id));
            } catch {}
            return false;
          }
          return true;
        };

        const colEl = under.closest(
          ".bn-block-column, [data-node-type='column']"
        ) as HTMLElement | null;
        const colId = colEl ? readColumnId(colEl) : null;

        // ── Case 1: a sibling block is under the cursor ─────────────
        // Handles reorder-in-place AND cross-column moves uniformly:
        // BlockNote places the new block as a sibling of `targetBlock`
        // regardless of which column that target lives in.
        const targetBlockEl = findBlockEl(
          under,
          editorRoot,
          blockId,
          colEl,
          colId
        );
        if (targetBlockEl) {
          const targetId = targetBlockEl.getAttribute("data-id");
          const targetBlock = targetId ? editor.getBlock(targetId) : null;
          if (targetBlock) {
            const rect = targetBlockEl.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const side: "before" | "after" =
            e.clientY < midY ? "before" : "after";
            if (moveTo(targetBlock, side)) return;
          }
        }

        // ── Case 2: empty area inside a column ──────────────────────
        // Append to that column — unless we're already in it, in which
        // case there's nothing meaningful to reorder to.
        if (colEl) {
          const srcEl = document.querySelector(
            `[data-id="${blockId}"]`
          ) as HTMLElement | null;
          const srcCol = srcEl?.closest(
            ".bn-block-column, [data-node-type='column']"
          );
          if (colId && srcCol !== colEl) {
            if (moveTo(colId, "nested")) return;
          }
          clearSelection();
          return;
        }

        // ── Case 3: empty area below the last block ─────────────────
        const last = editor.document[editor.document.length - 1];
        if (last && last.id !== blockId) {
          if (moveTo(last, "after")) return;
        }

        clearSelection();
      };

      const onDragStart = (e: DragEvent) => {
        const target = e.target as HTMLElement;
        if (target.tagName !== "IMG") return;
        if (!el.contains(target)) return;
        // Let gallery cells start their own native drags.
        if (target.closest("[data-gallery-block-id]")) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      };

      const onDrop = (e: DragEvent) => {
        if (customDragActive) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        }
      };

      el.addEventListener("contextmenu", onContextMenu);
      el.addEventListener("mousedown", onMouseDown);
      el.addEventListener("dragstart", onDragStart, true);
      el.addEventListener("drop", onDrop, true);
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);

      return () => {
        el.removeEventListener("contextmenu", onContextMenu);
        el.removeEventListener("mousedown", onMouseDown);
        el.removeEventListener("dragstart", onDragStart, true);
        el.removeEventListener("drop", onDrop, true);
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        cleanup();
      };
    }, [editor, mode]);

    // ── Marquee (drag-to-select blocks) ─────────────────────────────────
    // Drag from empty space (the gutters / between blocks) to draw a
    // rectangle. Every top-level block it touches becomes selected.
    // Dragging that STARTS on a block's content is left alone so normal
    // text selection still works. Highlighting is done with an injected
    // <style> (see JSX) so ProseMirror re-renders can't wipe it.
    useEffect(() => {
      if (!editor || mode !== "edit") {
        if (selectedRef.current.length) applySelection([]);
        return;
      }

      const findScroller = (start: HTMLElement | null): HTMLElement | null => {
        let n: HTMLElement | null = start;
        while (n) {
          const oy = getComputedStyle(n).overflowY;
          if (oy === "auto" || oy === "scroll") return n;
          n = n.parentElement;
        }
        return null;
      };

      const blockEls = (): { id: string; el: HTMLElement }[] => {
        const root = wrapperRef.current;
        if (!root) return [];
        const out: { id: string; el: HTMLElement }[] = [];

        const walk = (blocks: any[]) => {
          for (const b of blocks) {
            const outer = root.querySelector(`.bn-block-outer[data-id="${b.id}"]`) as HTMLElement | null;
            if (outer) {
              const content = (outer.querySelector(".bn-block-content") as HTMLElement | null) || outer;
              out.push({ id: b.id, el: b.type === "columnList" ? outer : content });
            }
            if (Array.isArray(b.children)) {
              walk(b.children);
            }
          }
        };

        walk(editor.document as any[]);
        return out;
      };

      const INTERACTIVE =
      "input, textarea, select, button, a, .bn-block-content, .bn-side-menu, " +
      ".bn-toolbar, .bn-formatting-toolbar, [role='menu'], [role='dialog'], [data-no-marquee]";

      let drag: {
        scroller: HTMLElement;
        ax: number;
        ay: number;
        cx: number;
        cy: number;
        startCX: number;
        startCY: number;
        base: string[];
        active: boolean;
      } | null = null;

      // ── Custom Block Drag State ──────────────────────────────────────
      let blockDragPending: {
        startX: number;
        startY: number;
        ids: string[];
        blockEls: HTMLElement[];
      } | null = null;
      let blockGhostEl: HTMLDivElement | null = null;
      let blockIndicatorEl: HTMLDivElement | null = null;

      let box: HTMLDivElement | null = null;
      let raf = 0;

      const stopLoop = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };

      const rectClient = () => {
        const d = drag!;
        const sr = d.scroller.getBoundingClientRect();
        const curX = d.cx + d.scroller.scrollLeft - sr.left;
        const curY = d.cy + d.scroller.scrollTop - sr.top;
        const aX = d.ax - sr.left;
        const aY = d.ay - sr.top;
        const x1 = Math.min(aX, curX) - d.scroller.scrollLeft + sr.left;
        const x2 = Math.max(aX, curX) - d.scroller.scrollLeft + sr.left;
        const y1 = Math.min(aY, curY) - d.scroller.scrollTop + sr.top;
        const y2 = Math.max(aY, curY) - d.scroller.scrollTop + sr.top;
        return {
          left: Math.max(x1, sr.left),
              right: Math.min(x2, sr.left + d.scroller.clientWidth),
              top: Math.max(y1, sr.top),
              bottom: Math.min(y2, sr.bottom),
        };
      };

      const update = () => {
        if (!drag || !drag.active) return;
        const r = rectClient();
        if (!box) {
          box = document.createElement("div");
          box.style.cssText =
          "position:fixed;z-index:9990;pointer-events:none;border-radius:3px;" +
          "background:color-mix(in srgb, var(--c-accent, #3b82f6) 14%, transparent);" +
          "border:1px solid color-mix(in srgb, var(--c-accent, #3b82f6) 65%, transparent);";
          document.body.appendChild(box);
        }
        box.style.left = `${r.left}px`;
        box.style.top = `${r.top}px`;
        box.style.width = `${Math.max(0, r.right - r.left)}px`;
        box.style.height = `${Math.max(0, r.bottom - r.top)}px`;

        const hit: string[] = [];
        for (const { id, el } of blockEls()) {
          const b = el.getBoundingClientRect();
          if (b.right >= r.left && b.left <= r.right && b.bottom >= r.top && b.top <= r.bottom) {
            hit.push(id);
          }
        }
        const merged = drag.base.length ? Array.from(new Set([...drag.base, ...hit])) : hit;
        const cur = selectedRef.current;
        if (merged.length !== cur.length || merged.some((v, i) => v !== cur[i])) {
          applySelection(merged);
        }
      };

      const loop = () => {
        if (!drag) return;
        if (drag.active) {
          const sr = drag.scroller.getBoundingClientRect();
          const EDGE = 40;
          let dy = 0;
          if (drag.cy < sr.top + EDGE) dy = -Math.ceil((sr.top + EDGE - drag.cy) / 3);
          else if (drag.cy > sr.bottom - EDGE) dy = Math.ceil((drag.cy - (sr.bottom - EDGE)) / 3);
          if (dy) drag.scroller.scrollTop += Math.max(-30, Math.min(30, dy));
          update();
        }
        raf = requestAnimationFrame(loop);
      };

      const finish = () => {
        stopLoop();
        if (box) { box.remove(); box = null; }
        document.body.style.userSelect = "";
        drag = null;
      };

      const onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        const root = wrapperRef.current;
        const t = e.target as HTMLElement | null;
        if (!root || !t) return;

        if (t.closest("[data-no-marquee]")) return;

        // ── Resize handle intercept ─────────────────────────────────────
        // If the user grabbed a column resize grip, let the multi-column
        // extension handle the drag. Without this the marquee starts,
        // calls preventDefault(), and both things happen at once: the
        // resize is cancelled AND the blue selection box paints. We walk
        // up looking for a resize cursor because that's what the library
        // sets on its handles.
        {
          let probe: HTMLElement | null = t;
          while (probe) {
            const c = window.getComputedStyle(probe).cursor;
            if (c && c.includes("resize")) {
              if (selectedRef.current.length) applySelection([]);
              return;
            }
            probe = probe.parentElement;
          }
        }

        // ── Drag Handle Intercept ────────────────────────────────────────
        if (t.closest(".bn-side-menu")) {
          // The side menu sits outside the block, so find the block by probing
          // just to the right of the handle.
          const menuEl = t.closest(".bn-side-menu") as HTMLElement;
          const mr = menuEl.getBoundingClientRect();
          const probe = document.elementFromPoint(mr.right + 30, mr.top + mr.height / 2) as HTMLElement | null;
          const blockId =
          (probe?.closest(".bn-block-outer") as HTMLElement | null)?.getAttribute("data-id") || null;

          let idsToDrag: string[] = [];
          if (blockId && selectedRef.current.length > 1 && selectedRef.current.includes(blockId)) {
            // Multi-block drag: use our custom mover.
            idsToDrag = [...selectedRef.current];
          } else if (selectedRef.current.length) {
            // Single block: clear any stale marquee selection and let
            // BlockNote's native drag handle it.
            applySelection([]);
          }

          if (idsToDrag.length > 0) {
            blockDragPending = {
              startX: e.clientX,
              startY: e.clientY,
              ids: idsToDrag,
              blockEls: idsToDrag
              .map(id => document.querySelector(`.bn-block-outer[data-id="${id}"]`) as HTMLElement)
              .filter(Boolean),
            };

            // CRITICAL: Stop ProseMirror's native drag from starting!
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          return;
        }

        const scroller = findScroller(root);
        const inScroller = !!scroller && scroller.contains(t);
        const sr = scroller?.getBoundingClientRect();
        const onScrollbar = !!(scroller && sr && e.clientX > sr.left + scroller.clientWidth);

        const startsOnContent = !!t.closest(INTERACTIVE);

        if (!scroller || !inScroller || onScrollbar || startsOnContent) {
          if (selectedRef.current.length) applySelection([]);
          return;
        }

        const additive = e.shiftKey || e.ctrlKey || e.metaKey;
        drag = {
          scroller,
          ax: e.clientX + scroller.scrollLeft,
          ay: e.clientY + scroller.scrollTop,
          cx: e.clientX,
          cy: e.clientY,
          startCX: e.clientX,
          startCY: e.clientY,
          base: additive ? [...selectedRef.current] : [],
          active: false,
        };
        if (!additive && selectedRef.current.length) applySelection([]);

        e.preventDefault();
        try { (document.activeElement as HTMLElement | null)?.blur?.(); } catch {}
        raf = requestAnimationFrame(loop);
      };

      const onMouseMove = (e: MouseEvent) => {
        // ── Custom Block Drag Logic ──────────────────────────────────────
        if (blockDragPending) {
          if (!blockGhostEl) {
            const dx = e.clientX - blockDragPending.startX;
            const dy = e.clientY - blockDragPending.startY;
            if (Math.abs(dx) + Math.abs(dy) < 8) return;

            blockGhostEl = document.createElement("div");
            blockGhostEl.style.position = "fixed";
            blockGhostEl.style.background = "rgba(59, 130, 246, 0.15)";
            blockGhostEl.style.border = "2px solid #3b82f6";
            blockGhostEl.style.borderRadius = "4px";
            blockGhostEl.style.pointerEvents = "none";
            blockGhostEl.style.zIndex = "9999";
            blockGhostEl.style.opacity = "0.8";

            let minTop = Infinity, minLeft = Infinity, maxBottom = -Infinity, maxRight = -Infinity;
            for (const el of blockDragPending.blockEls) {
              const r = el.getBoundingClientRect();
              minTop = Math.min(minTop, r.top);
              minLeft = Math.min(minLeft, r.left);
              maxBottom = Math.max(maxBottom, r.bottom);
              maxRight = Math.max(maxRight, r.right);
            }
            blockGhostEl.style.width = `${maxRight - minLeft}px`;
            blockGhostEl.style.height = `${maxBottom - minTop}px`;

            document.body.appendChild(blockGhostEl);
            document.body.style.cursor = "grabbing";
          }

          blockGhostEl.style.left = `${e.clientX + 10}px`;
          blockGhostEl.style.top = `${e.clientY + 10}px`;

          if (blockIndicatorEl) {
            blockIndicatorEl.remove();
            blockIndicatorEl = null;
          }

          const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
          if (!under) return;
          const editorRoot = wrapperRef.current?.querySelector(".bn-editor") as HTMLElement;
          if (!editorRoot || !editorRoot.contains(under)) return;

          const targetBlockEl = under.closest("[data-id]") as HTMLElement | null;
          if (targetBlockEl) {
            const targetId = targetBlockEl.getAttribute("data-id");
            if (targetId && !blockDragPending.ids.includes(targetId)) {
              const rect = targetBlockEl.getBoundingClientRect();
              const midY = rect.top + rect.height / 2;
              const isAfter = e.clientY > midY;

              blockIndicatorEl = document.createElement("div");
              blockIndicatorEl.style.position = "fixed";
              blockIndicatorEl.style.height = "2px";
              blockIndicatorEl.style.background = "#3b82f6";
              blockIndicatorEl.style.zIndex = "9998";
              blockIndicatorEl.style.pointerEvents = "none";
              blockIndicatorEl.style.left = `${rect.left}px`;
              blockIndicatorEl.style.width = `${rect.width}px`;
              blockIndicatorEl.style.top = isAfter ? `${rect.bottom - 1}px` : `${rect.top - 1}px`;
              document.body.appendChild(blockIndicatorEl);
            }
          }
          return;
        }

        // ── Marquee Drag Logic ──────────────────────────────────────────
        if (!drag) return;
        drag.cx = e.clientX;
        drag.cy = e.clientY;
        if (!drag.active) {
          if (Math.abs(e.clientX - drag.startCX) + Math.abs(e.clientY - drag.startCY) < 5) return;
          drag.active = true;
          document.body.style.userSelect = "none";
          try { window.getSelection()?.removeAllRanges(); } catch {}
        }
        e.preventDefault();
        update();
      };

      const onMouseUp = (e: MouseEvent) => {
        // ── Custom Block Drag Drop ──────────────────────────────────────
        if (blockDragPending) {
          const pending = blockDragPending;
          blockDragPending = null;

          if (blockGhostEl) {
            blockGhostEl.remove();
            blockGhostEl = null;
            document.body.style.cursor = "";

            const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
            if (blockIndicatorEl) {
              blockIndicatorEl.remove();
              blockIndicatorEl = null;
            }

            if (under) {
              const editorRoot = wrapperRef.current?.querySelector(".bn-editor") as HTMLElement;
              if (editorRoot && editorRoot.contains(under)) {
                const targetBlockEl = under.closest("[data-id]") as HTMLElement | null;

                if (targetBlockEl) {
                  let targetId = targetBlockEl.getAttribute("data-id");
                  if (!targetId || pending.ids.includes(targetId)) return;

                  let placement: "before" | "after" | "nested" = "after";

                  const colEl = under.closest(".bn-block-column, [data-node-type='column']") as HTMLElement | null;

                  if (colEl) {
                    if (targetBlockEl === colEl) {
                      // Dropped directly on the column background
                      const rect = colEl.getBoundingClientRect();
                      const midY = rect.top + rect.height / 2;
                      placement = e.clientY > midY ? "after" : "before";
                      // If dropping in the middle, nest it inside the column
                      if (e.clientY > rect.top + 20 && e.clientY < rect.bottom - 20) {
                        placement = "nested";
                      }
                    } else {
                      // Dropped on a block inside a column
                      const rect = targetBlockEl.getBoundingClientRect();
                      const midY = rect.top + rect.height / 2;
                      placement = e.clientY > midY ? "after" : "before";
                    }
                  } else {
                    // Dropped on a normal block outside a column
                    const rect = targetBlockEl.getBoundingClientRect();
                    const midY = rect.top + rect.height / 2;
                    placement = e.clientY > midY ? "after" : "before";
                  }

                  const targetNode = editor.getBlock(targetId);
                  if (targetNode?.type === "column" && placement !== "nested") {
                    const parentListEl = targetBlockEl.parentElement?.closest(".bn-block-outer[data-id]");
                    if (parentListEl) {
                      targetId = parentListEl.getAttribute("data-id") || targetId;
                    }
                  } else if (targetNode?.type === "columnList" && placement !== "nested") {
                    // If trying to drop next to a column list, force it outside the list
                    targetId = targetNode.id;
                  }

                  const selectedBlocks = pending.ids.map(id => editor.getBlock(id)).filter(Boolean);

                  // Recursively strip IDs so BlockNote doesn't throw duplicate ID errors
                  const stripIds = (blocks: any[]): any[] => {
                    return blocks.map(b => {
                      const next: any = { type: b.type, props: { ...b.props } };
                      if (b.content !== undefined) next.content = b.content;
                      if (b.children !== undefined) next.children = stripIds(b.children);
                      return next;
                    });
                  };

                  const blocksToInsert = stripIds(selectedBlocks);

                  // Delay by 0ms to let the browser finish the mouseup event
                  // before we mutate the editor state.
                  setTimeout(() => {
                    try {
                      // CRITICAL FIX: Prevent columns from collapsing when emptied.
                      // If a column is going to be left completely empty by this move,
                      // insert an empty paragraph into it so BlockNote doesn't delete it.
                      const columnsToKeep = new Set<string>();
                      const blockToTargetForColumn: Record<string, string> = {};

                      pending.ids.forEach(id => {
                        const el = document.querySelector(`.bn-block-outer[data-id="${id}"]`);
                        const colEl = el?.closest(".bn-block-column, [data-node-type='column']");
                        if (colEl) {
                          const colId = colEl.getAttribute("data-id") || colEl.closest("[data-id]")?.getAttribute("data-id");
                          if (colId && !pending.ids.includes(colId)) {
                            const colBlock = editor.getBlock(colId);
                            if (colBlock && colBlock.children) {
                              const remaining = colBlock.children.filter((c: any) => !pending.ids.includes(c.id));
                              if (remaining.length === 0) {
                                columnsToKeep.add(colId);
                                blockToTargetForColumn[colId] = id; // Remember which block to insert before
                              }
                            }
                          }
                        }
                      });

                      columnsToKeep.forEach(colId => {
                        const targetBlockId = blockToTargetForColumn[colId];
                        if (targetBlockId) {
                          try {
                            // Use a Zero-Width Space (\u200B). Unlike \u00A0, the standard JS .trim()
                            // function DOES NOT remove \u200B. This forces BlockNote to see
                            // the column as "not empty" and prevents it from merging.
                            editor.insertBlocks(
                              [{ type: "paragraph", content: [{ type: "text", text: "\u200B", styles: {} }] }],
                              targetBlockId,
                              "before"
                            );
                          } catch (e) { console.warn("[drag] Failed to keep column alive", e); }
                        }
                      });

                      columnsToKeep.forEach(colId => {
                        try {
                          // Insert a non-breaking space so the column isn't considered "empty"
                          editor.insertBlocks(
                            [{ type: "paragraph", content: [{ type: "text", text: "\u00A0", styles: {} }] }],
                            colId,
                            "nested" as any
                          );
                        } catch (e) { console.warn("[drag] Failed to keep column alive", e); }
                      });

                      const inserted = editor.insertBlocks(blocksToInsert, targetId, placement as any);

                      // Place cursor in the first inserted block to clear the ProseMirror selection safely
                      if (inserted && inserted.length > 0) {
                        const first = inserted[0];
                        if (first.id) {
                          editor.setTextCursorPosition(first.id, "start");
                        }
                      }

                      // Now safely remove the originals
                      editor.removeBlocks(pending.ids);
                      applySelection([]);
                    } catch (err) {
                      console.error("[drag] block move failed:", err);
                    }
                  }, 0);
                }
              }
            }
          }
          return;
        }

        // ── Marquee Drag End ────────────────────────────────────────────
        if (!drag) return;
        const wasActive = drag.active;
        finish();
        if (wasActive) {
          try { window.getSelection()?.removeAllRanges(); } catch {}
        }
      };

      const onDragStart = (e: DragEvent) => {
        if (blockDragPending || blockGhostEl) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        }
      };

      const onKeyDown = (e: KeyboardEvent) => {
        const ids = selectedRef.current;
        if (!ids.length) return;
        const ae = document.activeElement as HTMLElement | null;
        if (ae && (ae.closest("input, textarea, [contenteditable='true']"))) return;

        const ctrl = e.ctrlKey || e.metaKey;
        const k = e.key.toLowerCase();

        if (e.key === "Escape") {
          e.preventDefault();
          applySelection([]);
          return;
        }

        const blocks = () =>
        ids.map((id) => editor.getBlock(id)).filter(Boolean) as any[];

        if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          e.stopPropagation();
          try {
            // Force the internal ProseMirror cursor to a safe position (start of doc)
            const tiptap = (editor as any)._tiptapEditor;
            if (tiptap) {
              tiptap.commands.setTextSelection(1);
            }
            editor.removeBlocks(ids);
          } catch (err) { console.error("[select] delete failed:", err); }
          applySelection([]);
          return;
        }
        if (ctrl && (k === "c" || k === "x")) {
          e.preventDefault();
          e.stopPropagation();
          (async () => {
            try {
              const md = await editor.blocksToMarkdownLossy(blocks());
              await navigator.clipboard.writeText(md);
            } catch (err) { console.error("[select] copy failed:", err); }
            if (k === "x") {
              try { editor.removeBlocks(ids); } catch {}
              applySelection([]);
            }
          })();
        }
      };

      const onContextMenu = (e: MouseEvent) => {
        if (selectedRef.current.length < 2) return;
        const t = e.target as HTMLElement;
        const blockOuter = t.closest('.bn-block-outer');
        if (blockOuter && selectedRef.current.includes(blockOuter.getAttribute('data-id') || '')) {
          e.preventDefault();
          e.stopPropagation();
          setSelectionMenu({ x: e.clientX, y: e.clientY });
        }
      };

      document.addEventListener("mousedown", onMouseDown, true);
      document.addEventListener("mousemove", onMouseMove, true);
      document.addEventListener("mouseup", onMouseUp, true);
      document.addEventListener("dragstart", onDragStart, true);
      document.addEventListener("keydown", onKeyDown, true);
      document.addEventListener("contextmenu", onContextMenu, true);

      return () => {
        document.removeEventListener("mousedown", onMouseDown, true);
        document.removeEventListener("mousemove", onMouseMove, true);
        document.removeEventListener("mouseup", onMouseUp, true);
        document.removeEventListener("dragstart", onDragStart, true);
        document.removeEventListener("keydown", onKeyDown, true);
        document.removeEventListener("contextmenu", onContextMenu, true);

        if (blockGhostEl) { blockGhostEl.remove(); blockGhostEl = null; }
        if (blockIndicatorEl) { blockIndicatorEl.remove(); blockIndicatorEl = null; }

        finish();
      };
    }, [editor, mode, applySelection]);

    // Drop the selection when switching notes.
    useEffect(() => { applySelection([]); }, [path, applySelection]);

    // If an image gallery is left node-selected (it stays "selected" after
    // you click a cell), clicking anywhere outside it should deselect it.
    // Bubble phase on purpose: if the click landed on editor text,
    // ProseMirror has already moved the selection and we do nothing.
    useEffect(() => {
      if (!editor) return;
      const onDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        const t = e.target as HTMLElement | null;
        if (!t) return;
        if (t.closest('[data-content-type="imagegallery"]')) return;
        if (t.closest("[data-gallery-block-id]")) return;
        try {
          const tiptap: any = (editor as any)._tiptapEditor;
          const state = tiptap?.state;
          const sel = state?.selection;
          if (!sel?.node || sel.node.type.name !== "imagegallery") return;

          // Find the textblock closest to the gallery and put the cursor there.
          let best = -1;
          let bestDist = Infinity;
          state.doc.descendants((n: any, pos: number) => {
            if (n.isTextblock) {
              const d = Math.abs(pos - sel.from);
              if (d < bestDist) { bestDist = d; best = pos + 1; }
              return false;
            }
          });
          if (best < 0) return;
          // Plain dispatch (no scrollIntoView) so the viewport doesn't jump.
          tiptap.view.dispatch(
            state.tr.setSelection(TextSelection.create(state.doc, best))
          );
        } catch {}
      };
      document.addEventListener("mousedown", onDown);
      return () => document.removeEventListener("mousedown", onDown);
    }, [editor]);

    // Close the right-click selection menu when clicking outside
    useEffect(() => {
      if (!selectionMenu) return;
      const onDown = () => setSelectionMenu(null);
      document.addEventListener("mousedown", onDown);
      return () => document.removeEventListener("mousedown", onDown);
    }, [selectionMenu]);

    const selectionCSS = useMemo(() => {
      if (selectedIds.length === 0) return "";
      const bg = "background-color: color-mix(in srgb, var(--c-accent, #3b82f6) 22%, transparent) !important; border-radius: 4px;";
      return selectedIds
      .map((id) => {
        const q = id.replace(/"/g, "");
        return (
          `.bn-block-outer[data-id="${q}"] > .bn-block > .bn-block-content,` +
          `.bn-block-outer[data-id="${q}"] > .bn-block-content{${bg}}` +
          `.bn-block-outer[data-id="${q}"]:has(> .bn-block > .bn-block-column-list),` +
          `.bn-block-outer[data-id="${q}"]:has(> .bn-block-column-list){outline:2px solid color-mix(in srgb, var(--c-accent, #3b82f6) 60%, transparent);outline-offset:2px;border-radius:4px;}`
        );
      })
      .join("\n");
    }, [selectedIds]);

    const deleteSelectedBlocks = () => {
      const ids = selectedRef.current;
      if (!ids.length) return;
      try {
        // Force the internal ProseMirror cursor to a safe position before deleting
        const tiptap = (editor as any)._tiptapEditor;
        if (tiptap) {
          tiptap.commands.setTextSelection(1);
        }
        editor.removeBlocks(ids);
        applySelection([]);
      } catch (err) {
        console.error("[select] delete failed:", err);
      }
    };

    const copySelectedBlocks = async () => {
      const blocks = selectedRef.current
      .map((id) => editor.getBlock(id))
      .filter(Boolean) as any[];
      try {
        await navigator.clipboard.writeText(await editor.blocksToMarkdownLossy(blocks));
      } catch (err) {
        console.error("[select] copy failed:", err);
      }
    };

    const applyFitToSelected = (fit: "contain" | "cover") => {
      const ids = selectedRef.current;
      ids.forEach(id => {
        const b = editor.getBlock(id);
        if (b?.type === "image") {
          editor.updateBlock(id, { props: { fit } });
        }
      });
    };

    // ── Save plumbing ───────────────────────────────────────────────────
    // The debounce is trailing-edge (wait for a pause) but capped by
    // MAX_DEBOUNCE_MS: if the user has been typing continuously without
    // pausing for that long, we force a flush anyway. Without the cap, a
    // writer who doesn't stop for thirty minutes never hits disk.
    const queueWrite = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = writeQueueRef.current.then(() => fn());
      writeQueueRef.current = run.then(
        () => undefined,
                                       () => undefined
      );
      return run;
    };

    const updateFrontmatterDirect = async (patch: Partial<Frontmatter>) => {
      if (disposedRef.current) return;
      await queueWrite(async () => {
        let raw: string | null = null;
        try { raw = await readTextFile(path); } catch { raw = null; }
        if (raw === null) {
          frontmatterRef.current = { ...frontmatterRef.current, ...patch };
          isNewFileRef.current = false;
          await ensureParentDir(path);
          await writeFileAtomic(path, serializeNoteFile(frontmatterRef.current, ""));
          lastSaveAtRef.current = Date.now();
          window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
          return;
        }
        const { frontmatter: onDisk, body } = parseNoteFile(raw);
        const merged: Frontmatter = { ...onDisk, ...patch };
        if ("locked" in patch) setNoteLocked(patch.locked === true);
        if (merged.freezeModified !== true) merged.modified = new Date().toISOString();
        for (const k of Object.keys(merged)) {
          if (merged[k] === "" || merged[k] === undefined || merged[k] === null) {
            delete merged[k];
          }
        }
        frontmatterRef.current = merged;
        try {
          await writeFileAtomic(path, serializeNoteFile(merged, body));
          lastSaveAtRef.current = Date.now();
          window.dispatchEvent(new CustomEvent("file-changed", { detail: { path } }));
        } catch (e) {
          console.error("Failed to update frontmatter", e);
        }
      });
    };

    const saveBody = async () => {
      if (!editor) return;
      if (disposedRef.current) return;
      try {
        if (lockedRef.current) return; // never save while locked
        const rawBody = await blocksToNoteBody(editor, editor.document);
        const withImgs = markdownImagesToRelativePaths(rawBody, noteDirOf(path));
        const withVideos = videoSrcsToRelativePaths(withImgs, noteDirOf(path));
        const withAudio = audioSrcsToRelativePaths(withVideos, noteDirOf(path));
        const withDm = dmarchiveSrcsToRelativePaths(withAudio, noteDirOf(path));
        const withGallery = imageGalleryToRelativePaths(withDm, noteDirOf(path));
        const body = htmlImagesToRelativePaths(withGallery, noteDirOf(path));
        const wordCount = countWords(body);
        onWordCountChange?.(wordCount);

        if (isNewFileRef.current && !body.trim()) return;

        // Prevent the file from being recreated if it was deleted while we were editing
        if (!isNewFileRef.current) {
          const stillExists = await fsExists(path);
          if (!stillExists) return;
        }

        let fm: Frontmatter = { ...frontmatterRef.current };
        try {
          const raw = await readTextFile(path);
          const { frontmatter: onDisk } = parseNoteFile(raw);
          fm = { ...onDisk, ...frontmatterRef.current };
        } catch {}

        if (fm.freezeModified !== true) {
          fm.modified = new Date().toISOString();
        }
        frontmatterRef.current = fm;

        await ensureParentDir(path);
        // Atomic, crash-safe write. Never touches the original until the
        // new content is fully staged in a sibling .tmp file.
        const encSalt = typeof fm.encSalt === "string" ? fm.encSalt : "";
        if (fm.encrypted === true && encSalt) {
          const k = getSessionKey(encSalt);
          if (!k) return; // locked: never overwrite the encrypted file
          const { iv, cipher } = await encryptText(k, body);
          fm = { ...fm, encIv: iv, cipher };
          frontmatterRef.current = fm;
          await writeFileAtomic(path, serializeNoteFile(fm, ""));
        } else {
          await writeFileAtomic(path, serializeNoteFile(fm, body));
        }
        lastSaveAtRef.current = Date.now();
        dirtyRef.current = false;
        onSaved?.();
        window.dispatchEvent(
          new CustomEvent("note-body-saved", { detail: { path } })
        );

        if (isNewFileRef.current) {
          isNewFileRef.current = false;
          const folder = noteDirOf(path);
          window.dispatchEvent(
            new CustomEvent("folder-changed", { detail: { path: folder } })
          );
        }
      } catch (e) {
        console.error("Failed to save note", e);
      }
    };

    saveBodyRef.current = saveBody;

    // ── Spell check scheduling ─────────────────────────────────────────
    // Debounced. Cancels any prior run via a monotonic id so a slow run
    // can't race a fast one and overwrite the newer decorations.
    const scheduleSpellcheck = useCallback(() => {
      if (spellTimerRef.current) {
        clearTimeout(spellTimerRef.current);
        spellTimerRef.current = null;
      }
      if (mode !== "edit" || !isSpellcheckEnabled()) return;

      const myRun = ++spellRunRef.current;
      spellTimerRef.current = setTimeout(async () => {
        spellTimerRef.current = null;
        if (myRun !== spellRunRef.current) return;
        const tiptap: any = (editor as any)?._tiptapEditor;
        if (!tiptap?.state?.doc) return;
        try {
          const ignored = Array.isArray(frontmatterRef.current.spellIgnore)
          ? (frontmatterRef.current.spellIgnore as string[])
          : [];
          const decos = await computeSpellDecorations(tiptap.state.doc, ignored);
          if (myRun !== spellRunRef.current) return;
          applySpellDecorations(tiptap.view, decos);
        } catch (e) {
          console.error("[spellcheck] run failed:", e);
        }
      }, 400);
    }, [editor, mode]);

    const scheduleSave = () => {
      dirtyRef.current = true;
      const overdue = Date.now() - lastSaveAtRef.current >= MAX_DEBOUNCE_MS;

      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

      if (overdue) {
        queueWrite(saveBodyRef.current);
        return;
      }

      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        queueWrite(saveBodyRef.current);
      }, DEBOUNCE_MS);
    };

    const flush = async () => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (disposedRef.current) return;
      if (!dirtyRef.current) {
        await writeQueueRef.current;
        return;
      }
      await queueWrite(saveBodyRef.current);
    };

    const insertImageBlocks = useCallback(
      (
        urls: string[],
        refId?: string | null,
        placement?: "before" | "after" | "nested"
      ) => {
        if (!editor || urls.length === 0) return;
        insertBlocksSmart(
          urls.map((url) => ({
            type: "image",
            props: { url, caption: "" },
          })),
          refId,
          placement
        );
      },
      [editor, insertBlocksSmart]
    );

    const saveAndInsertImageFiles = useCallback(
      async (files: File[]) => {
        const imageFiles = files.filter((f) => f.type.startsWith("image/"));
        if (imageFiles.length === 0) return;

        const urls: string[] = [];
        for (const file of imageFiles) {
          try {
            const ext = mimeToExt(file.type);
            const name =
            file.name && file.name !== "image.png" && file.name !== "blob"
            ? file.name
            : `pasted-${Date.now()}.${ext}`;
            const bytes = new Uint8Array(await file.arrayBuffer());
            const dest = await writeImageBytesToNoteAssets(path, bytes, name);
            urls.push(convertFileSrc(dest));
          } catch (e) {
            console.error("[image] save pasted image failed:", e);
          }
        }
        if (urls.length > 0) insertImageBlocks(urls);
      },
      [path, insertImageBlocks]
    );

    const saveAndInsertVideoFiles = useCallback(
      async (files: File[]) => {
        const videoFiles = files.filter((f) => f.type.startsWith("video/"));
        if (videoFiles.length === 0) return;

        for (const file of videoFiles) {
          try {
            const ext = (file.name.split(".").pop() || "mp4").toLowerCase();
            const name =
            file.name && file.name !== "blob" && !file.name.startsWith("image")
            ? file.name
            : `video-${Date.now()}.${ext}`;
            const bytes = new Uint8Array(await file.arrayBuffer());
            const dest = await writeImageBytesToNoteAssets(path, bytes, name);
            const url = convertFileSrc(dest);

            insertBlocksSmart([
              {
                type: "video",
                props: { src: url, caption: "", fileName: name },
              },
            ]);
          } catch (e) {
            console.error("[video] save pasted video failed:", e);
          }
        }
      },
      [path, insertBlocksSmart]
    );

    const saveAndInsertAudioFiles = useCallback(
      async (files: File[]) => {
        for (const file of files.filter((f) => f.type.startsWith("audio/"))) {
          try {
            const ext = (file.name.split(".").pop() || "mp3").toLowerCase();
            const name = file.name && file.name !== "blob" ? file.name : `audio-${Date.now()}.${ext}`;
            const bytes = new Uint8Array(await file.arrayBuffer());
            const dest = await writeImageBytesToNoteAssets(path, bytes, name);
            insertBlocksSmart([
              { type: "audio", props: { src: convertFileSrc(dest), caption: "", fileName: name } },
            ]);
          } catch (e) {
            console.error("[audio] save pasted audio failed:", e);
          }
        }
      },
      [path, insertBlocksSmart]
    );

    const saveAndInsertFilePaths = useCallback(
      async (paths: string[], target?: DropTarget | null) => {
        if (target?.kind === "dmarchive") {
          const imagePaths = paths.filter((p) => IMAGE_EXT_RE.test(p));
          if (imagePaths.length > 0) {
            window.dispatchEvent(
              new CustomEvent(`dmarchive-drop-${target.blockId}`, {
                detail: { blockId: target.blockId, paths: imagePaths },
              })
            );
          }
          const remaining = paths.filter((p) => !IMAGE_EXT_RE.test(p));
          if (remaining.length === 0) return;
          paths = remaining;
          target = null;
        }

        // ── Images ────────────────────────────────────────────────
        const imageUrls: string[] = [];
        for (const p of paths) {
          if (!IMAGE_EXT_RE.test(p)) continue;
          try {
            const dest = await saveImageToNoteAssets(path, p);
            imageUrls.push(convertFileSrc(dest));
          } catch (e) {
            console.error("[paste] save image from path failed:", p, e);
          }
        }

        if (imageUrls.length > 0) {
          if (target?.kind === "gallery" && imageUrls[0]) {
            // Gallery cells hold one image each. Fill the cell under the
            // cursor with the first image; any extra images fall through
            // to the default insert path so nothing is silently dropped.
            window.dispatchEvent(
              new CustomEvent(GALLERY_MOVE_EVENT, {
                detail: {
                  fromBlockId: "",
                  fromRow: -1,
                  fromCol: -1,
                  toBlockId: target.blockId,
                  toRow: target.row,
                  toCol: target.col,
                  src: imageUrls[0],
                },
              })
            );
            if (imageUrls.length > 1) {
              insertImageBlocks(imageUrls.slice(1), null);
            }
          } else if (target?.kind === "insert") {
            insertImageBlocks(imageUrls, target.refId, target.placement);
          } else {
            insertImageBlocks(imageUrls, null);
          }
        }

        // ── Videos ────────────────────────────────────────────────
        for (const p of paths) {
          if (!VIDEO_EXT_RE.test(p)) continue;
          try {
            const dest = await saveFileToNoteAssets(path, p);
            const url = convertFileSrc(dest);
            const fileName = dest.split(/[/\\]/).pop() || "video";
            insertBlocksSmart(
              [{ type: "video", props: { src: url, caption: "", fileName } }],
              target?.kind === "insert" ? target.refId : null,
              target?.kind === "insert" ? target.placement : undefined
            );
          } catch (e) {
            console.error("[paste] save video from path failed:", p, e);
          }
        }

        // ── Audio ─────────────────────────────────────────────────
        for (const p of paths) {
          if (!AUDIO_EXT_RE.test(p)) continue;
          try {
            const dest = await saveFileToNoteAssets(path, p);
            const url = convertFileSrc(dest);
            const fileName = dest.split(/[/\\]/).pop() || "audio";
            insertBlocksSmart(
              [{ type: "audio", props: { src: url, caption: "", fileName } }],
              target?.kind === "insert" ? target.refId : null,
              target?.kind === "insert" ? target.placement : undefined
            );
          } catch (e) {
            console.error("[paste] save audio from path failed:", p, e);
          }
        }

        // ── Everything else (zip, html, pdf…) → archived file card ──
        for (const p of paths) {
          if (IMAGE_EXT_RE.test(p) || VIDEO_EXT_RE.test(p) || AUDIO_EXT_RE.test(p)) continue;
          try {
            const dest = await saveFileToNoteAssets(path, p);
            const fileName = p.split(/[/\\]/).pop() || "file";
            insertBlocksSmart(
              [{
                type: "attachment",
                props: { src: attachmentRel(dest, path), caption: "", fileName },
              }],
              target?.kind === "insert" ? target.refId : null,
              target?.kind === "insert" ? target.placement : undefined
            );
          } catch (e) {
            console.error("[paste] save file from path failed:", p, e);
          }
        }
      },
      [path, insertImageBlocks, insertBlocksSmart]
    );

    // ── OS file drag-and-drop ────────────────────────────────────────
    // Tauri delivers OS-level drops (Nemo, Nautilus, Dolphin, Thunar,
    // Windows Explorer, Finder) via `onDragDropEvent`, bypassing the
    // webview's blocked native drop. We resolve the drop point to a
    // specific editor position so images land where the cursor was,
    // not always at the end of the document.
    useEffect(() => {
      if (isLoading) return;
      let unlisten: (() => void) | null = null;
      let cancelled = false;

      const editorRoot = () =>
      (wrapperRef.current?.querySelector(".bn-editor") as HTMLElement | null) ||
      (wrapperRef.current?.querySelector(".ProseMirror") as HTMLElement | null);

      const clientCoordsOf = (payload: any) => {
        const pos = payload?.position;
        if (!pos) return null;
        const dpr = window.devicePixelRatio || 1;
        return { x: pos.x / dpr, y: pos.y / dpr };
      };

      (async () => {
        try {
          const win = getCurrentWindow();
          const un = await win.onDragDropEvent((event) => {
            const payload: any = event.payload;
            const t = payload?.type;

            if (t === "leave" || t === "drop") {
              setDragOverlay(null);
            }

            if (t === "enter" || t === "over") {
              const c = clientCoordsOf(payload);
              if (!c) return;
              const root = editorRoot();
              const target = root ? resolveDropTarget(c.x, c.y, root) : null;

              // Compute the on-screen indicator.
              let indicator:
              | { left: number; top: number; width: number; height?: number }
              | undefined;

              if (target?.kind === "insert") {
                const el = root?.querySelector(
                  `[data-id="${target.refId}"]`
                ) as HTMLElement | null;
                if (el) {
                  const r = el.getBoundingClientRect();
                  indicator = {
                    left: r.left,
                    top:
                    target.placement === "nested"
                    ? r.top
                    : target.placement === "before"
                    ? r.top - 1
                    : r.bottom - 1,
                    width: r.width,
                    height: target.placement === "nested" ? r.height : 2,
                  };
                }
              } else if (target?.kind === "gallery") {
                const el = root?.querySelector(
                  `[data-gallery-block-id="${target.blockId}"][data-gallery-row="${target.row}"][data-gallery-col="${target.col}"]`
                ) as HTMLElement | null;
                if (el) {
                  const r = el.getBoundingClientRect();
                  indicator = {
                    left: r.left,
                    top: r.top,
                    width: r.width,
                    height: r.height,
                  };
                }
              } else if (target?.kind === "dmarchive") {
                const el = root?.querySelector(
                  `[data-id="${target.blockId}"]`
                ) as HTMLElement | null;
                if (el) {
                  const r = el.getBoundingClientRect();
                  indicator = {
                    left: r.left,
                    top: r.top,
                    width: r.width,
                    height: r.height,
                  };
                }
              }

              setDragOverlay({ x: c.x, y: c.y, target, indicator });
              return;
            }

            if (t === "drop") {
              const c = clientCoordsOf(payload);
              const root = editorRoot();
              const target =
              c && root ? resolveDropTarget(c.x, c.y, root) : null;
              const paths: string[] = Array.isArray(payload?.paths)
              ? payload.paths
              : [];
              if (paths.length === 0) return;

              const hit = c ? document.elementFromPoint(c.x, c.y) : null;
              const paneEl = wrapperRef.current?.closest("[data-pane]");
              if (paneEl && hit && !paneEl.contains(hit)) return;

              void saveAndInsertFilePaths(paths, target);
              return;
            }
          });
          if (cancelled) un();
          else unlisten = un;
        } catch (e) {
          console.warn("[dragdrop] could not register listener:", e);
        }
      })();

      return () => {
        cancelled = true;
        if (unlisten) unlisten();
        setDragOverlay(null);
      };
    }, [isLoading, saveAndInsertFilePaths]);


    useEffect(() => {
      if (isLoading) return;

      const handler = (e: ClipboardEvent) => {
        const target = e.target as Node | null;
        const wrapper = wrapperRef.current;
        if (!target || !wrapper || !wrapper.contains(target)) return;

        const el = target as HTMLElement;
        if (el.closest?.("input, textarea")) return;

        const cd = e.clipboardData;
        if (!cd) {
          return;
        }

        const collected: File[] = [];

        if (cd.items && cd.items.length > 0) {
          for (let i = 0; i < cd.items.length; i++) {
            const item = cd.items[i];

            if (item.kind !== "file") continue;
            if (!/^image\/|^video\/|^audio\//i.test(item.type)) continue;
              const f = item.getAsFile();
            if (f) collected.push(f);
          }
        }
        if (collected.length === 0 && cd.files && cd.files.length > 0) {
          for (let i = 0; i < cd.files.length; i++) {
            const f = cd.files[i];

            if (/^image\/|^video\/|^audio\//i.test(f.type)) collected.push(f);
          }
        }



        if (collected.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const imgs = collected.filter((f) => f.type.startsWith("image/"));
          const vids = collected.filter((f) => f.type.startsWith("video/"));
          if (imgs.length > 0) saveAndInsertImageFiles(imgs);
          if (vids.length > 0) saveAndInsertVideoFiles(vids);
          const auds = collected.filter((f) => f.type.startsWith("audio/"));
          if (auds.length > 0) saveAndInsertAudioFiles(auds);
          return;
        }

        // ── File-manager + screenshot-tool + URL paste ────────────────
        // Three cases handled here, in priority order:
        //
        //   1. Linux file managers (Nemo, Nautilus, Dolphin, Thunar)
        //      copy files as a `text/uri-list` payload.
        //   2. Screenshot tools (Flameshot, Spectacle, GNOME Screenshot)
        //      put raw PNG bytes on the clipboard.
        //   3. Plain-text URLs on the clipboard → show the bookmark /
        //      embed popup.
        //
        // WebKitGTK advertises the MIME types but refuses to hand the
        // page the data, so we fall back to Rust for the actual read.

        const uriListSync = cd.getData("text/uri-list");
        const plainSync = cd.getData("text/plain")?.trim() || "";

        const tryFromRaw = (raw: string): boolean => {
          const filePaths = parseUriList(raw);
          if (filePaths.length === 0) return false;
          e.preventDefault();
          e.stopPropagation();
          void saveAndInsertFilePaths(filePaths);
          return true;
        };

        // Sync path — works on WebKit/macOS/Windows. On WebKitGTK both
        // calls return "" so we fall through to the async chain.
        if (uriListSync && tryFromRaw(uriListSync)) return;
        if (/^file:\/\//i.test(plainSync) && tryFromRaw(plainSync)) return;

          // Does the paste event advertise a URI list? WebKitGTK always
          // does for a Nemo-style copy, even though it returns "".
          const hasUriListItem = !!(cd.items && Array.from(cd.items).some(
            (it) => it.kind === "string" && it.type === "text/uri-list"
          ));

        // ── URL → bookmark / embed popup ──────────────────────────────
        // Runs synchronously so the coordinate lookup uses the current
        // selection. Skip it if the paste is a file-manager copy.
        //
        // We normalize first so bare "x.com/user/status/123" pastes also
        // trigger the menu, then canonicalize so tracking params don't break
        // the metadata fetch downstream.
        const normalizedUrl = normalizeUrlInput(plainSync);
        if (!hasUriListItem && URL_RE.test(normalizedUrl)) {
          const tiptap: any = (editor as any)._tiptapEditor;
          if (tiptap) {
            const sel = tiptap.state.selection;
            if (sel && sel.empty) {
              e.preventDefault();
              e.stopPropagation();
              const { from } = sel;
              let coords: { left: number; bottom: number } = { left: 40, bottom: 40 };
              try {
                const c = tiptap.view.coordsAtPos(from);
                coords = { left: c.left, bottom: c.bottom };
              } catch {}
              setPasteMenu({
                url: canonicalizeUrl(normalizedUrl),
                           x: Math.min(Math.max(8, coords.left), window.innerWidth - 260),
                           y: Math.min(coords.bottom + 6, window.innerHeight - 160),
              });
              return;
            }
          }
        }

        // ── Async chain ──────────────────────────────────────────────
        // File-manager copy (uri-list present) or a binary paste with
        // no text (screenshot tool). Try each strategy in order; the
        // first that finds something wins.
        const likelyBinaryOrFile = hasUriListItem || plainSync.length === 0;
        if (likelyBinaryOrFile) {
          e.preventDefault();
          e.stopPropagation();
        }

        void (async () => {
          // Strategy 1: item.getAsString() per string item. Works on
          // some WebKitGTK builds; harmless where it doesn't.
          const stringItems: DataTransferItem[] = [];
          if (cd.items && cd.items.length > 0) {
            for (let i = 0; i < cd.items.length; i++) {
              const item = cd.items[i];
              if (item.kind !== "string") continue;
              if (item.type === "text/uri-list" || item.type === "text/plain") {
                stringItems.push(item);
              }
            }
          }
          stringItems.sort((a, b) =>
          a.type === "text/uri-list" ? -1 : b.type === "text/uri-list" ? 1 : 0
          );
          for (const item of stringItems) {
            const raw = await new Promise<string>((resolve) => {
              try {
                item.getAsString((s) => resolve(s || ""));
              } catch {
                resolve("");
              }
            });
            const filePaths = parseUriList(raw);
            if (filePaths.length > 0) {
              await saveAndInsertFilePaths(filePaths);
              return;
            }
          }

          // Strategy 2: Rust URI-list read. The one that works on
          // WebKitGTK for Nemo-style copies.
          try {
            const raw = await invoke<string>("read_clipboard_uri_list");
            const filePaths = parseUriList(raw);
            if (filePaths.length > 0) {
              await saveAndInsertFilePaths(filePaths);
              return;
            }
          } catch (err) {
            console.warn("[paste] rust URI-list fallback failed:", err);
          }

          // Strategy 3: Rust image-bytes read. Screenshot tools put
          // raw pixels on the clipboard, not a file path.
          try {
            const pngBytes = await invoke<number[] | null>(
              "read_clipboard_image_png"
            );
            if (!pngBytes || pngBytes.length === 0) return;
            const uint8 = new Uint8Array(pngBytes);
            const name = `pasted-${Date.now()}.png`;
            const dest = await writeImageBytesToNoteAssets(path, uint8, name);
            const url = convertFileSrc(dest);
            insertImageBlocks([url]);
          } catch (err) {
            console.warn("[paste] rust image fallback failed:", err);
          }
        })();
      };

      document.addEventListener("paste", handler, true);
      return () => document.removeEventListener("paste", handler, true);
    }, [isLoading, saveAndInsertImageFiles, saveAndInsertVideoFiles, saveAndInsertAudioFiles,
    saveAndInsertFilePaths, editor]);

    useEffect(() => {
      if (!pasteMenu) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setPasteMenu(null);
      };
        const onDown = (e: MouseEvent) => {
          if (pasteMenuRef.current?.contains(e.target as Node)) return;
          setPasteMenu(null);
        };
        document.addEventListener("keydown", onKey);
        document.addEventListener("mousedown", onDown);
        return () => {
          document.removeEventListener("keydown", onKey);
          document.removeEventListener("mousedown", onDown);
        };
    }, [pasteMenu]);

    const pasteAsText = (url: string) => {
      setPasteMenu(null);
      try {
        editor.insertInlineContent([{ type: "text", text: url, styles: {} }]);
      } catch (e) {
        console.error("[paste] insert text failed:", e);
      }
    };

    const pasteAsLink = async (
      url: string,
      linkMode: "bookmark" | "embed"
    ) => {
      setPasteMenu(null);

      const canonical = canonicalizeUrl(url);
      const platform = detectPlatform(canonical);

      const fallbackTitle = humanizeUrlTitle(canonical) || canonical;

      try {
        const inserted = insertBlocksSmart([
          {
            type: "bookmark",
            props: {
              url: canonical,
              title: fallbackTitle,
              description: "",
              icon: "",
              image: "",
              mode: linkMode,
              meta: platform?.label || "",
            },
          },
        ]);
        const newId = inserted?.[0]?.id;
        if (!newId) return;

        try {
          const meta = await fetchEnrichedMetadata(canonical);

          editor.updateBlock(newId, {
            props: {
              url: canonical,
              title: meta.title || fallbackTitle,
              description: meta.description || "",
              icon: meta.icon || "",
              image: meta.image || "",
              mode: linkMode,
              meta: meta.meta || platform?.label || "",
            },
          });
        } catch (err) {
          console.warn("[bookmark] enrichment failed:", err);
        }
      } catch (e) {
        console.error("[paste] insert link block failed:", e);
      }
    };

    useEffect(() => {
      let isMounted = true;
      async function load() {
        try {
          setIsLoading(true);
          let raw: string;
          isNewFileRef.current = false;
          dirtyRef.current = false;
          disposedRef.current = false;

          try {
            raw = await readTextFile(path);
          } catch {
            isNewFileRef.current = true;
            raw = `---\ncreated: ${new Date().toISOString()}\n---\n\n`;
            const jd = journalDayFromPath(path);
            if (jd) raw += await getDefaultTemplateBody(noteDirOf(path), { date: jd });
          }

          const parsedFile = parseNoteFile(raw);
          const frontmatter = parsedFile.frontmatter;
          let body = parsedFile.body;
          if (isEncryptedFm(frontmatter)) {
            const salt = frontmatter.encSalt as string;
            const k = getSessionKey(salt);
            let ok = false;
            if (k) {
              try {
                body = await decryptText(k, frontmatter.encIv as string, frontmatter.cipher as string);
                ok = true;
              } catch {}
            }
            if (!ok) {
              frontmatterRef.current = frontmatter;
              onFrontmatterLoaded?.(frontmatter);
              lockedRef.current = true;
              if (isMounted) setLocked({ salt });
              return;
            }
          }
          lockedRef.current = false;
          if (isMounted) setLocked(null);
          if (isMounted) setNoteLocked(frontmatter.locked === true);
          frontmatterRef.current = frontmatter;
          onFrontmatterLoaded?.(frontmatter);
          onWordCountChange?.(countWords(body));

          const withImgs = htmlImagesToAssetUrls(
            markdownImagesToAssetUrls(healAssetUrls(body, path), noteDirOf(path)),
                                                 noteDirOf(path)
          );
          const withVideos = videoSrcsToAssetUrls(withImgs, noteDirOf(path));
          const withAudio = audioSrcsToAssetUrls(withVideos, noteDirOf(path));
          const withDmArchives = dmarchiveSrcsToAssetUrls(
            withAudio,
            noteDirOf(path)
          );
          const withGalleries = imageGalleryToAssetUrls(
            withDmArchives,
            noteDirOf(path)
          );
          const blocks = await noteBodyToBlocks(editor, withGalleries);
          if (isMounted && editor) {
            editor.replaceBlocks(
              editor.document,
              blocks.length ? blocks : [{ type: "paragraph" }]
            );
            // Nuke the undo/redo stack that the initial `replaceBlocks`
            // populated. Without this, Ctrl+Z eventually unwinds past the
            // load transaction and lands on an empty doc, which looks
            // like the note "deleted itself."
            try {
              const tiptap: any = (editor as any)._tiptapEditor;
              tiptap?.commands?.clearHistory?.();
            } catch {}
            // BlockNote auto-selects the first block after replaceBlocks.
            // If that block is a void block like our gallery, it stays
            // NodeSelected — and blur() only removes focus, it doesn't
            // clear the selection. We have to move the *selection* into
            // a real text block.
            try {
              const tiptap: any = (editor as any)._tiptapEditor;
              const state = tiptap?.state;
              if (state?.selection?.node) {
                const findTextblockId = (bs: any[]): string | null => {
                  for (const b of bs) {
                    if (b.type === "paragraph" || b.type === "heading") {
                      return b.id;
                    }
                    if (Array.isArray(b.children)) {
                      const found = findTextblockId(b.children);
                      if (found) return found;
                    }
                  }
                  return null;
                };
                let textblockId = findTextblockId(editor.document);
                if (!textblockId) {
                  // All-void doc (e.g. just a gallery). Insert a trailing
                  // empty paragraph purely in memory — it won't survive
                  // serialization since empty paragraphs are stripped —
                  // but it gives us a valid cursor position and clears
                  // the NodeSelection.
                  const last = editor.document[editor.document.length - 1];
                  if (last) {
                    try {
                      const inserted = editor.insertBlocks(
                        [{ type: "paragraph" }],
                        last.id,
                        "after"
                      );
                      textblockId = inserted?.[0]?.id ?? null;
                    } catch {}
                  }
                }
                if (textblockId) {
                  try {
                    editor.setTextCursorPosition(textblockId, "start");
                  } catch {}
                }
              }
            } catch {}
            prevImageUrlsRef.current = new Set(
              collectImageUrls(editor.document)
            );
            try {
              loadedDocFingerprintRef.current = JSON.stringify(
                editor.document.map((b: any) => ({
                  type: b.type,
                  props: b.props || {},
                  content: b.content || [],
                  children: b.children || [],
                }))
              );
            } catch {
              loadedDocFingerprintRef.current = null;
            }
            onLoaded?.();
          }
        } catch (e) {
          console.error("Failed to load note", e);
        } finally {
          if (isMounted) setIsLoading(false);
        }
      }
      load();
      return () => {
        isMounted = false;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path, editor, unlockNonce]);

    useEffect(() => {
      return () => {
        if (disposedRef.current) return;
        flush();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path]);

    useEffect(() => {
      const handler = (e: Event) => {
        const detail = (e as CustomEvent).detail as { path?: string } | undefined;
        if (detail?.path !== path) return;
        (async () => {
          try {
            const raw = await readTextFile(path);
            const { frontmatter } = parseNoteFile(raw);
            frontmatterRef.current = { ...frontmatter };
          } catch {}
        })();
      };
      window.addEventListener("note-frontmatter-changed", handler);
      return () => window.removeEventListener("note-frontmatter-changed", handler);
    }, [path]);

    useEffect(() => {
      try {
        const raw = sessionStorage.getItem(`pendingImgDel:${path}`);
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr) && arr.length) {
            setPendingImageDelete(arr);
            handlingDeleteRef.current = true;
          }
        }
      } catch {}
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path]);

    useEffect(() => {
      try {
        if (pendingImageDelete.length) {
          sessionStorage.setItem(
            `pendingImgDel:${path}`,
            JSON.stringify(pendingImageDelete)
          );
        } else {
          sessionStorage.removeItem(`pendingImgDel:${path}`);
        }
      } catch {}
    }, [pendingImageDelete, path]);

    const paneActive = usePaneActive();
    const paneActiveRef = useRef(paneActive);
    paneActiveRef.current = paneActive;

    // 1. Ctrl+F (Find) & Ctrl+R (Replace) listener
    useEffect(() => {
      const handleKeyDown = (e: KeyboardEvent) => {
        if (!paneActiveRef.current) return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          e.stopPropagation();
          setFindOpen(true);
          setTimeout(() => {
            document.getElementById('find-input')?.focus();
            (document.getElementById('find-input') as HTMLInputElement)?.select();
          }, 50);
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
          e.preventDefault();
          e.stopPropagation();
          setFindOpen(true);
          setTimeout(() => {
            document.getElementById('replace-input')?.focus();
            (document.getElementById('replace-input') as HTMLInputElement)?.select();
          }, 50);
        }
        if (e.key === 'Escape' && findOpen) {
          setFindOpen(false);
        }
      };
      window.addEventListener('keydown', handleKeyDown, true);
      return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [findOpen]);

    // 2. Search logic
    useEffect(() => {
      if (!editor || !findOpen) return;
      if (!findText) {
        setMatches([]);
        return;
      }
      const state = editor._tiptapEditor.state;
      const results: { from: number; to: number }[] = [];

      state.doc.descendants((node: any, pos: number) => {
        if (node.isText) {
          const text = node.text;
          let index = text.indexOf(findText);
          while (index !== -1) {
            results.push({
              from: pos + index,
              to: pos + index + findText.length,
            });
            index = text.indexOf(findText, index + 1);
          }
        }
      });

      setMatches(results);
      if (results.length > 0) {
        setCurrentIndex(0);
        scrollToMatch(results[0]);
      } else {
        setCurrentIndex(-1);
      }
    }, [findText, findOpen, editor]);

    // 3. Update Decorations
    useEffect(() => {
      if (!editor || !findOpen) return;
      const tiptap: any = editor._tiptapEditor;
      const tr = tiptap.state.tr.setMeta(SearchPluginKey, {
        matches,
        currentIndex,
      });
      tiptap.view.dispatch(tr);
    }, [matches, currentIndex, findOpen, editor]);

    // 4. Clear Highlights when closed
    useEffect(() => {
      if (!editor) return;
      if (!findOpen) {
        const tiptap: any = editor._tiptapEditor;
        const tr = tiptap.state.tr.setMeta(SearchPluginKey, { matches: [], currentIndex: -1 });
        tiptap.view.dispatch(tr);
      }
    }, [findOpen, editor]);

    const scrollToMatch = (match: { from: number; to: number }) => {
      if (!editor) return;
      const tiptap: any = editor._tiptapEditor;
      try {
        const view = tiptap.view;
        const coords = view.coordsAtPos(match.from);

        let container = view.dom.parentElement;
        while (container) {
          const style = window.getComputedStyle(container);
          if (style.overflowY === 'auto' || style.overflowY === 'scroll') break;
          container = container.parentElement;
        }
        if (!container) container = document.documentElement;

        const containerRect = container.getBoundingClientRect();
        if (coords.top < containerRect.top || coords.bottom > containerRect.bottom) {
          const scrollOffset = coords.top - containerRect.top - (containerRect.height / 2);
          container.scrollBy({ top: scrollOffset, behavior: 'smooth' });
        }
      } catch (e) {}
    };

    const replaceCurrent = () => {
      if (matches.length === 0 || currentIndex < 0 || currentIndex >= matches.length) return;
      const match = matches[currentIndex];
      const tiptap: any = editor._tiptapEditor;
      tiptap.chain().focus().insertContentAt({ from: match.from, to: match.to }, replaceText).run();
    };

    const replaceAll = () => {
      if (matches.length === 0) return;
      const tiptap: any = editor._tiptapEditor;
      // Replace from back to front to avoid shifting indices
      const sortedMatches = [...matches].sort((a, b) => b.from - a.from);
      let chain = tiptap.chain();
      for (const match of sortedMatches) {
        chain = chain.insertContentAt({ from: match.from, to: match.to }, replaceText);
      }
      chain.run();
    };

    useImperativeHandle(ref, () => ({
      flush,
      dispose: () => {
        disposedRef.current = true;
      },
      rearm: () => {
        disposedRef.current = false;
      },
      updateFrontmatter: updateFrontmatterDirect,
      renameTopic: (id: string, title: string) => {
        editor.updateBlock(id, { content: title });
      },
      // withNotes also deletes everything up to the next Heading 1.
      removeTopic: (id: string, withNotes: boolean) => {
        const doc: any[] = editor.document;
        const start = doc.findIndex((b) => b.id === id);
        if (start < 0) return;
        if (!withNotes) {
          // Removing a block also removes what is indented under it,
          // so a heading with children becomes plain text instead.
          if (doc[start].children?.length) editor.updateBlock(id, { type: "paragraph" });
          else if (doc.length === 1) editor.replaceBlocks(doc, [{ type: "paragraph" }]);
          else editor.removeBlocks([id]);
          return;
        }
        let end = start + 1;
        while (end < doc.length && !(doc[end].type === "heading" && doc[end].props.level === 1)) end++;
        const gone = doc.slice(start, end);
        if (gone.length === doc.length) editor.replaceBlocks(gone, [{ type: "paragraph" }]);
        else editor.removeBlocks(gone);
      },
      // Appends a Heading 1 at the end of the note; used by Abba topics.
      addTopic: (title: string) => {
        const last = editor.document[editor.document.length - 1];
        const [added] = editor.insertBlocks(
          [{ type: "heading", props: { level: 1 }, content: title }, { type: "paragraph" }],
          last, "after");
        return added.id;
      },
    }));

    // Register with the app-wide flusher so window-close saves us.
    useEffect(() => {
      const unreg = registerFlusher(() => flush());
      return unreg;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ── Spell check: run on entry to edit mode, clear in read mode ─────
    useEffect(() => {
      if (!editor) return;
      const tiptap: any = (editor as any)._tiptapEditor;
      if (!tiptap?.view) return;
      if (mode !== "edit" || !isSpellcheckEnabled()) {
        clearSpellDecorations(tiptap.view);
        if (spellTimerRef.current) {
          clearTimeout(spellTimerRef.current);
          spellTimerRef.current = null;
        }
        return;
      }
      scheduleSpellcheck();
    }, [editor, mode, scheduleSpellcheck]);

    // Re-run when the user adds/removes a word, or toggles the setting.
    useEffect(() => {
      const handler = () => scheduleSpellcheck();
      window.addEventListener("spellcheck-changed", handler);
      return () =>
      window.removeEventListener("spellcheck-changed", handler);
    }, [scheduleSpellcheck]);

    // Clean up the pending timer on unmount.
    useEffect(() => {
      return () => {
        if (spellTimerRef.current) {
          clearTimeout(spellTimerRef.current);
          spellTimerRef.current = null;
        }
      };
    }, []);

    // ── Right-click a squiggle → show suggestions ──────────────────────
    useEffect(() => {
      if (!editor || mode !== "edit") return;
      const el = wrapperRef.current;
      if (!el) return;

      const onCtx = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (!target.classList?.contains("spell-error")) return;
        const word = target.getAttribute("data-word");
        if (!word) return;

        const tiptap: any = (editor as any)._tiptapEditor;
        const view = tiptap?.view;
        if (!view) return;

        // Find the inline range of the marked span within the doc.
        let from = -1;
        try {
          from = view.posAtDOM(target, 0);
        } catch {
          return;
        }
        if (from < 0) return;
        const to = from + word.length;

        e.preventDefault();
        e.stopPropagation();
        setSpellSuggestions({
          x: e.clientX,
          y: e.clientY,
          word,
          from,
          to,
        });
      };

      el.addEventListener("contextmenu", onCtx, true);
      return () => el.removeEventListener("contextmenu", onCtx, true);
    }, [editor, mode]);

    const handleContentChange = () => {
      if (isLoading) return;

      const currentUrls = collectImageUrls(editor.document);
      const currentSet = new Set(currentUrls);

      // Undo/redo rewrites the document. Even if an image block came back
      // or went away in the process, that's history navigation, not a
      // user-initiated delete. Just resync our snapshot and move on —
      // no prompt.
      if (undoRedoRef.current) {
        prevImageUrlsRef.current = currentSet;
        scheduleSave();
        return;
      }

      if (!handlingDeleteRef.current) {
        const missing: string[] = [];
        for (const url of prevImageUrlsRef.current) {
          if (!currentSet.has(url)) missing.push(url);
        }
        if (missing.length > 0) {
          handlingDeleteRef.current = true;
          setPendingImageDelete(missing);
        } else {
          prevImageUrlsRef.current = currentSet;
        }
      }

      scheduleSave();
      scheduleSpellcheck();
    };

    const resolveImageDelete = async (
      action: "cancel" | "note-only" | "note-and-disk"
    ) => {
      const url = pendingImageDelete[0];

      if (action === "cancel") {
        try {
          (editor as any).undo?.();
        } catch (e) {
          console.error("[image] undo failed:", e);
        }
        const currentSet = new Set(collectImageUrls(editor.document));
        prevImageUrlsRef.current = currentSet;
        setPendingImageDelete([]);
        handlingDeleteRef.current = false;
        scheduleSave();
        return;
      }

      if (action === "note-and-disk" && url) {
        const abs = resolvePendingAssetUrl(url, path);
        if (abs) {
          await deleteImageFromNoteAssets(abs, path);
        }
      }

      const rest = pendingImageDelete.slice(1);
      if (rest.length === 0) {
        const currentSet = new Set(collectImageUrls(editor.document));
        prevImageUrlsRef.current = currentSet;
        setPendingImageDelete([]);
        handlingDeleteRef.current = false;
      } else {
        setPendingImageDelete(rest);
      }
      scheduleSave();
    };

    const loadAllNotes = useCallback(async () => {
      if (!vaultPath) return;
      setLoadingNotes(true);
      const out: NoteEntry[] = [];
      await collectNoteFiles(vaultPath, out, vaultPath);
      out.sort((a, b) => a.name.localeCompare(b.name));
      setAllNotes(out);
      setLoadingNotes(false);
    }, [vaultPath]);

    const openLinkPicker = useCallback(
      (fromBracket: boolean) => {
        bracketTriggerRef.current = fromBracket;
        setLinkQuery("");
        setLinkPickerOpen(true);
        if (allNotes.length === 0 && vaultPath) loadAllNotes();
      },
      [allNotes.length, vaultPath, loadAllNotes]
    );

    const closeLinkPicker = () => {
      bracketTriggerRef.current = false;
      setLinkPickerOpen(false);
      setResolveLink(null);
    };
    const rewriteAmbiguousLink = (
      oldTarget: string,
      oldDisplay: string,
      newTarget: string,
    ): boolean => {
      try {
        const tiptap: any = (editor as any)._tiptapEditor;
        if (!tiptap) return false;
        const { state } = tiptap;
        let replaced = false;

        const oldWithPipe = `[[${oldTarget}|${oldDisplay}]]`;
        const oldBare = `[[${oldTarget}]]`;
        const newText = (oldDisplay && oldDisplay !== newTarget && oldDisplay !== newTarget.split('/').pop())
        ? `[[${newTarget}|${oldDisplay}]]`
        : `[[${newTarget}]]`;

        state.doc.descendants((node: any, pos: number) => {
          if (replaced) return false;
          if (!node.isText) return;
          const text: string = node.text || "";
          let idx = text.indexOf(oldWithPipe);
          let len = oldWithPipe.length;
          if (idx === -1) {
            idx = text.indexOf(oldBare);
            len = oldBare.length;
          }
          if (idx === -1) return;
          const from = pos + idx;
          const to = from + len;
          const tr = state.tr.insertText(newText, from, to);
          tiptap.view.dispatch(tr);
          replaced = true;
          return false;
        });

        return replaced;
      } catch (e) {
        console.warn("[link] rewrite failed:", e);
        return false;
      }
    };
    const insertNoteLink = (entry: NoteEntry) => {
      try {
        // If we got here via the ambiguous-link picker, rewrite the
        // source text in place and navigate — don't insert a new link.
        if (resolveLink) {
          const newTarget = entry.categoryName
          ? `${entry.categoryName}/${entry.name}`
          : entry.name;
          rewriteAmbiguousLink(
            resolveLink.targetName,
            resolveLink.displayText,
            newTarget,
          );
          setResolveLink(null);
          onOpenNoteByPath?.(entry.path);
          bracketTriggerRef.current = false;
          setLinkPickerOpen(false);
          return;
        }
        const fromBracket = bracketTriggerRef.current;
        if (fromBracket) {
          const tiptap: any = (editor as any)._tiptapEditor;
          if (tiptap) {
            const sel = tiptap.state.selection;
            if (sel && sel.empty) {
              const from = sel.from - 2;
              if (from >= 0) {
                tiptap.chain().focus().deleteRange({ from, to: sel.from }).run();
              }
            }
          }
        }

        // If more than one note shares this basename (e.g. "October 10,
        // 2026" exists in both Daily Journal and Dreams), prefix with the
        // category so clicking the link resolves unambiguously.
        const sameName = allNotes.filter((x) => x.name === entry.name);
        const target =
        sameName.length > 1 && entry.categoryName
        ? `${entry.categoryName}/${entry.name}`
        : entry.name;

        const linkText =
        entry.title && entry.title !== entry.name && entry.title !== entry.name.replace(/\.selah$/i, "")
        ? `[[${target}|${entry.title}]]`
        : `[[${target}]]`;

        editor.insertInlineContent([
          { type: "text", text: linkText, styles: {} },
        ]);
      } catch (e) {
        console.error("[link] insert failed:", e);
      }
      bracketTriggerRef.current = false;
      setLinkPickerOpen(false);
    };

    const insertNoteLinkMenuItem = () => ({
      title: "Link to note",
      subtext: "Insert a link to another note",
      onItemClick: () => openLinkPicker(false),
                                          aliases: ["link", "ref", "note", "wiki"],
                                          group: "Basic blocks",
                                          icon: <span className="text-base">🔗</span>,
    });

    const openTemplatePicker = useCallback(async () => {
      try {
        templateRefIdRef.current = editor.getTextCursorPosition?.().block?.id ?? null;
      } catch {
        templateRefIdRef.current = null;
      }
      const d = await loadTemplateData();
      setTemplateList(d.templates);
      setTemplateQuery("");
      setTemplateIdx(0);
      setTemplatePickerOpen(true);
    }, [editor]);

    const insertTemplateMenuItem = () => ({
      title: "Insert template",
      subtext: "Add one of your saved templates here",
      onItemClick: () => { void openTemplatePicker(); },
                                          aliases: ["template", "templates", "preset"],
                                          group: "Basic blocks",
                                          icon: <span className="text-base">📋</span>,
    });

    const insertTemplate = async (t: NoteTemplate) => {
      setTemplatePickerOpen(false);
      try {
        const body = expandTemplate(t.body, journalDayFromPath(path) ?? new Date());
        const blocks = await noteBodyToBlocks(editor, body);
        insertBlocksSmart(blocks, templateRefIdRef.current);
      } catch (e) {
        console.error("[template] insert failed:", e);
      }
    };

    const insertTemplateRef = useRef(insertTemplate);
    insertTemplateRef.current = insertTemplate;

    // Opted-in templates are their own command: a template named "Prayer" is /prayer.
    const templateCommandItems = async () => {
      const { templates } = await loadTemplateData();
      return templates.filter((t) => t.slash && t.name.trim()).map((t) => {
        const command = t.slashName || t.name.trim().toLowerCase().replace(/\s+/g, "-");
        return {
          title: command,
          subtext: `Insert the "${t.name.trim()}" template`,
                                                                   group: "My templates",
                                                                   icon: <span className="text-base">{t.icon || "📋"}</span>,
                                                                   onItemClick: () => {
                                                                     try {
                                                                       templateRefIdRef.current = editor.getTextCursorPosition().block.id;
                                                                     } catch {
                                                                       templateRefIdRef.current = null;
                                                                     }
                                                                     void insertTemplateRef.current(t);
                                                                   },
        };
      });
    };

    const insertImageMenuItem = useCallback(
      () => ({
        title: "Upload image",
        subtext: "Insert an image from your computer",
        onItemClick: async () => {
          // Capture the block the user was on *before* the file picker opens.
          // The picker steals focus, and by the time it returns BlockNote's
          // `getTextCursorPosition()` may be stale — which is why images
          // were landing at the root instead of inside the current column.
          let refId: string | null = null;
          try {
            refId = editor.getTextCursorPosition?.().block?.id ?? null;
          } catch {}

          try {
            const picked = await open({
              multiple: true,
              filters: [
                {
                  name: "Image",
                  extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg"],
                },
              ],
            });
            if (!picked) return;
            const paths = Array.isArray(picked) ? picked : [picked];
            const urls: string[] = [];
            for (const src of paths) {
              if (typeof src !== "string") continue;
              try {
                const dest = await saveImageToNoteAssets(path, src);
                urls.push(convertFileSrc(dest));
              } catch (e) {
                console.error("[image] save failed:", e);
              }
            }
            if (urls.length > 0) insertImageBlocks(urls, refId);
          } catch (e) {
            console.error("[image] picker failed:", e);
          }
        },
        aliases: ["image", "img", "photo", "picture", "upload"],
        group: "Basic blocks",
        icon: <span className="text-base">🖼️</span>,
      }),
      [editor, path, insertImageBlocks]
    );

    const insertVideoMenuItem = useCallback(
      () => ({
        title: "Upload video",
        subtext: "Insert a video from your computer",
        onItemClick: async () => {
          let refId: string | null = null;
          try {
            refId = editor.getTextCursorPosition?.().block?.id ?? null;
          } catch {}

          try {
            const picked = await open({
              multiple: false,
              filters: [
                {
                  name: "Video",
                  extensions: ["mp4", "webm", "mov", "mkv", "m4v", "avi", "ogv"],
                },
              ],
            });
            if (!picked || typeof picked !== "string") return;
            const dest = await saveFileToNoteAssets(path, picked);
            const url = convertFileSrc(dest);
            const fileName = dest.split(/[/\\]/).pop() || "video";
            insertBlocksSmart(
              [
                {
                  type: "video",
                  props: { src: url, caption: "", fileName },
                },
              ],
              refId
            );
          } catch (e) {
            console.error("[video] picker failed:", e);
          }
        },
        aliases: ["video", "movie", "film", "clip", "upload"],
        group: "Basic blocks",
        icon: <span className="text-base">🎬</span>,
      }),
      [editor, path, insertBlocksSmart]
    );
    const insertAudioMenuItem = useCallback(
      () => ({
        title: "Upload audio",
        subtext: "Insert an audio file from your computer",
        onItemClick: async () => {
          let refId: string | null = null;
          try { refId = editor.getTextCursorPosition?.().block?.id ?? null; } catch {}
          try {
            const picked = await open({
              multiple: true,
              filters: [{
                name: "Audio",
                extensions: ["mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac", "weba"],
              }],
            });
            if (!picked) return;
            const list = Array.isArray(picked) ? picked : [picked];
            for (const src of list) {
              if (typeof src !== "string") continue;
              const dest = await saveFileToNoteAssets(path, src);
              const url = convertFileSrc(dest);
              const fileName = dest.split(/[/\\]/).pop() || "audio";
              insertBlocksSmart(
                [{ type: "audio", props: { src: url, caption: "", fileName } }],
                refId
              );
            }
          } catch (e) {
            console.error("[audio] picker failed:", e);
          }
        },
        aliases: ["audio", "sound", "music", "recording", "mp3", "voice", "upload"],
        group: "Basic blocks",
        icon: <span className="text-base">🎵</span>,
      }),
      [editor, path, insertBlocksSmart]
    );
    const insertFileMenuItem = useCallback(
      () => ({
        title: "Upload file",
        subtext: "Archive any file (zip, html, pdf…) without embedding it",
             onItemClick: async () => {
               let refId: string | null = null;
               try { refId = editor.getTextCursorPosition?.().block?.id ?? null; } catch {}
               try {
                 const picked = await open({ multiple: true });
                 if (!picked) return;
                 const list = Array.isArray(picked) ? picked : [picked];
                 for (const src of list) {
                   if (typeof src !== "string") continue;
                   const dest = await saveFileToNoteAssets(path, src);
                   const fileName = src.split(/[/\\]/).pop() || "file";
                   insertBlocksSmart(
                     [{
                       type: "attachment",
                       props: { src: attachmentRel(dest, path), caption: "", fileName },
                     }],
                     refId
                   );
                 }
               } catch (e) {
                 console.error("[attachment] picker failed:", e);
               }
             },
             aliases: ["file", "attach", "attachment", "zip", "html", "archive", "upload", "pdf"],
             group: "Basic blocks",
             icon: <span className="text-base">📎</span>,
      }),
      [editor, path, insertBlocksSmart]
    );

    const insertScriptureMenuItem = useCallback(
      () => ({
        title: "Bible verse",
        subtext: "Look up a KJV verse",
        onItemClick: () => {
          let refId: string | null = null;
          try {
            refId = editor.getTextCursorPosition?.().block?.id ?? null;
          } catch {}
          insertBlocksSmart(
            [{ type: "scripture", props: { reference: "", text: "" } }],
            refId
          );
        },
        aliases: ["scripture", "bible", "verse", "kjv"],
        group: "Basic blocks",
        icon: <span className="text-base">📖</span>,
      }),
      [editor, insertBlocksSmart]
    );

    const insertDmArchiveMenuItem = useCallback(
      () => ({
        title: "DM archive",
        subtext: "Collapsible archive of chat screenshots",
        onItemClick: () => {
          try {
            let refId: string | null = null;
            try {
              refId = editor.getTextCursorPosition?.().block?.id ?? null;
            } catch {}
            const today = new Date().toISOString().slice(0, 10);
            const inserted = insertBlocksSmart(
              [
                {
                  type: "dmarchive",
                  props: {
                    platform: "discord",
                    who: "",
                    date: today,
                    caption: "",
                    collapsed: true,
                    srcs: "",
                  },
                } as any,
              ],
              refId
            );
            if (inserted?.[0]?.id) {
              try {
                editor.setTextCursorPosition(inserted[0].id, "end");
              } catch {}
            }
          } catch (e) {
            console.error("[dmarchive] insert failed:", e);
          }
        },
        aliases: [
          "dmarchive", "dm", "screenshot", "chat", "message",
          "discord", "instagram", "imessage", "text", "conversation",
          "archive", "log", "chatlog",
        ],
        group: "Basic blocks",
        icon: <span className="text-base">💬</span>,
      }),
      [editor, insertBlocksSmart]
    );

    const insertImageGalleryMenuItem = useCallback(
      () => ({
        title: "Photo gallery",
        subtext: "Grid of photos with drop-in slots",
        onItemClick: () => {
          let refId: string | null = null;
          try {
            refId = editor.getTextCursorPosition?.().block?.id ?? null;
          } catch {}
          insertBlocksSmart(
            [
              {
                type: "imagegallery",
                props: {
                  grid: JSON.stringify([[null]]),
                            gap: 8,
                },
              } as any,
            ],
            refId
          );
        },
        aliases: [
          "gallery", "imagegallery", "photo", "grid", "album",
          "photos", "pictures", "collage",
        ],
        group: "Basic blocks",
        icon: <span className="text-base">🖼️</span>,
      }),
      [editor, insertBlocksSmart]
    );

    const getSlashMenuItems = useMemo(() => {
      return async (query: string) => {
        const defaultItems = getDefaultReactSlashMenuItems(editor);
        const lastBasicBlockIndex = defaultItems.findLastIndex(
          (item) => item.group === "Basic blocks"
        );
        const extra = [
          insertCallout(editor),
                                      ...getPluginSlashItems(editor, insertBlocksSmart),
                                      insertDmArchiveMenuItem(),
                                      insertNoteLinkMenuItem(),
                                      insertImageMenuItem(),
                                      insertVideoMenuItem(),
                                      insertAudioMenuItem(),
                                      insertFileMenuItem(),
                                      insertScriptureMenuItem(),
                                      insertTemplateMenuItem(),
                                      insertImageGalleryMenuItem(),
                                      ...(await templateCommandItems()),
        ];
        if (lastBasicBlockIndex !== -1) {
          defaultItems.splice(lastBasicBlockIndex + 1, 0, ...extra);
        } else {
          defaultItems.push(...extra);
        }
        const combinedItems = combineByGroup(defaultItems, getMultiColumnSlashMenuItems(editor));

        // Force sort by group so identical group headers are rendered exactly once
        combinedItems.sort((a, b) => {
          const groupA = a.group || "";
          const groupB = b.group || "";
          return groupA.localeCompare(groupB);
        });

        const itemsWithUniqueKeys = combinedItems.map(item => ({
          ...item,
          name: (item as any).name || item.title
        }));

        return filterSuggestionItems(
          itemsWithUniqueKeys,
          query
        );
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, openLinkPicker, insertImageMenuItem, insertVideoMenuItem, insertAudioMenuItem, insertFileMenuItem, insertScriptureMenuItem, insertDmArchiveMenuItem, insertImageGalleryMenuItem]);

    useEffect(() => {
      if (!editor) return;
      const tiptap: any = (editor as any)._tiptapEditor;
      if (!tiptap) return;
      const dom: HTMLElement | undefined = tiptap.view?.dom;
      if (!dom) return;

      const handler = (e: KeyboardEvent) => {
        if (mode !== "edit") return;
        if (e.key !== "[") return;
        setTimeout(() => {
          const state = tiptap.state;
          if (!state) return;
          const sel = state.selection;
          if (!sel || !sel.empty) return;
          const $from = sel.$from;
          const offset = $from.parentOffset;
          const text = $from.parent.textContent.slice(0, offset);
          if (text.endsWith("[[")) openLinkPicker(true);
        }, 0);
      };

      dom.addEventListener("keydown", handler);
      return () => dom.removeEventListener("keydown", handler);
    }, [editor, mode, openLinkPicker]);

    useEffect(() => {
      const el = wrapperRef.current;
      if (!el) return;

      const handler = (e: MouseEvent) => {
        const target = e.target as HTMLElement;

        const anchor = target.closest("a");
        if (anchor) {
          const href = anchor.getAttribute("href");
          if (href) {
            e.preventDefault();
            e.stopPropagation();
            openUrl(href).catch((err) =>
            console.error("[note] open link failed:", err)
            );
            return;
          }
        }

        const img = target.closest("img") as HTMLImageElement | null;
        if (img && !target.closest("a") && onImageClick) {
          const editorRoot =
          (el.querySelector(".bn-editor") as HTMLElement | null) ||
          (el.querySelector(".ProseMirror") as HTMLElement | null);
          if (editorRoot && editorRoot.contains(img)) {
            const allImgs = Array.from(
              editorRoot.querySelectorAll('[data-content-type="image"] img')
            ).filter(
              (n): n is HTMLImageElement => n instanceof HTMLImageElement
            );
            const idx = allImgs.indexOf(img);
            if (idx >= 0) {
              e.preventDefault();
              e.stopPropagation();
              onImageClick(allImgs.map((n) => n.src), idx);
              return;
            }
          }
        }

        const noteLinkEl = target.closest(
          ".note-link, [data-note-link-icon]"
        ) as HTMLElement | null;        if (!noteLinkEl) return;
        const name = noteLinkEl.getAttribute("data-note-name");
        if (!name) return;

        if (mode === "edit" && !e.ctrlKey && !e.metaKey) return;

        e.preventDefault();
        e.stopPropagation();

        // Target may be a bare basename (legacy links) or a disambiguated
        // "Category/name" form (new links). Handle both.
        const slashIdx = name.indexOf("/");
        const catPart = slashIdx > 0 ? name.slice(0, slashIdx) : null;
        const basePart = slashIdx > 0 ? name.slice(slashIdx + 1) : name;

        // Prefer exact filename match. Only fall back to title when no
        // filename matches, so a leftover "2026-09-04" note whose title
        // happens to be "September 4, 2026" doesn't make
        // "Dreams/September 4, 2026" look ambiguous.
        let matches = catPart
          ? allNotes.filter((n) => n.categoryName === catPart && n.name === basePart)
          : allNotes.filter((n) => n.name === basePart);

        if (matches.length === 0) {
          matches = catPart
            ? allNotes.filter((n) => n.categoryName === catPart && n.title === basePart)
            : allNotes.filter((n) => n.title === basePart);
        }

        if (matches.length === 1) {
          onOpenNoteByPath?.(matches[0].path);
          return;
        }
        if (matches.length > 1) {
          // Legacy ambiguous link — show the picker so the user can
          // choose. Remember which link was clicked so we can rewrite
          // the source text once they pick.
          setResolveLink({
            targetName: name,
            displayText: (noteLinkEl.textContent || basePart).trim(),
          });
          setLinkQuery(basePart);
          bracketTriggerRef.current = false;
          setLinkPickerOpen(true);
          return;
        }
        if (vaultPath) {
          const out: NoteEntry[] = [];
          collectNoteFiles(vaultPath, out, vaultPath).then(() => {
            setAllNotes(out);
            const found = catPart
            ? out.find((n) => n.categoryName === catPart && n.name === basePart)
            : out.find((n) => n.name === basePart);
            if (found) onOpenNoteByPath?.(found.path);
          });
        }
      };

      el.addEventListener("click", handler, true);
      return () => el.removeEventListener("click", handler, true);
    }, [mode, allNotes, vaultPath, onOpenNoteByPath, onImageClick]);

    // Keep the note-icon map in sync with the current allNotes list, and
    // force a decoration rebuild so existing wiki links pick up new icons.
    useEffect(() => {
      noteIconMap.clear();

      // Count basenames so we only store a bare-basename key when it's
      // unique across the vault. Ambiguous basenames get a Category/name
      // key instead, matching what insertNoteLink writes.
      const counts = new Map<string, number>();
      for (const n of allNotes) {
        counts.set(n.name, (counts.get(n.name) || 0) + 1);
      }

      for (const n of allNotes) {
        if (!n.icon) continue;
        if (n.categoryName) {
          noteIconMap.set(`${n.categoryName}/${n.name}`, n.icon);
        }
        if (counts.get(n.name) === 1) {
          noteIconMap.set(n.name, n.icon);
        }
        if (counts.get(n.title) === 1) {
          noteIconMap.set(n.title, n.icon);
        }
      }

      try {
        const tiptap: any = (editor as any)._tiptapEditor;
        if (tiptap?.view) tiptap.view.dispatch(tiptap.state.tr);
      } catch {}
    }, [allNotes, editor]);

    useEffect(() => {
      if (!vaultPath) return;
      const out: NoteEntry[] = [];
      collectNoteFiles(vaultPath, out, vaultPath).then(() => {
        out.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
        setAllNotes(out);
      });
    }, [vaultPath]);

    const filteredNotes = useMemo(() => {
      const q = linkQuery.trim().toLowerCase();
      const sorted = [...allNotes].sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
      );
      // If the clicked link was "Category/Name", only list notes from that
      // category in the picker.
      const targetCat = resolveLink && resolveLink.targetName.includes("/")
        ? resolveLink.targetName.slice(0, resolveLink.targetName.indexOf("/"))
        : null;
      const scoped = targetCat
        ? sorted.filter((n) => n.categoryName === targetCat)
        : sorted;
      if (!q) return scoped.slice(0, 60);
      return scoped
      .filter((n) => {
        const d = n.date ? new Date(n.date) : null;
        const dateStr = d && !isNaN(d.getTime())
        ? d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }).toLowerCase()
        : "";
        return (
          n.title.toLowerCase().includes(q) ||
          n.name.toLowerCase().includes(q) ||
          n.tags.some((t) => t.toLowerCase().includes(q)) ||
          n.folderLabel.toLowerCase().includes(q) ||
          dateStr.includes(q) ||
          n.categoryName.toLowerCase().includes(q)
        );
      })
      .slice(0, 60);
    }, [linkQuery, allNotes]);

    const pendingImageUrl = pendingImageDelete[0] || null;
    const pendingImageAbs = pendingImageUrl
    ? resolvePendingAssetUrl(pendingImageUrl, path)
    : null;
    const canDeleteFromDisk = pendingImageAbs
    ? isInsideNoteAssets(pendingImageAbs, path)
    : false;

    // The queue now holds audio URLs as well as image URLs, so the
    // confirmation dialog needs to know which it's looking at.
    const pendingMediaKind: "image" | "audio" | "file" = (() => {
      if (!pendingImageAbs) return "file";
      const ext = pendingImageAbs.split(".").pop()?.toLowerCase() || "";
      if (/^(png|jpe?g|gif|webp|avif|bmp|svg)$/.test(ext)) return "image";
      if (/^(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba)$/.test(ext)) return "audio";
      return "file";
    })();
    const pendingMediaName = pendingImageAbs
    ? pendingImageAbs.split(/[/\\]/).pop() || ""
    : "";

    const pasteMenuCanEmbed = pasteMenu
    ? isReliablyEmbeddable(pasteMenu.url)
    : false;

    const noteContextValue = useMemo(
      () => ({ notePath: path, noteDir: noteDirOf(path) }),
                                     [path]
    );

    const alignBtnClass = (active: boolean) =>
    `flex-1 flex items-center justify-center py-1.5 rounded transition-colors ${
      active
      ? "bg-blue-600/25 text-blue-200"
      : "text-gray-400 hover:text-gray-100 hover:bg-[#2a3136]"
    }`;

    const imageIsLocal = imageMenu
    ? !!assetUrlToAbsolutePath(imageMenu.url)
    : false;
    const previewOn =
    !!imageMenu &&
    typeof imageMenu.previewWidth === "number" &&
    imageMenu.previewWidth > 0;

    return (
      <ForceReadContext.Provider value={mode === "read"}>
      <NoteContext.Provider value={noteContextValue}>
      {spellSuggestions && (
        <SpellSuggestions
        state={spellSuggestions}
        onClose={() => setSpellSuggestions(null)}
        onChanged={scheduleSpellcheck}
        onIgnoreWord={(word) => {
          const current = Array.isArray(frontmatterRef.current.spellIgnore)
          ? (frontmatterRef.current.spellIgnore as string[])
          : [];
          const lower = word.toLowerCase();
          if (!current.includes(lower)) {
            const next = [...current, lower];

            // Update the ref synchronously so the spellchecker sees it immediately
            frontmatterRef.current.spellIgnore = next;

            // Call the new local function, not the parent's ref!
            void updateFrontmatterDirect({ spellIgnore: next });
          }
        }}
        onReplace={(replacement, from, to) => {
          const tiptap: any = (editor as any)._tiptapEditor;
          try {
            tiptap
            ?.chain()
            .focus()
            .insertContentAt({ from, to }, replacement)
            .run();
          } catch (e) {
            console.error("[spellcheck] replace failed:", e);
          }
        }}
        />
      )}
      <div
      ref={wrapperRef}
      className={`${mode === "read" ? "note-read-mode" : ""} ${locked ? "relative min-h-[300px]" : ""}`}
      >
      {/* ── Find & Replace UI ─────────────────────────────────────── */}
      {locked && (
        <div
        data-no-marquee
        className="absolute inset-0 z-[60] bg-[#0f1315] flex flex-col items-center justify-center gap-3 rounded-md"
        >
        <Lock size={28} className="text-blue-400" />
        <div className="text-sm text-gray-200 font-medium">This note is encrypted</div>
        <input
        autoFocus
        type="password"
        value={unlockPw}
        onChange={(e) => { setUnlockPw(e.target.value); setUnlockErr(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") void tryUnlock(); }}
        placeholder="Password"
        className="w-64 bg-[#161a1d] border border-[#30363d] rounded px-3 py-2 text-sm text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
        />
        {unlockErr && <div className="text-xs text-red-400">{unlockErr}</div>}
        <button
        type="button"
        onClick={() => void tryUnlock()}
        disabled={unlockBusy || !unlockPw}
        className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded font-medium"
        >
        {unlockBusy ? "Unlocking…" : "Unlock"}
        </button>
        </div>
      )}

      {locked && (
        <div
        data-no-marquee
        className="absolute inset-0 z-[60] bg-[#0f1315] flex flex-col items-center justify-center gap-3 rounded-md"
        >
        <Lock size={28} className="text-blue-400" />
        <div className="text-sm text-gray-200 font-medium">This note is encrypted</div>
        <input
        autoFocus
        type="password"
        value={unlockPw}
        onChange={(e) => { setUnlockPw(e.target.value); setUnlockErr(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") void tryUnlock(); }}
        placeholder="Password"
        className="w-64 bg-[#161a1d] border border-[#30363d] rounded px-3 py-2 text-sm text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
        />
        {unlockErr && <div className="text-xs text-red-400">{unlockErr}</div>}
        <button
        type="button"
        onClick={() => void tryUnlock()}
        disabled={unlockBusy || !unlockPw}
        className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded font-medium"
        >
        {unlockBusy ? "Unlocking…" : "Unlock"}
        </button>
        </div>
      )}

      {locked && (
        <div
        data-no-marquee
        className="absolute inset-0 z-[60] bg-[#0f1315] flex flex-col items-center justify-center gap-3 rounded-md"
        >
        <Lock size={28} className="text-blue-400" />
        <div className="text-sm text-gray-200 font-medium">This note is encrypted</div>
        <input
        autoFocus
        type="password"
        value={unlockPw}
        onChange={(e) => { setUnlockPw(e.target.value); setUnlockErr(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") void tryUnlock(); }}
        placeholder="Password"
        className="w-64 bg-[#161a1d] border border-[#30363d] rounded px-3 py-2 text-sm text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
        />
        {unlockErr && <div className="text-xs text-red-400">{unlockErr}</div>}
        <button
        type="button"
        onClick={() => void tryUnlock()}
        disabled={unlockBusy || !unlockPw}
        className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded font-medium"
        >
        {unlockBusy ? "Unlocking…" : "Unlock"}
        </button>
        </div>
      )}

      {findOpen && (
        <div className="fixed top-16 right-8 z-[600] bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl p-3 w-[340px] flex flex-col gap-2">
        <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-medium text-gray-200">Find & Replace</span>
        <button onClick={() => setFindOpen(false)} className="text-gray-500 hover:text-gray-300 p-0.5 cursor-pointer">
        <X size={14} />
        </button>
        </div>

        <div className="flex items-center gap-2">
        <input
        id="find-input"
        type="text"
        placeholder="Find…"
        value={findText}
        onChange={(e) => setFindText(e.target.value)}
        className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
        />
        <span className="text-[10px] text-gray-500 tabular-nums min-w-[40px] text-center">
        {matches.length > 0 ? `${currentIndex + 1} of ${matches.length}` : "0 of 0"}
        </span>
        <div className="flex gap-1">
        <button
        onClick={() => {
          if (matches.length === 0) return;
          const prevIdx = (currentIndex - 1 + matches.length) % matches.length;
          setCurrentIndex(prevIdx);
          scrollToMatch(matches[prevIdx]);
        }}
        disabled={matches.length === 0}
        className="p-1 text-gray-400 hover:text-gray-100 disabled:opacity-30 cursor-pointer"
        >
        <ChevronUp size={12} />
        </button>
        <button
        onClick={() => {
          if (matches.length === 0) return;
          const nextIdx = (currentIndex + 1) % matches.length;
          setCurrentIndex(nextIdx);
          scrollToMatch(matches[nextIdx]);
        }}
        disabled={matches.length === 0}
        className="p-1 text-gray-400 hover:text-gray-100 disabled:opacity-30 cursor-pointer"
        >
        <ChevronDown size={12} />
        </button>
        </div>
        </div>

        <div className="flex items-center gap-2">
        <input
        id="replace-input"
        type="text"
        placeholder="Replace with…"
        value={replaceText}
        onChange={(e) => setReplaceText(e.target.value)}
        className="flex-1 bg-[#0f1315] border border-[#30363d] rounded px-2 py-1 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
        />
        <div className="flex gap-1">
        <button
        onClick={replaceCurrent}
        disabled={matches.length === 0}
        className="px-2 py-1 text-xs bg-[#2a3136] hover:bg-[#30363d] disabled:opacity-30 rounded text-gray-200 cursor-pointer"
        >
        Replace
        </button>
        <button
        onClick={replaceAll}
        disabled={matches.length === 0}
        className="px-2 py-1 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-30 text-white rounded cursor-pointer"
        >
        All
        </button>
        </div>
        </div>
        </div>
      )}

      <BlockNoteView
      editor={editor}
      theme={bnTheme}
      slashMenu={false}
      formattingToolbar={false}
      onChange={handleContentChange}
      >
      <FormattingToolbarController
      formattingToolbar={() => (
        <FormattingToolbar>
        <BlockTypeSelect key="blockTypeSelect" />
        <BasicTextStyleButton basicTextStyle="bold" key="boldStyleButton" />
        <BasicTextStyleButton basicTextStyle="italic" key="italicStyleButton" />
        <BasicTextStyleButton basicTextStyle="underline" key="underlineStyleButton" />
        <BasicTextStyleButton basicTextStyle="strike" key="strikeStyleButton" />
        {/* The original color picker (for individual letters) */}
        <ColorStyleButton key="colorStyleButton" />

        {/* Text alignment — applies to whatever block(s) are selected.
          This is what was missing, and it's shared by every editor
          (Journal, Notes, Entries, Abba) because they all render
          NoteBody. */}
          <TextAlignButton textAlignment="left" key="alignLeft" />
          <TextAlignButton textAlignment="center" key="alignCenter" />
          <TextAlignButton textAlignment="right" key="alignRight" />
          <TextAlignButton textAlignment="justify" key="alignJustify" />

          <CreateLinkButton key="createLinkButton" />
          <NestBlockButton key="nestBlockButton" />
          <UnnestBlockButton key="unnestBlockButton" />
          </FormattingToolbar>
      )}
      />
      <SuggestionMenuController
      triggerCharacter="/"
      getItems={getSlashMenuItems}
      />
      </BlockNoteView>

      {selectedIds.length > 0 && <style>{selectionCSS}</style>}



      {selectionMenu && (
        <div
        className="fixed z-[600] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-2xl py-1 w-48"
        style={{ top: selectionMenu.y, left: selectionMenu.x }}
        onMouseDown={(e) => e.stopPropagation()}
        data-no-marquee onContextMenu={(e) => e.preventDefault()}
        >
        {selectedIds.some(id => editor.getBlock(id)?.type === "image") && (
          <>
          <button
          type="button"
          onClick={() => { applyFitToSelected("contain"); setSelectionMenu(null); }}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Square size={13} /> <span>Fit Images</span>
          </button>
          <button
          type="button"
          onClick={() => { applyFitToSelected("cover"); setSelectionMenu(null); }}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2 border-b border-[#2a3136]"
          >
          <Maximize2 size={13} /> <span>Fill Images</span>
          </button>
          </>
        )}

        <button
        type="button"
        onClick={() => { copySelectedBlocks(); setSelectionMenu(null); }}
        className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
        >
        <Copy size={13} /> <span>Copy</span>
        </button>

        <button
        type="button"
        onClick={() => { deleteSelectedBlocks(); setSelectionMenu(null); }}
        className="w-full text-left px-3 py-1.5 text-sm text-red-400 hover:bg-[#2a3136] flex items-center gap-2 border-t border-[#2a3136]"
        >
        <Trash2 size={13} /> <span>Delete</span>
        </button>
        </div>
      )}

      {dragOverlay && (
        <>
        {/* Position indicator: a blue line for insert targets, a
          highlighted border for gallery cells. */}
          {dragOverlay.indicator && (
            <div
            className={
              dragOverlay.target?.kind === "gallery"
              ? "fixed z-[450] pointer-events-none rounded-md ring-2 ring-blue-400 bg-blue-500/15 transition-[top,left,width,height] duration-75"
              : dragOverlay.target?.kind === "dmarchive"
              ? "fixed z-[450] pointer-events-none rounded-md ring-2 ring-blue-400 bg-blue-500/10 transition-[top,left,width,height] duration-75"
              : dragOverlay.target?.kind === "insert" &&
              dragOverlay.target.placement === "nested"
              ? "fixed z-[450] pointer-events-none rounded-md ring-2 ring-blue-400/70 transition-[top,left,width,height] duration-75"
              : "fixed z-[450] pointer-events-none bg-blue-400 shadow-[0_0_8px_rgba(96,165,250,0.9)] rounded-sm transition-[top,left,width] duration-75"
            }
            style={{
              left: dragOverlay.indicator.left,
              top: dragOverlay.indicator.top,
              width: dragOverlay.indicator.width,
              height: dragOverlay.indicator.height,
            }}
            />
          )}

          {/* Floating badge that follows the cursor. */}
          <div
          className="fixed z-[451] pointer-events-none px-2.5 py-1 rounded-md bg-[#1e2327] border border-blue-500/60 text-[11px] text-blue-100 shadow-2xl whitespace-nowrap"
          style={{
            left: dragOverlay.x + 14,
            top: dragOverlay.y + 14,
          }}
          >
          {dragOverlay.target?.kind === "dmarchive" ? "Drop to add to archive" : "Drop to add"}
          </div>
          </>
      )}



      {imageMenu && (
        <div
        ref={imageMenuRef}
        className="fixed z-[500] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-2xl py-1 w-[232px] overflow-y-auto"
        style={{
          top: imageMenu.y,
          left: imageMenu.x,
          maxHeight: `calc(100vh - ${imageMenu.y + 16}px)`
        }}
        onMouseDown={(e) => { if (e.button === 2) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); } }}
        onContextMenu={(e) => e.preventDefault()}
        >
        {imageMenu.mode === "caption" ? (
          <>
          <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
          <Pencil size={10} /> Image caption
          </div>
          <div className="px-2 pb-2">
          <input
          ref={captionInputRef}
          type="text"
          value={captionDraft}
          onChange={(e) => setCaptionDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              saveCaptionInline();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              backToMainMenu();
            }
          }}
          placeholder="Describe this image…"
          className="w-full bg-[#0f1315] border border-[#30363d] rounded px-2 py-1.5 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
          />
          <div className="flex gap-1.5 mt-2">
          <button
          onClick={backToMainMenu}
          className="flex-1 px-2 py-1 text-xs text-gray-400 hover:text-gray-200 hover:bg-[#2a3136] rounded transition-colors"
          >
          Cancel
          </button>
          <button
          onClick={saveCaptionInline}
          className="flex-1 px-2 py-1 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded transition-colors font-medium"
          >
          Save
          </button>
          </div>
          </div>
          </>
        ) : imageMenu.mode === "rename" ? (
          <>
          <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
          <FileText size={10} /> Rename image
          </div>
          <div className="px-2 pb-2">
          <input
          ref={renameInputRef}
          type="text"
          value={renameDraft}
          onChange={(e) => {
            setRenameDraft(e.target.value);
            if (renameError) setRenameError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              void saveRename();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              backToMainMenu();
            }
          }}
          placeholder="new-filename"
          className="w-full bg-[#0f1315] border border-[#30363d] rounded px-2 py-1.5 text-xs text-gray-100 outline-none focus:ring-1 focus:ring-blue-500"
          />
          {renameError && (
            <div className="text-[10px] text-red-400 mt-1 break-words">
            {renameError}
            </div>
          )}
          <div className="flex gap-1.5 mt-2">
          <button
          onClick={backToMainMenu}
          className="flex-1 px-2 py-1 text-xs text-gray-400 hover:text-gray-200 hover:bg-[#2a3136] rounded transition-colors"
          >
          Cancel
          </button>
          <button
          onClick={() => void saveRename()}
          className="flex-1 px-2 py-1 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded transition-colors font-medium"
          >
          Rename
          </button>
          </div>
          </div>
          </>
        ) : (
          <>
          <div className="py-1">
          {IMAGE_WIDTH_PRESETS.map((preset) => {
            const Icon = preset.icon;
            return (
              <button
              key={preset.label}
              onClick={() =>
                applyImageWidth(imageMenu.blockId, preset.px)
              }
              className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
              >
              <Icon size={13} />
              <span>{preset.label}</span>
              </button>
            );
          })}
          </div>

          <div className="border-t border-[#2a3136] mt-1 pt-1 px-2 pb-1 flex items-center gap-1">
          <button
          onClick={() =>
            applyImageAlignment(imageMenu.blockId, "left")
          }
          className={alignBtnClass(
            imageMenu.textAlignment === "left"
          )}
          title="Align left"
          >
          <AlignLeft size={13} />
          </button>
          <button
          onClick={() =>
            applyImageAlignment(imageMenu.blockId, "center")
          }
          className={alignBtnClass(
            imageMenu.textAlignment === "center"
          )}
          title="Align center"
          >
          <AlignCenter size={13} />
          </button>
          <button
          onClick={() =>
            applyImageAlignment(imageMenu.blockId, "right")
          }
          className={alignBtnClass(
            imageMenu.textAlignment === "right"
          )}
          title="Align right"
          >
          <AlignRight size={13} />
          </button>
          </div>

          <div className="border-t border-[#2a3136] mt-1 pt-1">
          <button
          onClick={enterCaptionMode}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Pencil size={13} />
          <span>
          {imageMenu.caption ? "Edit caption" : "Add caption"}
          </span>
          </button>
          <button
          onClick={togglePreview}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          title={
            previewOn
            ? "Switch back to full width"
            : `Shrink to ${PREVIEW_WIDTH_PX}px preview (same as BlockNote's default)`
          }
          >
          {previewOn ? <EyeOff size={13} /> : <Eye size={13} />}
          <span>Toggle preview</span>
          </button>
          {imageIsLocal && (
            <button
            onClick={enterRenameMode}
            className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
            >
            <FileText size={13} />
            <span>Rename image…</span>
            </button>
          )}
          </div>

          <div className="border-t border-[#2a3136] mt-1 pt-1">
          <button
          onClick={() => replaceImage(imageMenu.blockId)}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Replace size={13} />
          <span>Replace image…</span>
          </button>
          </div>

          <div className="border-t border-[#2a3136] mt-1 pt-1">
          <button
          onClick={() => downloadImage(imageMenu.url)}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Download size={13} />
          <span>Download image</span>
          </button>
          <button
          onClick={() => openImageExternal(imageMenu.url)}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <ExternalLink size={13} />
          <span>Open in system viewer</span>
          </button>
          <button
          onClick={() => copyImageUrl(imageMenu.url)}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Copy size={13} />
          <span>Copy image URL</span>
          </button>
          </div>

          <div className="border-t border-[#2a3136] mt-1 pt-1">
          <button
          onClick={() => {
            setEditingImage({
              blockId: imageMenu.blockId,
              url: imageMenu.url,
              originalUrl: imageMenu.originalUrl,
              lastCrop: imageMenu.lastCrop,
              lastRotation: imageMenu.lastRotation
            });
            closeImageMenu();
          }}
          className="w-full text-left px-3 py-1.5 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Pencil size={13} />
          <span>Crop / Rotate Image…</span>
          </button>

          <button
          onClick={() => removeImageBlock(imageMenu.blockId)}
          className="w-full text-left px-3 py-1.5 text-sm text-red-400 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <Trash2 size={13} />
          <span>Delete image</span>
          </button>
          </div>
          </>
        )}
        </div>
      )}

      {pasteMenu && (() => {
        const platform = detectPlatform(pasteMenu.url);
        const preview = humanizeUrlTitle(pasteMenu.url);
        return (
          <div
          ref={pasteMenuRef}
          className="fixed z-[500] bg-[#1e2327] border border-[#2a3136] rounded-md shadow-2xl py-1 w-64"
          style={{ top: pasteMenu.y, left: pasteMenu.x }}
          onMouseDown={(e) => e.preventDefault()}
          >
          {platform && (
            <div className="px-3 pt-1.5 pb-1.5 border-b border-[#2a3136] flex items-center gap-2">
            <span
            className="w-2 h-2 rounded-full flex-shrink-0"
            style={{ backgroundColor: platform.accent }}
            />
            <span className="text-[10px] uppercase tracking-wider text-gray-400 flex-shrink-0">
            {platform.label}
            </span>
            <span
            className="text-[10px] text-gray-500 truncate ml-auto"
            title={preview}
            >
            {preview}
            </span>
            </div>
          )}
          <button
          onClick={() => pasteAsText(pasteMenu.url)}
          className="w-full text-left px-3 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <TypeIcon size={13} /> <span>Paste as text</span>
          </button>
          <button
          onClick={() => pasteAsLink(pasteMenu.url, "bookmark")}
          className="w-full text-left px-3 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2 border-t border-[#2a3136]"
          >
          <LinkIcon size={13} /> <span>Paste as bookmark</span>
          </button>
          {pasteMenuCanEmbed && (
            <button
            onClick={() => pasteAsLink(pasteMenu.url, "embed")}
            className="w-full text-left px-3 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2 border-t border-[#2a3136]"
            >
            <PlayIcon size={13} /> <span>Embed</span>
            </button>
          )}
          </div>
        );
      })()}

      {templatePickerOpen && (() => {
        const tq = templateQuery.trim().toLowerCase();
        const tList = tq
        ? templateList.filter((t) => t.name.toLowerCase().includes(tq))
        : templateList;
        const tIdx = Math.min(templateIdx, Math.max(0, tList.length - 1));
        return (
          <div
          className="fixed inset-0 z-[300] bg-black/60 flex items-start justify-center pt-24"
          onClick={() => setTemplatePickerOpen(false)}
          >
          <div
          className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[420px] max-w-[92vw] flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
          >
          <div className="px-3 py-2 border-b border-[#2a3136] bg-[#1a1e21]">
          <input
          autoFocus
          type="text"
          value={templateQuery}
          onChange={(e) => { setTemplateQuery(e.target.value); setTemplateIdx(0); }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setTemplatePickerOpen(false);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setTemplateIdx(Math.min(tIdx + 1, tList.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setTemplateIdx(Math.max(tIdx - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              if (tList[tIdx]) void insertTemplate(tList[tIdx]);
            }
          }}
          placeholder="Search templates…"
          className="w-full bg-transparent border-none outline-none text-sm text-gray-100 placeholder-gray-500"
          />
          </div>
          <div className="max-h-[50vh] overflow-y-auto">
          {templateList.length === 0 && (
            <div className="px-3 py-3 text-xs text-gray-500 italic">
            No templates yet. Create one or add a preset in Settings → Templates.
            </div>
          )}
          {templateList.length > 0 && tList.length === 0 && (
            <div className="px-3 py-3 text-xs text-gray-500 italic">No matches.</div>
          )}
          {tList.map((t, i) => (
            <button
            key={t.id}
            ref={(el) => { if (el && i === tIdx) el.scrollIntoView({ block: "nearest" }); }}
            onMouseEnter={() => setTemplateIdx(i)}
            onMouseDown={(e) => { e.preventDefault(); void insertTemplate(t); }}
            className={`w-full text-left px-3 py-2 text-sm text-gray-200 flex items-center gap-2 ${
              i === tIdx ? "bg-[#2a3136]" : "hover:bg-[#2a3136]"
            }`}
            >
            <span className="w-5 text-center flex-shrink-0">{t.icon || "📝"}</span>
            <span className="truncate">{t.name}</span>
            </button>
          ))}
          </div>
          </div>
          </div>
        );
      })()}

      {linkPickerOpen && (
        <div
        className="fixed inset-0 z-[300] bg-black/60 flex items-start justify-center pt-24"
        onClick={closeLinkPicker}
        >
        <div
        className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[480px] max-w-[92vw] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        >
        <div className="px-3 py-2 border-b border-[#2a3136] bg-[#1a1e21]">
        <input
        autoFocus
        type="text"
        value={linkQuery}
        onChange={(e) => setLinkQuery(e.target.value)}
        placeholder="Search notes…"
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setLinkIdx((i) => Math.min(i + 1, filteredNotes.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setLinkIdx((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter" && filteredNotes[0]) {
            insertNoteLink(filteredNotes[Math.min(linkIdx, filteredNotes.length - 1)] || filteredNotes[0]);
          } else if (e.key === "Escape") {
            closeLinkPicker();
          }
        }}
        className="w-full bg-transparent border-none outline-none text-sm text-gray-100 placeholder-gray-500"
        />
        </div>
        <div className="max-h-[50vh] overflow-y-auto">
        {loadingNotes && (
          <div className="px-3 py-2 text-xs text-gray-500">
          Loading notes…
          </div>
        )}
        {!loadingNotes && filteredNotes.length === 0 && (
          <div className="px-3 py-2 text-xs text-gray-500 italic">
          No matches.
          </div>
        )}
        {filteredNotes.map((n, i) => (
          <button
          key={n.path}
          style={i === linkIdx ? { backgroundColor: "var(--c-border)" } : undefined}
          ref={(el) => { if (el && i === linkIdx) el.scrollIntoView({ block: "nearest" }); }}
          onMouseEnter={() => setLinkIdx(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            insertNoteLink(n);
          }}
          className="w-full text-left px-3 py-2 text-sm text-gray-200 hover:bg-[#2a3136] flex items-center gap-2"
          >
          <span className="flex-shrink-0 w-5 text-center">
          {n.icon || "📄"}
          </span>
          <span className="flex-1 min-w-0">
          <span className="block truncate">
          {n.title}
          {n.name !== n.title && /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(n.name) && (
            <span className="ml-2 text-[10px] text-gray-500 font-normal">
            ({n.name})
            </span>
          )}
          </span>
          {(n.categoryName || n.folderLabel || n.date) && (
            <span className="block text-[10px] text-gray-500 truncate">
            {(() => {
              const abbaSections = ["sermons", "prayers", "testimonies", "studies", "events", "links"];
              if (n.categoryName && n.folderLabel && abbaSections.includes(n.folderLabel.toLowerCase())) {
                const section = n.folderLabel.toLowerCase();
                const label = section === 'prayers' ? 'Prayer' : section === 'studies' ? 'Bible Study' : section.charAt(0).toUpperCase() + section.slice(1);
                return `${n.categoryName} (${label})`;
              }
              return n.categoryName || n.folderLabel.split('/')[0];
            })()}
            {n.date ? ` · ${n.date}` : ""}
            </span>
          )}
          </span>
          </button>
        ))}
        </div>
        </div>
        </div>
      )}

      {pendingImageUrl && (
        <div
        className="fixed inset-0 z-[400] bg-black/70 flex items-center justify-center p-6"
        onKeyDown={(e) => {
          if (e.key === "Escape") resolveImageDelete("cancel");
        }}
        >
        <div className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[440px] max-w-[92vw] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#2a3136] flex items-center gap-2">
        <AlertTriangle size={14} className="text-amber-400" />
        <span className="text-sm font-medium text-gray-100">
        {pendingMediaKind === "audio"
          ? "Delete this audio file?"
          : pendingMediaKind === "image"
          ? "Delete this image?"
          : "Delete this file?"}
          </span>
          <button
          onClick={() => resolveImageDelete("cancel")}
          className="ml-auto text-gray-500 hover:text-gray-300 cursor-pointer p-0.5"
          title="Cancel"
          >
          <X size={14} />
          </button>
          </div>

          <div className="p-4">
          <div className="w-full h-44 bg-[#0f1315] rounded-md overflow-hidden flex items-center justify-center mb-4 px-4">
          {pendingMediaKind === "image" ? (
            <img
            src={pendingImageUrl}
            alt=""
            className="max-w-full max-h-full object-contain"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = "none";
            }}
            />
          ) : (
            <div className="flex flex-col items-center gap-3 text-gray-400 text-center min-w-0">
            {pendingMediaKind === "audio" ? (
              <Music size={36} className="opacity-60 flex-shrink-0" />
            ) : (
              <FileText size={36} className="opacity-60 flex-shrink-0" />
            )}
            <span className="text-xs font-mono break-all leading-relaxed">
            {pendingMediaName ||
              (pendingMediaKind === "audio" ? "Audio file" : "File")}
              </span>
              </div>
          )}
          </div>

          {pendingImageDelete.length > 1 && (
            <p className="text-[11px] text-gray-500 mb-2">
            1 of {pendingImageDelete.length} pending
            </p>
          )}

          <p className="text-xs text-gray-400 leading-relaxed">
          {pendingMediaKind === "audio"
            ? "The audio file was removed from this note."
            : pendingMediaKind === "image"
            ? "The image was removed from this note."
            : "The file was removed from this note."}
            {canDeleteFromDisk
              ? " Do you also want to delete the file from disk?"
              : " This file isn't stored in this note's folder, so it can only be removed from the note."}
              </p>

              <div className="flex flex-col gap-2 mt-4">
              <button
              onClick={() => resolveImageDelete("cancel")}
              className="w-full text-xs px-3 py-2 rounded text-gray-300 hover:text-gray-100 hover:bg-[#2a3136] border border-[#2a3136] transition-colors cursor-pointer"
              >
              Cancel — keep file in note
              </button>
              <button
              onClick={() => resolveImageDelete("note-only")}
              className="w-full text-xs px-3 py-2 rounded bg-[#2a3136] hover:bg-[#30363d] text-gray-100 transition-colors cursor-pointer"
              >
              Remove from note, keep file
              </button>
              {canDeleteFromDisk && (
                <button
                onClick={() => resolveImageDelete("note-and-disk")}
                className="w-full flex items-center justify-center gap-1.5 text-xs px-3 py-2 rounded bg-red-600/90 hover:bg-red-500 text-white transition-colors cursor-pointer"
                >
                <Trash2 size={12} />
                Remove from note &amp; move file to trash
                </button>
              )}
              </div>
              </div>
              </div>
              </div>
      )}
      </div>
      {editingImage && (
        <ImageEditorModal
        imageUrl={editingImage.originalUrl || editingImage.url}
        initialCrop={editingImage.lastCrop}
        onClose={() => setEditingImage(null)}
        onSave={async (blob, percentCrop) => {
          try {
            const buffer = await blob.arrayBuffer();
            const bytes = new Uint8Array(buffer);
            // Save the cropped image as a new file
            const dest = await writeImageBytesToNoteAssets(path, bytes, `cropped-${Date.now()}.webp`);
            const newUrl = convertFileSrc(dest);

            // Remember the original so Vault media never flags it as unused
            try {
              const origAbs = assetUrlToAbsolutePath(editingImage.originalUrl || editingImage.url);
              if (origAbs) {
                const norm = origAbs.replace(/\\/g, "/");
                const slash = norm.lastIndexOf("/");
                let keepDir = norm.slice(0, slash);
                let keepName = norm.slice(slash + 1);
                if (keepDir.endsWith("/proxy") && /\.webp$/i.test(keepName)) {
                  keepDir = keepDir.slice(0, -"/proxy".length);
                  keepName = keepName.slice(0, -5);
                }
                const keepPath = await join(keepDir, "keep.json");
                let keepList: string[] = [];
                try {
                  const parsed = JSON.parse(await readTextFile(keepPath));
                  if (Array.isArray(parsed)) keepList = parsed.filter((x: any) => typeof x === "string");
                } catch {}
                if (!keepList.includes(keepName)) {
                  keepList.push(keepName);
                  await writeFileAtomic(keepPath, JSON.stringify(keepList, null, 2));
                }
              }
            } catch (e) {
              console.warn("[crop] could not write keep.json:", e);
            }

            // Delete the previous cropped image if it exists so we don't leave orphaned files
            if (editingImage.url !== editingImage.originalUrl) {
              const oldAbs = assetUrlToAbsolutePath(editingImage.url);
              if (oldAbs) {
                deleteImageFromNoteAssets(oldAbs, path).catch(console.error);
              }
            }

            // Suppress the "delete this photo?" prompt during the replacement
            handlingDeleteRef.current = true;

            // Update the BlockNote block to use the new image and save the JSON data in `name`
            editor.updateBlock(editingImage.blockId, {
              props: {
                url: newUrl,
                name: "b64:" + btoa(JSON.stringify({
                  originalUrl: editingImage.originalUrl || editingImage.url,
                  lastCrop: percentCrop
                }))
              } as any
            });

            // Re-snapshot the image URLs on the next frame, then re-enable detection
            requestAnimationFrame(() => {
              try {
                prevImageUrlsRef.current = new Set(collectImageUrls(editor.document));
              } catch {}
              handlingDeleteRef.current = false;
            });
          } catch (err) {
            console.error("Failed to save cropped image:", err);
          }
        }}
        />
      )}
      </NoteContext.Provider>
      </ForceReadContext.Provider>
    );
  }
);

NoteBody.displayName = "NoteBody";
export default NoteBody;
