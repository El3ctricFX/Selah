// src/VideoBlock.tsx
import { createReactBlockSpec } from "@blocknote/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { exists, remove } from "@tauri-apps/plugin-fs";
import { openPath } from "@tauri-apps/plugin-opener";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  Video as VideoIcon,
  ExternalLink,
  X,
  Loader2,
  Wand2,
  AlertTriangle,
  Maximize2, // <-- Add this line
  Volume2,
  VolumeX,
} from "lucide-react";
import { useNoteMode } from "./useNoteMode";
import { useNoteContext } from "./NoteContext";
import { assetUrlToAbsolutePath } from "./imageAssets";

const PROBE_TIMEOUT_MS = 4000;

// ── In-flight proxy conversions ─────────────────────────────────────────────
// Module-level so it survives component remounts (note navigation). Keyed by
// the proxy's absolute output path. If a conversion is already running for
// that path, new callers just join the existing promise instead of starting
// a second ffmpeg.
const inflightProxies = new Map<string, Promise<void>>();

function ensureProxy(input: string, output: string): Promise<void> {
  const existing = inflightProxies.get(output);
  if (existing) return existing;
  const p = (async () => {
    try {
      await invoke("convert_to_webm", { input, output });
    } finally {
      inflightProxies.delete(output);
    }
  })();
  inflightProxies.set(output, p);
  return p;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i === -1 ? p : p.substring(0, i);
}

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i === -1 ? p : p.substring(i + 1);
}

function proxyPathFor(absOriginal: string): string {
  const dir = dirname(absOriginal);
  const name = basename(absOriginal);
  const sep = absOriginal.includes("\\") ? "\\" : "/";
  return `${dir}${sep}proxy${sep}${name}.webm`;
}


function maybeNeedsProxy(absPath: string): boolean {
  const ext = absPath.split(".").pop()?.toLowerCase() || "";
  return ext !== "webm" && ext !== "ogv";
}

function fmtEta(s: number): string {
  if (s < 0) return "estimating…";
  if (s < 5) return "almost done";
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `~${m}m ${sec.toString().padStart(2, "0")}s left`;
}

function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return "0:00";
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Turn whatever is in the block's `src` prop into an absolute filesystem
 * path. Handles every shape we might see:
 *
 *   - `asset://localhost/<encoded>` (Linux/macOS)
 *   - `http://asset.localhost/<encoded>` (Windows)
 *   - `/abs/path/file.webm` (already absolute)
 *   - `assets/September 27, 2026/test1.webm` (relative to the note dir)
 *   - `test1.webm` (relative, filename only)
 */
function resolveToAbsolute(src: string, noteDir: string): string {
  if (!src) return "";

  const fromAsset = assetUrlToAbsolutePath(src);
  if (fromAsset) return fromAsset;

  if (/^([a-zA-Z]:[\\/]|\/)/.test(src)) return src;

  if (noteDir) {
    const decoded = src.replace(/%20/g, " ");
    const sep = noteDir.includes("\\") ? "\\" : "/";
    return noteDir.replace(/[\\/]+$/, "") + sep + decoded;
  }

  return src;
}

type Phase = "loading" | "ready" | "unplayable" | "generating" | "fatal";

interface ProgressPayload {
  output: string;
  percent: number;
  eta_sec: number;
}

// ── Block ───────────────────────────────────────────────────────────────────
export const createVideo = createReactBlockSpec(
  {
    type: "video",
    propSchema: {
      src: { default: "" },
      caption: { default: "" },
      fileName: { default: "" },
    },
    content: "none",
  },
  {
    render: (props) => {
      const live = props.editor.getBlock(props.block.id) ?? props.block;
      const src = (live.props.src as string) || "";
      const caption = (live.props.caption as string) || "";
      const fileName = (live.props.fileName as string) || "";

      const { mode } = useNoteMode();
      const isReadMode = mode === "read";
      const noteCtx = useNoteContext();
      const noteDir = noteCtx?.noteDir || "";

      const [playable, setPlayable] = useState<string>("");
      const [usingProxy, setUsingProxy] = useState(false);
      const [phase, setPhase] = useState<Phase>("loading");
      const [errorMsg, setErrorMsg] = useState<string>("");
      const [progress, setProgress] = useState<{ percent: number; etaSec: number }>({
        percent: 0,
        etaSec: -1,
      });
      const [reloadTick, setReloadTick] = useState(0);
      const videoRef = useRef<HTMLVideoElement>(null);
      const playerRef = useRef<HTMLDivElement>(null);
      const [isPlaying, setIsPlaying] = useState(false);
      const [duration, setDuration] = useState(0);
      const [currentTime, setCurrentTime] = useState(0);
      const [volume, setVolume] = useState(1);
      const [muted, setMuted] = useState(false);
      const [isFullscreen, setIsFullscreen] = useState(false);
      const draggingRef = useRef(false);

      const toggleFullscreen = useCallback(() => {
        if (!playerRef.current) return;
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(console.error);
        } else {
          playerRef.current.requestFullscreen().catch(console.error);
        }
      }, []);

      useEffect(() => {
        const onChange = () => setIsFullscreen(!!document.fullscreenElement);
        document.addEventListener("fullscreenchange", onChange);
        return () => document.removeEventListener("fullscreenchange", onChange);
      }, []);




      const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

      const absOriginal = src ? resolveToAbsolute(src, noteDir) : "";
      const proxyPath = absOriginal ? proxyPathFor(absOriginal) : "";

      const clearProbe = () => {
        if (probeTimerRef.current) {
          clearTimeout(probeTimerRef.current);
          probeTimerRef.current = null;
        }
      };

      // ── Load: prefer proxy if it exists, else the original ──────────────
      useEffect(() => {
        let cancelled = false;

        clearProbe();
        setPlayable("");
        setUsingProxy(false);
        setErrorMsg("");
        setProgress({ percent: 0, etaSec: -1 });
        setIsPlaying(false);
        setCurrentTime(0);
        setDuration(0);

        if (!src) {
          setPhase("ready");
          return;
        }

        if (proxyPath && inflightProxies.has(proxyPath)) {
          setPhase("generating");
          return;
        }

        if (
          /^https?:\/\//i.test(src) &&
          !/^https?:\/\/asset\.localhost\//i.test(src)
        ) {
          setPlayable(src);
          setPhase("ready");
          return;
        }
        if (/^(data|blob):/i.test(src)) {
          setPlayable(src);
          setPhase("ready");
          return;
        }

        if (!absOriginal || !/^([a-zA-Z]:[\\/]|\/)/.test(absOriginal)) {
          console.error("[video] could not resolve src to absolute path:", {
            src,
            noteDir,
            absOriginal,
          });
          setErrorMsg(
            noteDir
              ? `Could not resolve video path: ${src}`
              : "Note directory unavailable — try reopening the note."
          );
          setPhase("fatal");
          return;
        }

        (async () => {
          try {
            let toLoad = absOriginal;
            let isProxy = false;
            try {
              if (await exists(proxyPath)) {
                toLoad = proxyPath;
                isProxy = true;
              }
            } catch {}

            if (cancelled) return;

            if (isProxy) {
              const url = await invoke<string>("serve_video_url", { path: toLoad });
              setPlayable(url);
            } else {
              setPlayable(convertFileSrc(toLoad));
            }
            setUsingProxy(isProxy);
            setPhase("ready");

            clearProbe();
            probeTimerRef.current = setTimeout(() => {
              probeTimerRef.current = null;
              if (isProxy) {
                remove(proxyPath).catch(() => {});
                setPhase("unplayable");
                setErrorMsg("Playback copy was corrupt and has been removed. Please generate it again.");
              } else if (maybeNeedsProxy(absOriginal)) {
                setPhase("unplayable");
              } else {
                setPhase("fatal");
                setErrorMsg("This file could not be played.");
              }
            }, PROBE_TIMEOUT_MS);
          } catch (e: any) {
            console.error("[video] could not open file:", e);
            if (cancelled) return;
            setErrorMsg(e?.message ?? String(e));
            setPhase("fatal");
          }
        })();

        return () => {
          cancelled = true;
          clearProbe();
        };
      }, [src, absOriginal, proxyPath, noteDir, reloadTick]);

      // ── Subscribe to progress events while generating ───────────────────
      useEffect(() => {
        if (phase !== "generating" || !proxyPath) return;
        let unlisten: UnlistenFn | null = null;
        let cancelled = false;

        (async () => {
          const un = await listen<ProgressPayload>("proxy-progress", (evt) => {
            if (evt.payload.output !== proxyPath) return;
            setProgress({
              percent: evt.payload.percent,
              etaSec: evt.payload.eta_sec,
            });
          });
          if (cancelled) {
            un();
          } else {
            unlisten = un;
          }
        })();

        return () => {
          cancelled = true;
          if (unlisten) unlisten();
        };
      }, [phase, proxyPath]);

      const onVideoLoadedMetadata = useCallback(() => {
        clearProbe();
        const v = videoRef.current;
        if (v && isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
      }, []);

      const togglePlay = useCallback(() => {
        const v = videoRef.current;
        if (!v) return;
        if (v.paused) v.play().catch(console.error);
        else v.pause();
      }, []);

      const toggleMute = useCallback(() => {
        setMuted((m) => !m);
      }, []);

      const changeVolume = useCallback((next: number) => {
        setVolume(next);
        if (next > 0) setMuted(false);
      }, []);

      const onTimeUpdate = useCallback(() => {
        const v = videoRef.current;
        if (!v || draggingRef.current) return;
        setCurrentTime(v.currentTime);
      }, []);

      useEffect(() => {
        const v = videoRef.current;
        if (!v) return;
        v.volume = volume;
        v.muted = muted;
      }, [volume, muted, playable]);

      const onVideoError = useCallback(() => {
        clearProbe();
        if (usingProxy) {
          // The proxy exists but is corrupted. Delete it so the user can try again.
          remove(proxyPath).catch(() => {});
          setPhase("unplayable");
          setErrorMsg("Playback copy was corrupt and has been removed. Please generate it again.");
          return;
        }
        if (maybeNeedsProxy(absOriginal)) {
          setPhase("unplayable");
        } else {
          setPhase("fatal");
          setErrorMsg("This file could not be played.");
        }
      }, [usingProxy, absOriginal, proxyPath]);

      // ── Generate the proxy ──────────────────────────────────────────────
      const generateProxy = useCallback(async () => {
        if (!absOriginal || !proxyPath) return;
        clearProbe();
        setProgress({ percent: 0, etaSec: -1 });
        setPhase("generating");

        let settled = false;

        const finalize = async () => {
          if (settled) return;
          settled = true;
          try {
            const url = await invoke<string>("serve_video_url", { path: proxyPath });
            setPlayable(url);
            setUsingProxy(true);
            setPhase("ready");
            clearProbe();
            probeTimerRef.current = setTimeout(() => {
              probeTimerRef.current = null;
              remove(proxyPath).catch(() => {});
              setPhase("unplayable");
              setErrorMsg("Playback copy was corrupt and has been removed. Please generate it again.");
            }, PROBE_TIMEOUT_MS);
          } catch (e: any) {
            console.error("[video] proxy read failed:", e);
            setErrorMsg(e?.message ?? String(e));
            setPhase("fatal");
          }
        };

        // Fire the conversion. Don't block on it — in some environments the
        // invoke promise doesn't resolve back to JS even though Rust finished,
        // so polling the file is the reliable signal.
        const conversion = ensureProxy(absOriginal, proxyPath);

        // Poll for the output file. 500ms cadence, up to ~30 minutes.
        // Fire-and-forget: we don't await this because the conversion
        // promise below is the one whose resolution we care about for
        // error reporting. The poller exists only as a fallback for
        // environments where the invoke promise doesn't come back.
        void (async () => {
          for (let i = 0; i < 3600; i++) {
            if (settled) return;
            await new Promise((r) => setTimeout(r, 500));
            if (settled) return;
            try {
              if (await exists(proxyPath)) {
                await finalize();
                return;
              }
            } catch {}
          }
          if (!settled) {
            settled = true;
            setErrorMsg("Conversion timed out.");
            setPhase("fatal");
          }
        })();

        // Also await the conversion itself for error reporting.
        try {
          await conversion;
          await finalize();
        } catch (e: any) {
          console.error("[video] ensureProxy rejected:", e);
          if (!settled) {
            settled = true;
            const msg = e?.message ?? String(e);
            // If the user clicked "Cancel conversion", the Rust backend
            // rejects with this string. We should stay on the unplayable screen.
            if (msg.includes("Cancelled by user")) {
              return;
            }
            setErrorMsg(msg);
            setPhase("fatal");
          }
        }
      }, [absOriginal, proxyPath]);

      const update = (patch: Record<string, any>) => {
        try {
          props.editor.updateBlock(props.block.id, { props: patch });
        } catch (e) {
          console.error("[video] updateBlock failed:", e);
        }
      };

      const openExternal = () => {
        if (!absOriginal) return;
        openPath(absOriginal).catch((e) =>
          console.error("[video] openPath failed:", e)
        );
      };

      if (!src) {
        return (
          <div
            className="my-2 w-full rounded-md border border-dashed border-[#30363d] bg-[#0f1315] py-10 flex flex-col items-center justify-center text-gray-500 gap-2 text-xs"
            contentEditable={false}
            onMouseDown={(e) => { if (e.button === 2) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); } }}
          >
            <VideoIcon size={22} className="opacity-50" />
            <span>Empty video block — upload a file from the / menu</span>
          </div>
        );
      }

      const showFooter = !isReadMode || !!caption;

      const videoElement = phase === "ready" && playable && (
        <div
          ref={playerRef}
          className={
            isFullscreen
              ? "bg-black w-full h-full flex flex-col"
              : "bg-black"
          }
        >
          <video
            ref={videoRef}
            key={playable}
            src={playable}
            preload={usingProxy ? "auto" : "metadata"}
            className={
              isFullscreen
                ? "flex-1 min-h-0 w-full h-full object-contain cursor-pointer"
                : "bg-black block w-full max-h-[520px] cursor-pointer"
            }
            onLoadedMetadata={onVideoLoadedMetadata}
            onError={onVideoError}
            onDoubleClick={toggleFullscreen}
            onClick={togglePlay}
            onTimeUpdate={onTimeUpdate}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => setIsPlaying(false)}
          />
          <div className="flex items-center gap-2 px-2.5 py-1.5 bg-[#121517] border-t border-[#2a3136]">
            <button
              type="button"
              onClick={togglePlay}
              className="flex items-center justify-center w-6 h-6 rounded text-gray-300 hover:text-white hover:bg-[#2a3136] transition-colors flex-shrink-0"
              title={isPlaying ? "Pause" : "Play"}
            >
              {isPlaying ? "❚❚" : "▶"}
            </button>
            <input
              type="range"
              min={0}
              max={duration > 0 ? duration : 1}
              step={0.05}
              value={duration > 0 ? Math.min(currentTime, duration) : 0}
              disabled={duration <= 0}
              onPointerDown={() => { draggingRef.current = true; }}
              onPointerUp={() => { draggingRef.current = false; }}
              onPointerCancel={() => { draggingRef.current = false; }}
              onChange={(e) => {
                if (duration <= 0) return;
                const t = Number(e.target.value);
                setCurrentTime(t);
                const v = videoRef.current;
                if (v) v.currentTime = t;
              }}
              className="flex-1 accent-blue-500"
            />
            <span className="text-[10px] text-gray-400 tabular-nums w-20 text-right select-none flex-shrink-0">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
            <button
              type="button"
              onClick={toggleMute}
              className="flex items-center justify-center w-6 h-6 rounded text-gray-300 hover:text-white hover:bg-[#2a3136] transition-colors flex-shrink-0"
              title={muted ? "Unmute" : "Mute"}
            >
              {muted || volume === 0 ? <VolumeX size={13} /> : <Volume2 size={13} />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              onChange={(e) => changeVolume(Number(e.target.value))}
              className="w-16 accent-blue-500 flex-shrink-0"
              title={`Volume ${Math.round((muted ? 0 : volume) * 100)}%`}
            />
            <button
              type="button"
              onClick={toggleFullscreen}
              className="flex items-center justify-center w-6 h-6 rounded text-gray-300 hover:text-white hover:bg-[#2a3136] transition-colors flex-shrink-0"
              title="Fullscreen"
            >
              <Maximize2 size={13} />
            </button>
          </div>
        </div>
      );

      return (
        <div
          className="my-2 w-full rounded-md border border-[#2a3136] bg-[#0f1315] relative group overflow-hidden"
          contentEditable={false}
          onMouseDown={(e) => { if (e.button === 2) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); } }}
        >
          {phase === "loading" && (
            <div className="w-full h-40 bg-black/40 flex items-center justify-center">
              <Loader2 size={20} className="animate-spin text-gray-600" />
            </div>
          )}

          {phase === "generating" && (
            <div className="w-full py-7 px-5 flex flex-col items-center gap-3 text-xs">
              <div className="flex items-center gap-2 text-gray-300">
                <Loader2 size={14} className="animate-spin text-blue-400" />
                <span className="font-medium">
                  {progress.percent >= 99.0
                    ? "Finalizing video file…"
                    : progress.percent > 0
                      ? "Generating playback copy…"
                      : "Starting conversion…"}
                </span>
              </div>

              <div className="w-full max-w-md h-1.5 rounded-full bg-[#2a3136] overflow-hidden">
                {progress.percent >= 99.9 ? (
                  <div className="h-full w-full bg-blue-500 animate-pulse" />
                ) : (
                  <div
                    className="h-full bg-blue-500 transition-[width] duration-300 ease-out"
                    style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }}
                  />
                )}
              </div>

              <div className="flex items-center gap-3 text-[11px] text-gray-500 tabular-nums">
                <span className="text-gray-300 font-medium">
                  {progress.percent > 0
                    ? `${Math.floor(progress.percent)}%`
                    : "starting…"}
                </span>
                <span className="text-gray-700">·</span>
                <span>{fmtEta(progress.etaSec)}</span>
              </div>

              <p className="text-[10px] text-gray-600 text-center max-w-sm leading-relaxed mt-1">
                Your original file is safe. You can navigate away — the
                conversion continues in the background.
              </p>
              <button
              type="button"
              onClick={async () => {
                try {
                  await invoke("cancel_video_transcode", { output: proxyPath });
                } catch (e) {
                  console.warn("[video] cancel failed:", e);
                }
                setPhase("unplayable");
                setProgress({ percent: 0, etaSec: -1 });
              }}
              className="mt-2 flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-300 hover:text-red-300 transition-colors"
              title="Stop the conversion and clean up the partial file"
              >
              <X size={11} /> Cancel conversion
              </button>
              </div>
          )}

          {phase === "unplayable" && (
            <div className="w-full py-6 px-4 flex flex-col items-center gap-3 text-xs text-center">
              <div className="flex items-center gap-2 text-amber-300">
                <AlertTriangle size={14} />
                <span className="font-medium">
                  This format can't play inline on this system.
                </span>
              </div>
              <p className="text-[11px] text-gray-400 max-w-md leading-relaxed">
                Your original file is safe and untouched. Generate a playback
                copy just for this system? It's stored in{" "}
                <span className="font-mono">proxy/</span> and can be
                deleted any time without affecting the original.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={generateProxy}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded transition-colors font-medium"
                >
                  <Wand2 size={12} /> Generate playback copy
                </button>
                <button
                  type="button"
                  onClick={openExternal}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200"
                >
                  <ExternalLink size={12} /> Open original
                </button>
              </div>
            </div>
          )}

          {phase === "fatal" && (
            <div className="w-full py-6 px-4 flex flex-col items-center gap-2 text-xs text-red-300 text-center">
              <span className="font-medium">Could not play this video.</span>
              {errorMsg && (
                <span className="text-[10px] text-red-300/60 break-words max-w-md">
                  {errorMsg}
                </span>
              )}
              <button
                type="button"
                onClick={openExternal}
                className="mt-1 flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200"
              >
                <ExternalLink size={12} /> Open original in system player
              </button>
            </div>
          )}

          {videoElement}



          {phase === "ready" && !showFooter && (
            <button
              type="button"
              onClick={openExternal}
              className="absolute top-2 right-2 p-1.5 rounded bg-black/60 text-white opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black/80"
              title="Open original in system player"
            >
              <ExternalLink size={12} />
            </button>
          )}

          {showFooter && (
            <div className="flex items-center gap-2 px-2.5 py-1.5 border-t border-[#2a3136] bg-[#161a1d]">
              <VideoIcon size={12} className="text-blue-400 flex-shrink-0" />

              {isReadMode ? (
                caption ? (
                  <div className="flex-1 min-w-0 text-xs text-gray-300 truncate">
                    {caption}
                  </div>
                ) : (
                  <div className="flex-1" />
                )
              ) : (
                <input
                  type="text"
                  value={caption}
                  onChange={(e) => update({ caption: e.target.value })}
                  placeholder="Caption (optional)…"
                  className="flex-1 min-w-0 bg-transparent border-none outline-none text-xs text-gray-200 placeholder-gray-600"
                />
              )}

              {fileName && (
                <span
                  className="text-[10px] text-gray-500 truncate max-w-[180px] flex-shrink-0"
                  title={fileName}
                >
                  {fileName}
                </span>
              )}

              {usingProxy && (
                <span className="flex items-center gap-1 flex-shrink-0">
                  <span
                    className="text-[9px] uppercase tracking-wider text-blue-400/70"
                    title="Playing a generated copy; original is untouched"
                  >
                    proxy
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      try { await remove(proxyPath); } catch {}
                      setPlayable("");
                      setUsingProxy(false);
                      setPhase("loading");
                      setReloadTick((t) => t + 1);
                    }}
                    className="p-0.5 rounded text-gray-500 hover:text-red-400 hover:bg-[#2a3136] transition-colors"
                    title="Delete the generated playback copy"
                  >
                    <X size={10} />
                  </button>
                </span>
              )}

              <button
                type="button"
                onClick={toggleFullscreen}
                className="p-1 rounded text-gray-500 hover:text-gray-200 hover:bg-[#2a3136] transition-colors"
                title="Expand video"
              >
                <Maximize2 size={11} />
              </button>

              <button
                type="button"
                onClick={openExternal}
                className="p-1 rounded text-gray-500 hover:text-gray-200 hover:bg-[#2a3136] transition-colors"
                title="Open original in system player"
              >
                <ExternalLink size={11} />
              </button>

              {!isReadMode && (
                <button
                  type="button"
                  onClick={() => update({ src: "", fileName: "", caption: "" })}
                  className="p-1 rounded text-gray-500 hover:text-red-400 hover:bg-[#2a3136] transition-colors"
                  title="Remove video"
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )}
        </div>
      );
    },
  }
);
