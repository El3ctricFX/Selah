// src/CleanupPanel.tsx
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle, Check, Loader2, Sparkles, X, RefreshCw, Trash2, Wrench, ArrowRight,
} from "lucide-react";
import { flushAll } from "./flushRegistry";
import { proxyFeatureEnabled } from "./proxyFeature";
import { auditVault, basename, type VaultReport } from "./mediaVault";
import { deleteOrphanedAssetFolder } from "./mediaFix";
import { previewVaultMetadataRepair, applyVaultMetadataRepair } from "./metadataRepair";
import { useModal } from "./Modal";

interface Props {
  open: boolean;
  onClose: () => void;
  vaultPath: string;
  categories?: any[];
}

type Row = {
  notePath: string;
  broken: number;
  unfixable: number;
  unused: number;
  optimize: number;
  thumbs: number;
  proxiesOff: number;
  oldLayout: number;
};

const fmtBytes = (n: number) =>
n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB`
: n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB`
: `${(n / 1024).toFixed(0)} KB`;

export default function CleanupPanel({ open, onClose, vaultPath }: Props) {
  const [report, setReport] = useState<VaultReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const { modal, confirmAsync } = useModal();

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      await flushAll();
      setReport(await auditVault(vaultPath));
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    if (open) void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, vaultPath]);

    const rows = useMemo(() => {
      if (!report) return [] as Row[];
      const map = new Map<string, Row>();
      const get = (p: string): Row | null => {
        if (!/\.(selah|md)$/i.test(p)) return null;
        let r = map.get(p);
        if (!r) {
          r = { notePath: p, broken: 0, unfixable: 0, unused: 0, optimize: 0, thumbs: 0, proxiesOff: 0, oldLayout: 0 };
          map.set(p, r);
        }
        return r;
      };
      for (const b of report.brokenRefs) {
        const r = get(b.notePath);
        if (r) { r.broken++; if (b.fix.kind === "unfixable") r.unfixable++; }
      }
      for (const u of report.unusedFiles) { const r = get(u.notePath); if (r) r.unused++; }
      for (const o of report.oldLayout) { const r = get(o.notePath); if (r) r.oldLayout++; }
      if (proxyFeatureEnabled()) {
        for (const m of report.missingProxies) { const r = get(m.notePath); if (r) r.optimize += m.sources.length; }
        for (const m of report.missingThumbs) {
          if (report.missingProxies.some((p) => p.notePath === m.notePath)) continue;
          const r = get(m.notePath); if (r) r.thumbs += m.sources.length;
        }
        for (const m of report.proxiesOff) { const r = get(m.notePath); if (r) r.proxiesOff += m.files; }
      }
      const score = (r: Row) => r.broken + r.unused + r.optimize + r.thumbs + r.proxiesOff + r.oldLayout;
      return Array.from(map.values()).sort((a, b) => score(b) - score(a));
    }, [report]);

    const shown = rows.filter((r) => !q.trim() || basename(r.notePath).toLowerCase().includes(q.trim().toLowerCase()));

    const openNote = (path: string) => {
      onClose();
      window.dispatchEvent(new CustomEvent("cleanup-open-note", { detail: { path } }));
    };

    const trashOrphan = async (o: { absPath: string; noteBase: string; fileCount: number }) => {
      const ok = await confirmAsync(`Move the leftover folder "${o.noteBase}" (${o.fileCount} files) to the trash?`);
      if (!ok) return;
      setWorking("Moving to trash");
      try { await deleteOrphanedAssetFolder(o); await scan(); }
      finally { setWorking(null); }
    };

    const repairMeta = async () => {
      setWorking("Checking vault metadata");
      try {
        const p = await previewVaultMetadataRepair(vaultPath);
        if (p.additions.length === 0 && p.metadataReadable) {
          await confirmAsync("Vault metadata looks fine. Nothing to repair.");
          return;
        }
        const list = p.additions.map((a) => `${a.suggestedName} (${a.suggestedMode})`).join(" · ");
        const ok = await confirmAsync(
          `Add ${p.additions.length} categor${p.additions.length === 1 ? "y" : "ies"} found on disk?${list ? " " + list : ""}`
        );
        if (!ok) return;
        await applyVaultMetadataRepair(vaultPath);
        window.dispatchEvent(new Event("metadata-changed"));
      } finally {
        setWorking(null);
      }
    };

    if (!open) return null;

    const chip = (text: string, cls: string) => (
      <span className={`text-[10px] px-1.5 py-0.5 rounded border ${cls}`}>{text}</span>
    );

    return (
      <div
      className="fixed inset-0 z-[250] bg-black/70 flex items-center justify-center p-6"
      onClick={() => { if (!working) onClose(); }}
      >
      {modal}
      <div
      data-opaque
      className="bg-[#1e2327] border border-[#2a3136] rounded-lg shadow-2xl w-[760px] max-w-[94vw] max-h-[88vh] overflow-hidden flex flex-col"
      onClick={(e) => e.stopPropagation()}
      >
      <div className="flex items-center gap-2 px-4 py-3 border-b border-[#2a3136] bg-[#1a1e21] flex-shrink-0">
      <Sparkles size={14} className="text-blue-400" />
      <span className="text-sm font-medium text-gray-100">Vault cleanup</span>
      <button
      onClick={() => void scan()}
      disabled={scanning || !!working}
      className="ml-3 text-gray-500 hover:text-gray-200 p-1 disabled:opacity-40"
      title="Rescan"
      >
      <RefreshCw size={13} className={scanning ? "animate-spin" : ""} />
      </button>
      <button onClick={onClose} disabled={!!working} className="ml-auto text-gray-500 hover:text-gray-300 p-0.5">
      <X size={14} />
      </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-5">
      <p className="text-[11px] text-gray-500 leading-relaxed">
      Nothing is changed from this window. It only shows which notes have photo problems. Click a
      note to open it, then use the <span className="text-gray-300">Photos</span> button in its toolbar to fix things one note at a time.
      </p>

      {scanning && (
        <div className="flex items-center gap-3 py-10 justify-center text-sm text-gray-400">
        <Loader2 size={16} className="animate-spin" /> Scanning every note…
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 text-xs text-red-300">
        <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" /> {error}
        </div>
      )}

      {!scanning && report && (
        <>
        <div className="text-xs text-gray-500">
        {report.totalNotes} notes · {report.totalAssets} asset files · {fmtBytes(report.totalBytes)} on disk
        </div>

        {rows.length === 0 ? (
          <div className="text-center py-10">
          <Check size={26} className="text-emerald-400 mx-auto mb-2" />
          <p className="text-sm text-gray-200">No notes need attention.</p>
          </div>
        ) : (
          <div>
          <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={`Filter ${rows.length} notes…`}
          className="w-full mb-2 bg-[#0f1315] border border-[#30363d] rounded px-3 py-1.5 text-xs text-gray-200 outline-none focus:ring-1 focus:ring-blue-500"
          />
          <div className="rounded-md border border-[#2a3136] bg-[#0f1315] divide-y divide-[#1a1e21] max-h-[48vh] overflow-y-auto">
          {shown.map((r) => (
            <button
            key={r.notePath}
            onClick={() => openNote(r.notePath)}
            className="w-full text-left px-3 py-2 hover:bg-[#141819] flex items-center gap-3 cursor-pointer"
            >
            <div className="flex-1 min-w-0">
            <div className="text-xs text-gray-200 truncate" title={r.notePath}>
            {basename(r.notePath).replace(/\.(selah|md)$/i, "")}
            </div>
            <div className="flex flex-wrap gap-1 mt-1">
            {r.broken > 0 && chip(`${r.broken} missing${r.unfixable ? ` (${r.unfixable} unfindable)` : ""}`, "border-red-500/40 bg-red-500/10 text-red-300")}
            {r.unused > 0 && chip(`${r.unused} maybe not in note`, "border-amber-500/40 bg-amber-500/10 text-amber-300")}
            {r.optimize > 0 && chip(`${r.optimize} to optimize`, "border-emerald-500/40 bg-emerald-500/10 text-emerald-300")}
            {r.thumbs > 0 && chip(`${r.thumbs} thumbnails`, "border-blue-500/40 bg-blue-500/10 text-blue-300")}
            {r.proxiesOff > 0 && chip(`${r.proxiesOff} leftover proxies`, "border-[#30363d] bg-[#161a1d] text-gray-400")}
            {r.oldLayout > 0 && chip("old folder layout", "border-[#30363d] bg-[#161a1d] text-gray-400")}
            </div>
            </div>
            <span className="text-[11px] text-gray-500 flex items-center gap-1 flex-shrink-0">
            Open &amp; manage <ArrowRight size={11} />
            </span>
            </button>
          ))}
          </div>
          </div>
        )}

        {report.orphanedAssetFolders.length > 0 && (
          <div className="rounded-md border border-[#2a3136] bg-[#0f1315] p-3">
          <div className="text-xs text-gray-200 mb-1">Leftover media folders (no matching note)</div>
          <div className="space-y-1.5">
          {report.orphanedAssetFolders.map((o) => (
            <div key={o.absPath} className="flex items-center gap-2 text-[11px]">
            <span className="flex-1 truncate text-gray-300 font-mono" title={o.absPath}>{o.noteBase}/</span>
            <span className="text-gray-500">{o.fileCount} files · {fmtBytes(o.size)}</span>
            <button
            onClick={() => void trashOrphan(o)}
            disabled={!!working}
            className="flex items-center gap-1 px-2 py-0.5 bg-[#2a3136] hover:bg-[#30363d] border border-[#30363d] rounded text-gray-200 disabled:opacity-40"
            >
            <Trash2 size={10} /> Trash
            </button>
            </div>
          ))}
          </div>
          </div>
        )}

        <div className="rounded-md border border-[#2a3136] bg-[#0f1315] px-3 py-2.5 flex items-center gap-2">
        <Wrench size={13} className="text-emerald-400" />
        <span className="text-xs text-gray-200">Vault metadata</span>
        <span className="text-[10px] text-gray-500">Re-link folders on disk to categories</span>
        <button
        onClick={() => void repairMeta()}
        disabled={!!working}
        className="ml-auto flex items-center gap-1 px-2.5 py-1 text-xs bg-[#2a3136] hover:bg-[#30363d] disabled:opacity-40 border border-[#30363d] rounded text-gray-200"
        >
        Repair…
        </button>
        </div>
        </>
      )}
      </div>

      {working && (
        <div className="border-t border-[#2a3136] bg-[#1a1e21] px-4 py-2.5 flex items-center gap-2 text-xs text-gray-400">
        <Loader2 size={12} className="animate-spin" /> {working}…
        </div>
      )}
      </div>
      </div>
    );
}
